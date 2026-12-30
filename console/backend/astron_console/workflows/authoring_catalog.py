"""Public resource contracts for workflow authors and server-side binding checks."""

from django.core.exceptions import PermissionDenied, ValidationError
from django.db.models import Q

from astron_console.agents.resource_resolution import repo_query, scoped, tool_query
from astron_console.resources.common import parsed
from astron_console.resources.model_views import _java_llm_id
from astron_console.resources.models import ConfigInfo, Model
from astron_console.resources.tavily import TAG as TAVILY_TAG

from .authoring_local_nodes import needs_local_model
from .authoring_resource_nodes import recheck_resource_bindings
from .protocol import authorized_params, iter_nodes
from .tool_catalog import canvas_tool

KINDS = {
    "node-start",
    "node-end",
    "text-joiner",
    "message",
    "spark-llm",
    "if-else",
    "knowledge-base",
    "plugin",
    "ifly-code",
    "decision-making",
    "iteration",
    "loop",
    "loop-exit",
    "node-variable",
    "extractor-parameter",
    "variable-aggregation",
    "question-answer",
    "database",
    "agent",
    "flow",
    "mcp",
    "rpa",
}


def templates():
    rows = ConfigInfo.objects.filter(category="WORKFLOW_NODE_TEMPLATE", is_valid=1).order_by("id")
    result = {}
    for raw in rows.values_list("value", flat=True):
        if not isinstance(raw, str) or not raw.lstrip().startswith("{"):
            continue
        value = parsed(raw)
        if isinstance(value, dict) and value.get("idType") in KINDS:
            result[value["idType"]] = value
    return result


def _ports(parameters):
    result = []
    for item in parameters:
        if item.get("open") is False:
            continue
        kind = item["type"]
        children = item.get("children", [])
        if kind == "array":
            if not children:
                raise ValidationError("工具数组缺少元素类型")
            kind = "array-" + children[0]["type"]
            children = children[0].get("children", [])
        if kind.removeprefix("array-") not in {"integer", "number", "string", "boolean", "object"}:
            raise ValidationError("工具参数类型不支持编排")
        port = {"name": item["name"], "type": kind, "required": bool(item.get("required"))}
        description = item.get("description")
        if isinstance(description, str) and description.strip():
            port["description"] = description.strip()[:250]
        if children:
            port["properties"] = _ports(children)
        result.append(port)
    return result


def _tool_entry(row):
    contract = parsed(canvas_tool(row).get("webSchema", ""), {})
    if not all(
        isinstance(contract.get(key), list) for key in ("toolRequestInput", "toolRequestOutput")
    ):
        return None
    inputs = contract["toolRequestInput"]
    business = []

    def business_names(items):
        for item in items:
            if item.get("from") == 1 and item.get("fatherType") != "array":
                business.append(item["name"])
            business_names(item.get("children", []))

    business_names(inputs)
    return {
        "kind": "plugin",
        "name": row.name,
        "description": (row.description or "")[:512],
        "pluginId": row.tool_id,
        "operationId": row.operation_id,
        "version": row.version,
        "inputs": _ports(inputs),
        "outputs": _ports(contract["toolRequestOutput"]),
        "businessInput": business,
    }


def model_catalog(scope):
    entries = {}
    try:
        models = scoped(
            Model.objects.filter(operation="chat", is_deleted=False, enable=True),
            scope,
            "ModelController_list_POST",
        )
        for row in (
            models.filter(
                Q(auth_mode="none", provider="openai")
                | (Q(auth_mode="api_key", api_key__isnull=False) & ~Q(api_key=""))
            )
            .exclude(url__isnull=True)
            .exclude(url="")
            .only("name", "domain", "desc", "id", "provider", "multi_mode", "is_think")
            .order_by("id")
        ):
            entries[f"model-{row.pk}"] = {
                "kind": "spark-llm",
                "name": row.name or row.domain,
                "description": (row.desc or "")[:512],
                "id": row.pk,
                "llmId": _java_llm_id(row.pk),
                "domain": row.domain,
                "provider": row.provider or "openai",
                "multiMode": bool(row.multi_mode),
                "isThink": bool(row.is_think),
            }
    except PermissionDenied:
        pass
    return entries


def catalog_for(scope):
    """All entries are safe to serialize; do not include credentials, URLs or schema defaults."""
    entries = model_catalog(scope)
    try:
        for row in (
            repo_query(scope)
            .exclude(core_repo_id__isnull=True)
            .exclude(core_repo_id="")
            .order_by("id")
        ):
            entries[f"repo-{row.pk}"] = {
                "kind": "knowledge-base",
                "name": row.name or str(row.pk),
                "description": row.description or "",
                "id": str(row.pk),
                "coreRepoId": row.core_repo_id,
                "tag": row.tag or "",
            }
    except PermissionDenied:
        pass
    try:
        rows = tool_query(scope).exclude(tool_tag=TAVILY_TAG).order_by("id")
        for row in rows:
            if not (row.tool_id and row.operation_id and row.version):
                continue
            try:
                entry = _tool_entry(row)
            except (ValidationError, KeyError, TypeError, ValueError, RecursionError):
                continue
            if entry is not None:
                entries[f"tool-{row.pk}"] = entry
    except PermissionDenied:
        pass
    return entries


def requires_model(node):
    return node["id"].startswith("spark-llm::") or needs_local_model(node)


def check_resources(graph, workflow, scope):
    recheck_resource_bindings(graph, scope, workflow)
    issues = []
    for node in iter_nodes(graph):
        kind = node["id"].split("::", 1)[0]
        model_node = requires_model(node)
        if kind not in {"knowledge-base", "plugin"} and not model_node:
            continue
        if model_node and not node["data"]["nodeParam"].get("modelId"):
            label = node["data"].get("label") or "大模型"
            issues.append(
                {
                    "nodeId": node["id"],
                    "code": "missing_model",
                    "message": f"试运行前，请在「{label}」节点选择执行模型。",
                }
            )
            continue
        authorized_params(node, workflow, scope)
    return issues
