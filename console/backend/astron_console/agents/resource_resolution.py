"""One authorized resource resolver for independent runs and published Agent contracts."""

from django.core.exceptions import PermissionDenied, ValidationError
from django.db.models import Q

from astron_console.http import ModelSelectionRequired, api_endpoint
from astron_console.knowledge import storage
from astron_console.knowledge.models import Document, Repo, SkillFile
from astron_console.knowledge.skill_packages import (
    SKILL_ENTRY_NAME,
    SkillPackages,
    is_skill_entry,
    validate_skill_package,
)
from astron_console.resources import tavily
from astron_console.resources.clients import normalize_provider
from astron_console.resources.common import http_url, parsed
from astron_console.resources.models import McpConfig, Model, Tool
from astron_console.resources.sandbox import agent_sandbox_selection
from astron_console.spaces.models import GroupVisibility
from astron_console.spaces.permissions import require_space_permission, scope_queryset


def scoped(query, scope, permission, owner="uid"):
    if scope.space_id is not None:
        require_space_permission(scope.uid, scope.space_id, permission)
    return scope_queryset(query, scope, uid_field=owner)


def refs(value):
    value = parsed(value, [])
    if not isinstance(value, list) or len(value) > 100:
        raise ValidationError("资源引用必须为不超过100项的列表")
    return value


def reference(value, *keys):
    if isinstance(value, dict):
        for key in (*keys, "id"):
            if value.get(key) not in (None, ""):
                return str(value[key])
        raise ValidationError("资源引用缺少标识")
    if isinstance(value, (str, int)) and not isinstance(value, bool):
        return str(value)
    raise ValidationError("资源引用格式无效")


def select(query, value, *keys, remote=None):
    key = reference(value, *keys)
    condition = Q(pk=int(key)) if key.isdigit() else Q(pk__isnull=True)
    if remote:
        condition |= Q(**{remote: key})
    row = query.filter(condition).order_by("-id").first()
    if row is None:
        # Missing and unauthorized references share the same public failure.
        raise PermissionDenied("资源不存在或未授权")
    return row


def select_model(query, model_id):
    if model_id in (None, "", 0):
        raise ModelSelectionRequired
    try:
        return select(query, model_id)
    except PermissionDenied:
        raise ModelSelectionRequired from None


def tool_query(scope):
    permission = "ToolBoxController_getDetail_GET"
    owned = scoped(Tool.objects.filter(deleted=0, status=1), scope, permission, "user_id")
    shared = GroupVisibility.objects.filter(
        type=2, user_id=scope.uid, space_id=scope.space_id
    ).values("relation_id")
    return Tool.objects.filter(deleted=0, status=1).filter(
        Q(pk__in=owned.values("id"))
        | ((Q(is_public=True) | Q(pk__in=shared)) & ~Q(tool_tag=tavily.TAG))
    )


def select_tool(query, value):
    # A retained explicit version is a binding, not a request for the latest tool.
    if isinstance(value, dict) and value.get("version"):
        query = query.filter(version=str(value["version"]))
    return select(query, value, "toolId", "tool_id", remote="tool_id")


def repo_query(scope):
    owned = scoped(
        Repo.objects.filter(deleted=False), scope, "RepoController_getDetail_GET", "user_id"
    )
    shared = GroupVisibility.objects.filter(
        type=1, user_id=scope.uid, space_id=scope.space_id
    ).values("relation_id")
    return Repo.objects.filter(deleted=False).filter(
        Q(pk__in=owned.values("id")) | Q(pk__in=shared)
    )


def skill_rows(query, values):
    unique = {}
    for value in values:
        row = select(query, value, "fileId", "skillId", "skill_id")
        if not is_skill_entry(row) or not row.object_key:
            raise ValidationError("Skill必须引用有效的SKILL.md")
        unique.setdefault(row.pk, row)
    return list(unique.values())


def skill_payload(row, packages):
    resources = packages.resources(row)
    validate_skill_package(row, resources)
    return {
        "skill_id": str(row.pk),
        "name": row.skill_name or row.name,
        "description": (row.skill_description or "")[:1024],
        "download_url": storage.download(row.object_key),
        "resources": [
            {
                "path": path,
                "name": item.name,
                "download_url": storage.download(item.object_key),
                "file_ext": item.file_ext or "",
                "file_size": item.file_size or 0,
            }
            for path, item in resources
        ],
    }


def resolve_resources(
    scope, definition, *, runtime=True, check_ready=False, with_capabilities=False
):
    """Check execution prerequisites without constructing runtime payloads when requested."""
    require_ready = runtime or check_ready
    if require_ready and definition.get("legacyDatasetIds"):
        raise ValidationError("旧个人Spark数据集尚未接入统一执行，原配置已保留；请重新选择知识库")
    model_id = definition.get("modelId")
    model = None
    if model_id not in (None, "", 0):
        query = scoped(
            Model.objects.filter(operation="chat", is_deleted=False),
            scope,
            "ModelController_list_POST",
        )
        model = select_model(query, model_id)
        if require_ready:
            if not model.enable or not model.credentials_ready or not model.url:
                raise ValidationError("模型未启用或配置不完整")
            provider = normalize_provider(model.provider)
    elif require_ready:
        # Do not silently switch a retained Agent to a different model.
        raise ValidationError("请为Agent选择已授权的模型")
    if definition.get("generationModels"):
        from astron_console.resources.generation import generation_bindings

        generation_bindings(scope, definition["generationModels"])
    plugin = {
        "tools": [],
        "mcp_server_urls": [],
        "mcp_server_ids": [],
        "knowledge": [],
        "skills": [],
        "workflow_ids": [],
    }
    if definition.get("generationModels"):
        plugin["generation_operations"] = list(definition["generationModels"])
    link_resources = []
    tools = refs(definition.get("tools"))
    if tools:
        query = tool_query(scope)
        for value in tools:
            row = select_tool(query, value)
            if require_ready:
                if not row.tool_id or not row.version:
                    raise ValidationError("工具缺少已同步版本")
                token = (
                    tavily.key_from_schema(parsed(row.schema))
                    if row.tool_tag == tavily.TAG
                    else None
                )
                if runtime and token:
                    plugin.setdefault("tavily", []).append(
                        {"tool_id": row.tool_id, "version": row.version, "api_key": token}
                    )
                elif runtime:
                    from astron_console.resources.tools import registered_endpoints

                    link_resources.extend(registered_endpoints(row))
                    plugin["tools"].append({"tool_id": row.tool_id, "version": row.version})
    mcp = refs(definition.get("mcpServerIds"))
    if mcp:
        query = scoped(
            McpConfig.objects.filter(is_deleted=False), scope, "ToolBoxController_getDetail_GET"
        )
        for value in mcp:
            row = select(query, value, "mcpId", "mcp_id", remote="mcp_id")
            revisions = definition.get("mcpTargetRevisions")
            if revisions is not None and revisions.get(str(row.pk), 1) != row.target_revision:
                raise ValidationError("MCP 服务地址已变更，请重新保存并发布版本")
            if require_ready:
                if not row.sort_link:
                    raise ValidationError("MCP尚未配置服务地址")
                url = http_url(row.sort_link)
                if runtime:
                    link_resources.append(("mcp", url))
                    plugin["mcp_server_urls"].append(url)
    # Retained direct MCP endpoints are resolved only from an authorized definition.
    for value in refs(definition.get("mcpServerUrls")):
        if not isinstance(value, str):
            raise ValidationError("MCP地址无效")
        url = http_url(value)
        if runtime:
            plugin["mcp_server_urls"].append(url)
    if link_resources:
        from astron_console.resources.link_access import grant

        if token := grant(link_resources):
            plugin["link_grant_token"] = token
    skills = refs(definition.get("skills"))
    if skills:
        query = scope_queryset(SkillFile.objects.filter(deleted=False), scope)
        rows = skill_rows(query, skills)
        if runtime:
            packages = SkillPackages(query)
            plugin["skills"] = [skill_payload(row, packages) for row in rows]
        elif check_ready:
            packages = SkillPackages(query)
            for row in rows:
                validate_skill_package(row, packages.resources(row))
    repos = refs(definition.get("repoIds"))
    if repos:
        query = repo_query(scope)
        for value in repos:
            row = select(query, value, "repoId")
            if require_ready:
                docs = Document.objects.filter(
                    repo_id=row.pk, enabled=1, uuid__isnull=False
                ).exclude(uuid="")
                ids = list(docs.values_list("uuid", flat=True)) if runtime else []
                has_documents = bool(ids) if runtime else docs.exists()
                if not row.core_repo_id or not has_documents:
                    raise ValidationError("知识库没有可检索的已启用文档")
            if runtime:
                plugin["knowledge"].append(
                    {
                        "name": row.name or str(row.pk),
                        "description": (row.description or "")[:1024],
                        "repo_type": {"AIUI-RAG2": 1, "CBG-RAG": 2, "Ragflow-RAG": 3}.get(
                            row.tag, 1
                        ),
                        "top_k": 3,
                        "match": {
                            "repo_ids": [row.core_repo_id],
                            "doc_ids": ids,
                            "dataset_ids": [row.ragflow_dataset_id]
                            if row.ragflow_dataset_id
                            else [],
                        },
                    }
                )
    workflows = refs(definition.get("workflows"))
    if workflows:
        from astron_console.workflows.authorization import EXECUTE, get_workflow
        from astron_console.workflows.execution_context import workflow_reference

        for value in workflows:
            workflow = get_workflow(scope, workflow_reference(value), EXECUTE)
            if runtime:
                plugin["workflow_ids"].append(str(workflow.flow_id))
    if not runtime:
        return {}
    from astron_console.resources.model_trials import capabilities

    return {
        **({"mediaCapabilities": capabilities(model)} if with_capabilities else {}),
        "model_config": {
            "provider": provider,
            "domain": model.domain,
            "api": model.url,
            "api_key": model.api_key or "",
            **({"auth_mode": "none"} if model.auth_mode == "none" else {}),
        },
        "plugin": plugin,
        "sandbox": agent_sandbox_selection(scope),
    }


@api_endpoint(["GET"])
def resources(request, agent_id):
    from .definitions import get_agent

    _, scope = get_agent(request, agent_id)

    def options(query, name="name", *, versioned=False):
        return [
            {
                "id": row.pk,
                "name": getattr(row, name) or str(row.pk),
                **({"version": row.version or ""} if versioned else {}),
            }
            for row in query.order_by("id")
        ]

    result = {}
    # Lack of one resource permission must not hide otherwise permitted resource types.
    for key, factory, name in [
        (
            "models",
            lambda: scoped(
                Model.objects.filter(operation="chat", is_deleted=False, enable=True),
                scope,
                "ModelController_list_POST",
            ),
            "name",
        ),
        ("tools", lambda: tool_query(scope), "name"),
        (
            "mcp",
            lambda: scoped(
                McpConfig.objects.filter(is_deleted=False), scope, "ToolBoxController_getDetail_GET"
            ),
            "name",
        ),
        (
            "skills",
            lambda: scope_queryset(
                SkillFile.objects.filter(
                    deleted=False,
                    name=SKILL_ENTRY_NAME,
                    entry_type="file",
                    object_key__isnull=False,
                ).exclude(object_key=""),
                scope,
            ),
            "skill_name",
        ),
        ("repos", lambda: repo_query(scope), "name"),
    ]:
        try:
            result[key] = options(factory(), name, versioned=key == "tools")
        except PermissionDenied:
            result[key] = []
    from astron_console.workflows.authorization import EXECUTE
    from astron_console.workflows.models import Workflow

    try:
        result["workflows"] = options(
            scoped(Workflow.objects.filter(deleted=False), scope, EXECUTE)
        )
    except PermissionDenied:
        result["workflows"] = []
    return result


def snapshot_references(scope, definition, *, adopt_legacy_mcp=True, check_ready=False):
    """Freeze only authorized references; expiring URLs and runtime credentials stay out."""
    result = dict(definition)
    if result.get("legacyDatasetIds"):
        raise ValidationError("旧个人Spark数据集尚未接入统一执行，原配置已保留；请重新选择知识库")
    resolve_resources(scope, result, runtime=False, check_ready=check_ready)
    result["tools"] = [select_tool(tool_query(scope), x).pk for x in refs(result.get("tools"))]
    skill_query = scope_queryset(SkillFile.objects.filter(deleted=False), scope)
    result["skills"] = [row.pk for row in skill_rows(skill_query, refs(result.get("skills")))]
    result["repoIds"] = [
        select(repo_query(scope), x, "repoId").pk for x in refs(result.get("repoIds"))
    ]
    query = scope_queryset(McpConfig.objects.filter(is_deleted=False), scope)
    identifiers = [
        select(query, x, "mcpId", "mcp_id", remote="mcp_id").pk
        for x in refs(result.get("mcpServerIds"))
    ]
    for url in refs(result.get("mcpServerUrls")):
        row = query.filter(sort_link=url).first()
        if row is None:
            if not adopt_legacy_mcp:
                raise PermissionDenied("MCP 服务未在本空间登记")
            # Adopt the retained direct endpoint as a scoped resource, without changing
            # the original Agent's configuration or publishing any credentials.
            row = McpConfig.objects.create(
                uid=scope.uid,
                space_id=scope.space_id,
                name="Agent MCP",
                sort_link=http_url(url),
                customize=True,
            )
        identifiers.append(row.pk)
    result["mcpServerIds"] = list(dict.fromkeys(identifiers))
    if identifiers:
        revisions = dict(query.filter(pk__in=identifiers).values_list("pk", "target_revision"))
        result["mcpTargetRevisions"] = {str(key): rev for key, rev in revisions.items()}
    result["mcpServerUrls"] = []
    # Keep only authorized workflow identities; runtime resolves the fixed dependency graph.
    result["workflows"] = [reference(x, "flowId", "flow_id") for x in refs(result.get("workflows"))]
    return result
