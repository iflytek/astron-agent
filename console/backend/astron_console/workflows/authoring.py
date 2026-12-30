"""Natural-language canvas proposals. Only apply() may commit the proposed graph."""

import hashlib
import json
import logging
import re
import uuid
from collections import Counter
from datetime import timedelta

import httpx
from asgiref.sync import async_to_sync
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.http import Http404
from django.utils import timezone

from astron_console.accounts.http import response
from astron_console.agents.copywriting import completion
from astron_console.agents.resource_resolution import resolve_resources
from astron_console.http import api_endpoint
from astron_console.resources.common import UpstreamError, number, parsed, scope_for, text
from astron_console.spaces.permissions import require_resource_access

from . import authoring_compiler as compiler
from .authoring_catalog import model_catalog, requires_model
from .authoring_preview import business_text, missing_tool_input_question, outline_for, writing_plan
from .authoring_resource_nodes import DISCOVERY_TEXT, RESOURCE_KEY, RESOURCE_KINDS, resource_entries
from .authorization import EXECUTE
from .draft_revision import DraftConflict, assign_graph, handle_conflicts, require_revision
from .execution_context import validate_current_references
from .management_views import WRITE, get_by_id, public_graph, workflow_data
from .models import Workflow, WorkflowAuthoringTurn
from .validation import WorkflowValidationUnavailable, validate_graph

logger = logging.getLogger(__name__)
LIFETIME = timedelta(hours=1)
MAX_CONTEXT_LENGTH = 90_000


def turn_uuid(value):
    try:
        return uuid.UUID(str(value))
    except ValueError as exc:
        raise ValidationError("编排轮次标识无效") from exc


def current_turn(scope, workflow, key, *, lock=False):
    rows = WorkflowAuthoringTurn.objects.filter(
        workflow=workflow, uid=scope.uid, space_id=scope.space_id
    )
    if lock:
        rows = rows.select_for_update()
    turn = rows.filter(pk=key, expires_at__gt=timezone.now()).first()
    if turn is None:
        raise Http404
    if (
        turn.status == "generating"
        and turn.expires_at - LIFETIME + timedelta(minutes=4) < timezone.now()
    ):
        rows.filter(pk=turn.pk, status="generating").update(
            status="failed", validation={"issues": ["编排请求已中断，请重试。"]}
        )
        turn.refresh_from_db()
    if (
        turn.status == "plan"
        and turn.base_revision == workflow.draft_revision
        and turn.validation.get("validationStatus") == "needs_binding"
        and "missingModelNodes" not in turn.validation
    ):
        turn.validation = validation_result(scope, workflow, turn.candidate)
    return turn


def graph_changes(base, candidate):
    changes = []
    for kind, key in (("node", "nodes"), ("edge", "edges")):

        def indexed(items):
            # Imported edges can omit the editor-generated id.
            return {
                item.get("id")
                or json.dumps(
                    [item.get(k) for k in ("source", "sourceHandle", "target", "targetHandle")]
                ): item
                for item in items
            }

        old, new = indexed(base[key]), indexed(candidate[key])
        for identifier in sorted(old.keys() | new.keys()):
            before, after = old.get(identifier), new.get(identifier)
            if before == after:
                continue
            item = after or before
            action = "removed" if after is None else "added" if before is None else "changed"
            changes.append(
                {
                    "kind": kind,
                    "action": action,
                    "id": identifier,
                    "label": item.get("data", {}).get("label") or identifier,
                    "before": before,
                    "after": after,
                }
            )
    return changes


def private_graph(workflow, candidate):
    """Reattach untouched opaque nodes. Never round-trip hidden bindings through a proposal."""
    original = parsed(workflow.data)
    public = public_graph(original)
    visible = {n["id"]: n for n in public["nodes"]}
    result = {**original, **candidate, "nodes": []}
    private = {n["id"]: n for n in original["nodes"]}
    new = {n["id"]: n for n in candidate["nodes"]}
    for key, previous in private.items():
        if previous != visible[key] and new.get(key) != visible[key]:
            raise ValidationError("变更涉及带私有配置的节点，请在画布中手工编辑。")
    for node in candidate["nodes"]:
        result["nodes"].append(private[node["id"]] if node == visible.get(node["id"]) else node)
    return result


def validation_result(scope, workflow, candidate, deferred=()):
    graph = private_graph(workflow, candidate)
    validate_current_references(scope, graph)
    pending = compiler.check_resources(graph, workflow, scope)
    if pending:
        original = {n["id"]: n for n in public_graph(workflow.data)["nodes"]}
        changed = {n["id"] for n in candidate["nodes"] if original.get(n["id"]) != n}
        missing = [issue["nodeId"] for issue in pending if issue["code"] == "missing_model"]
        selectable = [key for key in missing if key in changed and key not in deferred]
        catalog = model_catalog(scope) if selectable else {}
        options = []
        counts = Counter(entry["name"] for entry in catalog.values())
        for entry in catalog.values():
            name = entry["name"]
            label = f"{name} (#{entry['id']})" if counts[name] > 1 else name
            options.append({"value": entry["id"], "label": label})
        return {
            "validationStatus": "needs_binding",
            "missingModelNodes": selectable,
            "deferredModelNodes": [key for key in missing if key in deferred],
            "executionModels": options,
            "issues": [issue["message"] for issue in pending],
            "applyAllowed": True,
        }
    try:
        require_resource_access(
            scope, owner_uid=workflow.uid, space_id=workflow.space_id, permission_key=EXECUTE
        )
    except PermissionDenied:
        return {"validationStatus": "unchecked", "issues": [], "applyAllowed": True}
    try:
        validate_graph(graph, workflow, scope)
    except WorkflowValidationUnavailable:
        return {
            "validationStatus": "unavailable",
            "issues": ["校验服务暂不可用，请重新校验。"],
            "applyAllowed": False,
        }
    except ValidationError as exc:
        return {"validationStatus": "invalid", "issues": exc.messages, "applyAllowed": False}
    return {"validationStatus": "validated", "issues": [], "applyAllowed": True}


def turn_data(turn, workflow):
    data = {"turnId": str(turn.pk), "kind": turn.status, "baseRevision": turn.base_revision}
    if turn.status == "clarification":
        data.update(
            question=turn.question,
            choices=turn.validation.get("choices", []),
            outline=turn.validation.get("outline", []),
            applyAllowed=False,
        )
    elif turn.status == "plan":
        if turn.base_revision != workflow.draft_revision:
            raise DraftConflict("草稿已变更，请根据最新版本重新生成。")
        changes = graph_changes(public_graph(workflow.data), turn.candidate)
        by_action = {"added": "新增", "changed": "修改", "removed": "删除"}
        summary = []
        for action, verb in by_action.items():
            names = [c["label"] for c in changes if c["kind"] == "node" and c["action"] == action]
            if names:
                summary.append(
                    f"{verb}{'、'.join(names[:3])}"
                    + (f"等 {len(names)} 个节点" if len(names) > 3 else "")
                )
        edges = sum(change["kind"] == "edge" for change in changes)
        if edges:
            summary.append(f"调整 {edges} 条连线")
        data.update(
            candidate=turn.candidate,
            summary="；".join(summary) or "当前草稿没有改动",
            diff=changes,
            proposalId=str(turn.pk),
            **turn.validation,
        )
    elif turn.status == "applied":
        data.update(appliedRevision=turn.applied_revision, draft=workflow_data(workflow))
    elif turn.status == "failed":
        data.update(turn.validation)
    return data


def clarification_choices(plan, catalog, graph):
    keys = plan.get("choices", [])
    if not isinstance(keys, list) or len(keys) > 20 or not all(isinstance(k, str) for k in keys):
        raise ValidationError("追问选项无效")
    nodes = {n["id"]: n["data"].get("label") or n["id"] for n in graph["nodes"]}
    labels = {}
    for key in dict.fromkeys(keys):
        if key in catalog:
            entry = catalog[key]
            labels[key] = " · ".join(
                str(entry[k]) for k in ("name", "version", "operationId") if entry.get(k)
            )
        elif key in nodes:
            labels[key] = nodes[key]
        else:
            raise ValidationError("追问选项超出可见资源或节点范围")
    duplicates = Counter(labels.values())
    for key, label in labels.items():
        description = catalog.get(key, {}).get("description")
        if duplicates[label] > 1 and description:
            labels[key] = f"{label} · {description[:80]}"
    duplicates = Counter(labels.values())
    return [
        {"value": key, "label": f"{label} ({key})" if duplicates[label] > 1 else label}
        for key, label in labels.items()
    ]


def mentions_name(name, words):
    if not name:
        return False
    # Do not turn a model family or version prefix into an explicit selection.
    left = r"(?<![a-z0-9_.-])" if re.match("[a-z0-9]", name, re.I) else ""
    right = r"(?![a-z0-9_]|[.-][a-z0-9])" if re.search("[a-z0-9]$", name, re.I) else ""
    return re.search(left + re.escape(name.casefold()) + right, words.casefold()) is not None


def relevant_entries(directory, instruction, context, graph, selected):
    words = instruction.casefold()
    # Recent explicit choices take precedence over previous versions of the same resource.
    history = " ".join(turn.get("instruction", "") for turn in context) + " " + instruction
    tokens = re.findall(rf"\[({RESOURCE_KEY})\]", history)
    # If the newest confirmed resource disappeared, never fall back to an older contract.
    if tokens and tokens[-1] not in directory:
        raise ValidationError("上次选择的资源已不可用，请重新开始编排并选择可用资源。")
    chosen_by_name = {}
    for key in tokens:
        if key in directory:
            entry = directory[key]
            chosen_by_name[(entry["kind"], entry["name"])] = key
    clicked = set(re.findall(rf"\[({RESOURCE_KEY})\]", instruction))
    version_matches = {}
    for key, entry in directory.items():
        version = str(entry.get("version", "")).casefold()
        if (
            version
            and entry["name"]
            and mentions_name(entry["name"], words)
            and re.search(r"(?<![a-z0-9.])" + re.escape(version) + r"(?![a-z0-9.])", words)
        ):
            identity = (entry["kind"], entry["name"])
            version_matches.setdefault(identity, set()).add(key)
    chosen = set(chosen_by_name.values())
    for identity, matches in version_matches.items():
        previous = chosen_by_name.get(identity)
        if previous not in clicked:
            chosen.discard(previous)
            chosen.update(matches)
    bound = set()
    for node in graph["nodes"]:
        if node["id"] not in selected:
            continue
        params = node["data"].get("nodeParam", {})
        if node["data"].get("authoringResourceKey"):
            bound.add(node["data"]["authoringResourceKey"])
        if params.get("modelId"):
            bound.add(f"model-{params['modelId']}")
        for repo in params.get("repoList") or []:
            if isinstance(repo, dict) and repo.get("id"):
                bound.add(f"repo-{repo['id']}")
        if params.get("pluginId"):
            bound.update(
                key
                for key, entry in directory.items()
                if entry.get("pluginId") == params["pluginId"]
                and entry.get("operationId") == params.get("operationId")
                and entry.get("version") == params.get("version")
            )
    candidates = {
        key: entry
        for key, entry in directory.items()
        if key in chosen or key in bound or mentions_name(entry["name"], words)
    }
    # An explicit click resolves same-name ambiguity for this editing turn.
    chosen_names = {
        (candidates[k]["kind"], candidates[k]["name"]) for k in chosen if k in candidates
    }
    return {
        key: entry
        for key, entry in candidates.items()
        if key in chosen or (entry["kind"], entry["name"]) not in chosen_names
    }


def generate(scope, model_id, instruction, context, graph, selected):
    runtime = resolve_resources(scope, {"modelId": model_id})["model_config"]
    code_nodes = [n for n in graph["nodes"] if n["id"].startswith("ifly-code::")]
    code_targets = {
        n["id"] for n in code_nodes if n["id"] in selected or f"[{n['id']}]" in instruction
    }
    if not code_targets:
        named = [
            n["id"]
            for n in code_nodes
            if isinstance(label := n["data"].get("label"), str) and label and label in instruction
        ]
        if len(named) == 1:
            code_targets.add(named[0])
    projection = compiler.project_graph(graph, set(selected) | code_targets)
    native = writing_plan(instruction, context, graph, selected)
    if native is not None:
        logger.info("Compiling standalone writing proposal")
        return "", public_graph(compiler.compile_plan(graph, native, {})), {}
    directory = compiler.catalog_for(scope)
    # A confirmed operation is looked up again by its scoped identity. MCP/RPA
    # discovery stays on demand so unrelated writing tasks never contact these services.
    history = " ".join(str(item.get("instruction", "")) for item in context) + " " + instruction
    # Discover only the requested families. Exact names can then be compiled on
    # the first turn; discovery remains available for aliases via find_resource.
    loaded = set()
    for category, terms in {
        "agent": ("agent", "智能体"),
        "flow": ("子工作流", "子流程", "subworkflow"),
        "database": ("数据表", "数据库", "database"),
        "mcp": ("mcp",),
        "rpa": ("rpa", "机器人"),
    }.items():
        if any(term in instruction.casefold() for term in terms):
            directory.update(resource_entries(scope, category))
            loaded.add(category)
    keys = set(re.findall(rf"\[({RESOURCE_KEY})\]", history))
    keys.update(
        n["data"].get("authoringResourceKey", "") for n in graph["nodes"] if n["id"] in selected
    )
    for key in keys:
        if not isinstance(key, str) or not re.fullmatch(RESOURCE_KEY, key):
            continue
        prefix, row_id, *_ = key.split("-")
        category = "database" if prefix == "table" else prefix
        if category in RESOURCE_KINDS and category not in loaded:
            directory.update(resource_entries(scope, category, int(row_id)))
    catalog = relevant_entries(directory, instruction, context, graph, selected)
    business = {
        "instruction": instruction,
        "enabledNodeKinds": sorted(compiler.templates()),
        "previousTurns": context,
        "graph": projection,
        "catalog": {
            key: {
                field: entry[field]
                for field in (
                    "kind",
                    "name",
                    "description",
                    "inputs",
                    "outputs",
                    "version",
                    "columns",
                )
                if field in entry
            }
            for key, entry in catalog.items()
        },
    }
    user_message = json.dumps(business, ensure_ascii=False)
    for field in ("api_key", "api"):
        secret = runtime.get(field)
        if secret:
            user_message = user_message.replace(secret, "[已隐藏]")
    if len(user_message) > MAX_CONTEXT_LENGTH:
        raise ValidationError("本轮图或目录超出模型上下文，请缩小目标节点范围。")
    messages = [
        {
            "role": "system",
            "content": compiler.PLAN_INSTRUCTIONS + "\nReturn one JSON object. "
            "If the catalog lacks a resource necessary for an explicitly requested external "
            'action or binding return {"kind":"find_resource","outline":["...","..."],'
            '"step":"the exact business step that needs this resource",'
            '"resourceKind":"plugin|knowledge-base|spark-llm|agent|flow|mcp|rpa|database",'
            '"query":"name or fragment"}. Preserve external actions in the proposed outline. '
            "Use an empty query only when no specific resource name was supplied. "
            "When a user confirms a [resource-key], use its contract and continue the previous "
            "workflow request. For plugin inputs lacking business values, ask for those values.",
        },
        {"role": "user", "content": user_message},
    ]
    payload = {
        "uid": scope.uid,
        "model_config": runtime,
        "messages": messages,
        "parameters": {"max_tokens": 8192},
        "stream": True,
        "timeout": 60,
        "meta_data": {"caller": "workflow-authoring", "source": "canvas"},
    }
    resolved_lookups = set()
    repaired = False
    while True:
        try:
            raw = async_to_sync(completion)(payload, max_length=48000)
        except (
            TimeoutError,
            httpx.HTTPError,
            UpstreamError,
            ValueError,
            TypeError,
            RuntimeError,
        ) as exc:
            raise UpstreamError("编排模型未完整返回结果，请重试或更换模型。") from exc
        try:
            plan = json.loads(raw)
            if not isinstance(plan, dict):
                raise ValidationError("模型输出应为一个对象")
            if plan.get("kind") in ("clarification", "find_resource"):
                business_text(plan, instruction, context, projection, catalog)
            if plan.get("kind") == "find_resource":
                resource_kind = plan.get("resourceKind")
                if not isinstance(resource_kind, str) or resource_kind not in RESOURCE_KINDS | {
                    "plugin",
                    "knowledge-base",
                    "spark-llm",
                }:
                    raise ValidationError("待选资源类型无效")
                query = text(plan, "query", limit=160).casefold()
                if resource_kind in RESOURCE_KINDS and resource_kind not in loaded:
                    directory.update(resource_entries(scope, resource_kind))
                    loaded.add(resource_kind)
                matches = {
                    k: entry
                    for k, entry in directory.items()
                    if entry["kind"] == resource_kind
                    and (
                        not query
                        or query in entry["name"].casefold()
                        or (
                            entry["name"].casefold() in query
                            and (
                                not entry.get("version")
                                or str(entry["version"]).casefold() in query
                            )
                        )
                        or query == str(entry.get("version", "")).casefold()
                        or k == query
                        or (
                            resource_kind in RESOURCE_KINDS
                            and query in str(entry.get("description", "")).casefold()
                        )
                    )
                }
                # A named, unambiguous resource is already a user decision. Supply its
                # contract to the planner instead of asking the user to click the same name.
                if len(matches) == 1:
                    key, entry = next(iter(matches.items()))
                    if (
                        query == entry["name"].casefold() and mentions_name(entry["name"], history)
                    ) or f"[{key}]" in history:
                        if key in resolved_lookups or len(resolved_lookups) >= 3:
                            raise ValidationError("该资源已经确定，请根据现有契约生成计划")
                        resolved_lookups.add(key)
                        catalog[key] = entry
                        contract = {
                            field: entry[field]
                            for field in ("kind", "name", "inputs", "outputs", "version", "columns")
                            if field in entry
                        }
                        messages.append({"role": "assistant", "content": raw[:12000]})
                        messages.append(
                            {
                                "role": "user",
                                "content": "请用已确定的资源契约继续生成计划。"
                                + json.dumps({key: contract}, ensure_ascii=False),
                            }
                        )
                        continue
                resource_name, default_step, next_action = {
                    "plugin": (
                        "工具",
                        "连接外部服务",
                        "可以先在工具管理中接入支持该操作的工具，或告诉我这一步要改成什么。",
                    ),
                    "knowledge-base": (
                        "知识库",
                        "查找相关资料",
                        "可以在空间里添加可用的知识库，或改为由用户直接输入资料。",
                    ),
                    "spark-llm": (
                        "执行模型",
                        "使用指定模型生成内容",
                        "可以在模型管理中添加该模型，或告诉我先留空，稍后在画布上选择。",
                    ),
                    **DISCOVERY_TEXT,
                }[resource_kind]
                step = text(plan, "step", limit=250) or default_step
                if not matches and not repaired and not (plan.get("outline") and plan.get("step")):
                    raise ValidationError(
                        "没有找到所需资源。请重新核对业务，现有节点能完成的请求直接生成计划。"
                        "真实外部动作必须保留，并给出包含该动作的业务步骤 outline 和 step。"
                    )
                if not matches:
                    question = (
                        f"要完成「{step}」，当前空间还没有匹配的{resource_name}。{next_action}"
                    )
                elif len(matches) > 20:
                    question = (
                        f"「{step}」有多种{resource_name}可选。你希望连接哪个服务，或使用哪类数据？"
                    )
                else:
                    question = f"「{step}」需要选择{resource_name}。你想使用下面哪一项？"
                choices = list(matches) if len(matches) <= 20 else []
                return (
                    question,
                    None,
                    {
                        "choices": clarification_choices({"choices": choices}, matches, graph),
                        "outline": outline_for(plan, context, instruction),
                    },
                )
            if plan.get("kind") == "clarification":
                if plan.keys() - {"schemaVersion", "kind", "question", "choices", "outline"}:
                    raise ValidationError("追问含无效字段")
                if not plan.get("outline") and not repaired:
                    raise ValidationError(
                        "先生成流程。确需确认时列出业务步骤 outline，并说明哪一步需要什么。"
                    )
                return (
                    text(plan, "question", required=True, limit=2500),
                    None,
                    {
                        "choices": clarification_choices(plan, catalog, graph),
                        "outline": outline_for(plan, context, instruction),
                    },
                )
            for operation in (
                plan.get("operations", []) if isinstance(plan.get("operations"), list) else []
            ):
                if not isinstance(operation, dict) or operation.get("op") != "bindResource":
                    continue
                key = operation.get("resource")
                if not isinstance(key, str) or key not in catalog:
                    continue
                same = [
                    k
                    for k, entry in catalog.items()
                    if (entry["name"], entry["kind"])
                    == (catalog[key]["name"], catalog[key]["kind"])
                ]
                explicit = any(f"[{key}]" in item.get("instruction", "") for item in context)
                if len(same) > 1 and f"[{key}]" not in instruction and not explicit:
                    return (
                        f"有多个可用的「{catalog[key]['name']}」，你想使用下面哪一项？",
                        None,
                        {
                            "choices": clarification_choices(
                                {"choices": same[:20]}, catalog, graph
                            ),
                            "outline": outline_for({}, context, instruction),
                        },
                    )
            candidate, deferred = compiler.compile_proposal(
                graph, plan, catalog, code_targets=code_targets
            )
            return "", public_graph(candidate), {"deferredModelNodes": deferred}
        except (ValueError, ValidationError) as exc:
            if repaired:
                logger.warning("Authoring model did not produce a usable plan after repair")
                outline = outline_for({}, context, instruction)
                if getattr(exc, "code", None) == "missing_tool_input":
                    question = missing_tool_input_question(**exc.params)
                elif getattr(exc, "code", None) == "missing_authoring_resource":
                    question = exc.messages[0] + "。请告诉我想使用的资源名称，或调整这个步骤。"
                else:
                    return (
                        "",
                        None,
                        {
                            "issues": ["未能生成可应用的工作流，请重试。"],
                            "outline": outline,
                            "applyAllowed": False,
                        },
                    )
                return question, None, {"choices": [], "outline": outline}
            repaired = True
            diagnostic = (
                "；".join(exc.messages)[:1000] if isinstance(exc, ValidationError) else "无效 JSON"
            )
            messages.append({"role": "assistant", "content": raw[:12000]})
            if "并非来自所有分支" in diagnostic:
                diagnostic += (
                    "。若需要从互斥路径返回不同文本，保留业务节点的 addNode、bindResource、"
                    "bindInput 操作，按示例使用一个 conditionalReply 的 then/otherwise 与 via。"
                    "由它生成条件、分支连线和最终返回；从原草稿重新输出整份计划。"
                )
            messages.append({"role": "user", "content": "修正该计划并返回完整 JSON。" + diagnostic})


def bind_models(graph, bindings, catalog):
    operations = []
    for node_id, model_id in bindings.items():
        key = f"model-{model_id}"
        if type(model_id) is not int or key not in catalog:
            raise ValidationError("所选执行模型已不可用，请重新选择")
        operations.append({"op": "bindResource", "node": node_id, "resource": key})
    plan = {"schemaVersion": 1, "kind": "plan", "operations": operations}
    return compiler.compile_plan(graph, plan, catalog)


def default_new_models(scope, previous, candidate, deferred):
    existing = {n["id"] for n in previous["nodes"]}
    missing = [
        n["id"]
        for n in candidate["nodes"]
        if n["id"] not in existing
        and n["id"] not in deferred
        and requires_model(n)
        and not n["data"]["nodeParam"].get("modelId")
    ]
    if missing:
        catalog = model_catalog(scope)
        if len(catalog) == 1:
            model_id = next(iter(catalog.values()))["id"]
            return bind_models(candidate, dict.fromkeys(missing, model_id), catalog)
    return candidate


def bind_selected_models(scope, parent, bindings):
    if parent.status != "plan" or not isinstance(bindings, dict) or not bindings:
        raise ValidationError("请在当前预览中选择执行模型")
    missing = set(parent.validation.get("missingModelNodes", []))
    if bindings.keys() != missing:
        raise ValidationError("请为预览中每个待配置节点选择执行模型")
    return bind_models(parent.candidate, bindings, model_catalog(scope))


def reserve_turn(scope, workflow, payload, key, digest, instruction):
    rows = WorkflowAuthoringTurn.objects
    now = timezone.now()
    with transaction.atomic():
        workflow = Workflow.objects.select_for_update().get(pk=workflow.pk)
        if workflow.deleted:
            raise Http404
        existing = rows.filter(pk=key).first()
        if existing:
            existing = current_turn(scope, workflow, key)
            if existing.input_digest != digest:
                raise DraftConflict("同一请求标识已用于其他输入。")
            return existing, None, workflow
        require_revision(workflow, payload.get("baseRevision"), mandatory=True)
        graph = public_graph(workflow.data)
        history = []
        if payload.get("parentTurnId"):
            parent = current_turn(scope, workflow, turn_uuid(payload["parentTurnId"]), lock=True)
            if parent.base_revision != workflow.draft_revision or parent.status not in (
                "plan",
                "clarification",
                "failed",
            ):
                raise DraftConflict("上一轮编排已过期，请重新发起。")
            graph = (
                bind_selected_models(scope, parent, payload["executionModelBindings"])
                if "executionModelBindings" in payload
                else parent.candidate or graph
            )
            history = parent.context.copy()
            if parent.validation.get("deferredModelNodes"):
                history.append({"deferredModelNodes": parent.validation["deferredModelNodes"]})
            if parent.question:
                previous = {"question": parent.question}
                if parent.validation.get("outline"):
                    previous["outline"] = parent.validation["outline"]
                history.append(previous)
            parent.status = "superseded"
            parent.save(update_fields=["status"])
        history.append({"instruction": instruction})
        turn = rows.create(
            request_id=key,
            workflow=workflow,
            uid=scope.uid,
            space_id=scope.space_id,
            base_revision=workflow.draft_revision,
            input_digest=digest,
            status="generating",
            context=history[-16:],
            expires_at=now + LIFETIME,
        )
        if not workflow.revision_required:
            workflow.revision_required = True
            workflow.save(update_fields=["revision_required"])
        return turn, graph, workflow


@api_endpoint(["POST"])
@handle_conflicts
def turns(request, workflow_id):
    scope = scope_for(request, WRITE)
    workflow = get_by_id(scope, workflow_id, WRITE)
    payload = request.payload
    instruction = text(payload, "instruction", required=True, limit=6000)
    model_id = number(payload.get("modelId"))
    key = turn_uuid(payload.get("requestId"))
    binding_models = "executionModelBindings" in payload
    if binding_models and not payload.get("parentTurnId"):
        raise ValidationError("请先生成工作流预览")
    selected = payload.get("selectedNodeIds", [])
    if (
        not isinstance(selected, list)
        or len(selected) > 100
        or not all(isinstance(i, str) for i in selected)
    ):
        raise ValidationError("所选节点无效")
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    turn, graph, workflow = reserve_turn(scope, workflow, payload, key, digest, instruction)
    if graph is None:
        return turn_data(turn, workflow)
    try:
        if binding_models:
            question, candidate, clarification = "", graph, {}
        else:
            question, candidate, clarification = generate(
                scope, model_id, instruction, turn.context[:-1], graph, selected
            )
        deferred = {
            key
            for item in [*turn.context, clarification]
            for key in item.get("deferredModelNodes", [])
        }
        if candidate is not None and not binding_models:
            candidate = default_new_models(scope, graph, candidate, deferred)
        validation = (
            validation_result(scope, workflow, candidate, deferred)
            if candidate is not None
            else clarification
        )
        status = "plan" if candidate is not None else "clarification" if question else "failed"
    except UpstreamError as exc:
        message = exc.public_message
        WorkflowAuthoringTurn.objects.filter(pk=key, status="generating").update(
            status="failed", validation={"issues": [message]}, candidate=graph
        )
        logger.warning("Authoring upstream failed workflow=%s turn=%s", workflow.pk, key)
        return response(message=message, status=502)
    except (ValidationError, PermissionDenied, Http404) as exc:
        issues = (
            exc.messages
            if isinstance(exc, ValidationError)
            else ["资源不可用或无权访问，请重新选择。"]
        )
        WorkflowAuthoringTurn.objects.filter(pk=key, status="generating").update(
            status="failed", validation={"issues": issues}, candidate=graph
        )
        logger.warning(
            "Authoring failed workflow=%s turn=%s error=%s", workflow.pk, key, type(exc).__name__
        )
        raise
    # Recheck membership after the slow call; cancellation and later writes win.
    workflow = get_by_id(scope_for(request, WRITE), workflow_id, WRITE)
    WorkflowAuthoringTurn.objects.filter(pk=key, status="generating").update(
        status=status,
        candidate=candidate if candidate is not None else graph,
        question=question,
        validation=validation,
    )
    turn = current_turn(scope, workflow, key)
    logger.info(
        "Authoring generated workflow=%s turn=%s revision=%s status=%s",
        workflow.pk,
        key,
        turn.base_revision,
        turn.status,
    )
    return turn_data(turn, workflow)


@api_endpoint(["GET", "DELETE"])
@handle_conflicts
@transaction.atomic
def turn_detail(request, workflow_id, key):
    scope = scope_for(request, WRITE)
    workflow = get_by_id(scope, workflow_id, WRITE)
    turn = current_turn(scope, workflow, key, lock=True)
    if request.method == "DELETE" and turn.status != "applied":
        turn.status = "cancelled"
        turn.candidate = None
        turn.context = []
        turn.save(update_fields=["status", "candidate", "context"])
    return turn_data(turn, workflow)


@api_endpoint(["POST"])
@handle_conflicts
def revalidate(request, workflow_id, key):
    scope = scope_for(request, WRITE)
    workflow = get_by_id(scope, workflow_id, WRITE)
    turn = current_turn(scope, workflow, key)
    require_revision(workflow, request.payload.get("baseRevision"), mandatory=True)
    if turn.status != "plan" or turn.base_revision != workflow.draft_revision:
        raise DraftConflict("该提案已失效。")
    result = validation_result(
        scope, workflow, turn.candidate, turn.validation.get("deferredModelNodes", [])
    )
    WorkflowAuthoringTurn.objects.filter(pk=key, status="plan").update(validation=result)
    workflow = get_by_id(scope_for(request, WRITE), workflow_id, WRITE)
    return turn_data(current_turn(scope, workflow, key), workflow)


@api_endpoint(["POST"])
@handle_conflicts
@transaction.atomic
def apply(request, workflow_id, key):
    scope = scope_for(request, WRITE)
    workflow = Workflow.objects.select_for_update().filter(pk=workflow_id, deleted=False).first()
    if workflow is None:
        raise Http404
    require_resource_access(
        scope, owner_uid=workflow.uid, space_id=workflow.space_id, permission_key=WRITE
    )
    turn = current_turn(scope, workflow, key, lock=True)
    if turn.status == "applied":
        return turn_data(turn, workflow)
    require_revision(workflow, request.payload.get("expectedRevision"), mandatory=True)
    if turn.base_revision != workflow.draft_revision or turn.status != "plan":
        raise DraftConflict("提案已过期，请重新生成。")
    if not turn.validation.get("applyAllowed"):
        raise ValidationError("请先处理预览中标记的问题。")
    if (
        turn.validation.get("missingModelNodes")
        and request.payload.get("deferExecutionModels") is not True
    ):
        raise ValidationError("请选择执行模型，或明确选择稍后配置")
    graph = private_graph(workflow, turn.candidate)
    validate_current_references(scope, graph)
    pending = compiler.check_resources(graph, workflow, scope)
    if pending and turn.validation["validationStatus"] != "needs_binding":
        raise DraftConflict("节点绑定已变更，请重新校验。")
    assign_graph(workflow, graph, turn.base_revision)
    workflow.update_time = timezone.now()
    workflow.save(update_fields=["data", "draft_revision", "update_time"])
    turn.status = "applied"
    turn.applied_revision = workflow.draft_revision
    turn.save(update_fields=["status", "applied_revision"])
    logger.info(
        "Authoring applied workflow=%s turn=%s revision=%s",
        workflow.pk,
        key,
        workflow.draft_revision,
    )
    return turn_data(turn, workflow)
