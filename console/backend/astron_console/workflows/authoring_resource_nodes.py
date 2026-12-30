"""Scoped contracts for workflow authoring. Discovery reads metadata and never invokes a tool."""

import copy
import hashlib
import re

from django.core.exceptions import PermissionDenied, ValidationError

from astron_console.agents import definitions
from astron_console.agents.models import Agent, AgentState
from astron_console.agents.resource_resolution import scoped
from astron_console.knowledge.models import Database, DatabaseField, DatabaseTable
from astron_console.resources import mcp, rpa
from astron_console.resources.common import UpstreamError, parsed
from astron_console.resources.models import McpConfig, RpaAssistant, RpaField

from .authorization import EXECUTE
from .models import Workflow, WorkflowVersion

RESOURCE_KINDS = {"agent", "flow", "mcp", "rpa", "database"}
FIXED_PORT_KINDS = {"agent", "flow", "mcp", "rpa", "plugin"}
RESOURCE_KEY = r"(?:(?:model|repo|tool|agent|flow|table)-\d+|(?:mcp|rpa)-\d+-[a-f0-9]{16})"
DISCOVERY_TEXT = {
    "agent": ("Agent", "调用已有 Agent", "可以先保存要使用的 Agent 版本，或调整这个步骤。"),
    "flow": ("子工作流", "调用子工作流", "请先保存子工作流的可用版本，或调整这个步骤。"),
    "mcp": ("MCP 工具", "调用 MCP 工具", "可以检查 MCP 连接及其可用工具，或修改这一步。"),
    "rpa": ("RPA 机器人", "执行机器人任务", "可以检查已接入的助手及其机器人，或修改这一步。"),
    "database": ("数据表", "操作数据表", "请选择当前空间内的数据表，或告诉我如何调整这一步。"),
}
RESOURCE_INSTRUCTIONS = """
Use bindResource for existing agent, flow (child workflow), mcp (server tool), rpa (robot) and
database (a particular table). Use find_resource for missing contracts. Never invent resource
IDs, tool names, endpoints, credentials or table columns. Bind the resource before its inputs.
For database call configureDatabase {node,action:"select"|"insert"|"update"|"delete",
fields?:["contractColumn"],where?:[{field:"column",operator:"=",input:"boundInput"}],limit?:50}.
Bind named inputs first. For insert/update, fields lists the columns to change, with one
bindInput of the same name per written column. For update/delete a filter is required. Only
create a write when the user explicitly requests it. For reads, outputList contains the rows.
"""


def port(name, typ, required=False):
    return {"name": name, "type": typ, "required": required}


def port_contract(name, schema, required=False):
    """Retain public types and nested property names, dropping example values and defaults."""
    if not isinstance(schema, dict) or not isinstance(name, str) or not name:
        raise ValueError("invalid port")
    typ = schema.get("type", "string")
    if typ == "array":
        items = schema.get("items", {})
        typ = "array-" + items.get("type", "object")
        schema = items
    if typ not in {
        "string",
        "integer",
        "number",
        "boolean",
        "object",
        "array-string",
        "array-integer",
        "array-number",
        "array-boolean",
        "array-object",
    }:
        raise ValueError("unsupported port type")
    result = port(name, typ, required)
    properties = schema.get("properties")
    if isinstance(properties, list):
        result["properties"] = [
            port_contract(p["name"], p.get("schema", p), bool(p.get("required")))
            for p in properties
        ]
    elif isinstance(properties, dict):
        result["properties"] = [
            port_contract(key, child, key in schema.get("required", []))
            for key, child in properties.items()
        ]
    return result


def check_database_ports(node, columns):
    data = node["data"]
    params = data["nodeParam"]
    mode = params.get("mode")
    names = params.get("assignmentList") or []
    if mode not in (1, 2, 3, 4) or any(n not in columns for n in names):
        raise ValidationError("数据表的操作或字段已变化，请重新选择")
    inputs = {p["name"]: p for p in data.get("inputs", [])}
    slots = {p["id"]: p for p in inputs.values()}
    consumed = set()
    for case in params.get("cases", []):
        for condition in case["conditions"]:
            field = columns.get(condition["fieldName"])
            slot = slots.get(condition["varIndex"])
            if not field or not slot or not _compatible(field["type"], slot["schema"]["type"]):
                raise ValidationError("数据表筛选条件与字段不匹配")
            consumed.add(slot["name"])
    if mode in (2, 4) and not consumed:
        raise ValidationError("更新和删除需要指定筛选条件")
    if mode in (1, 2):
        if not names or any(
            n not in inputs
            or columns[n]["system"]
            or not _compatible(columns[n]["type"], inputs[n]["schema"]["type"])
            for n in names
        ):
            raise ValidationError("写入字段必须有对应输入且可修改")
        consumed.update(names)
        if mode == 1 and any(
            n not in names and c["required"] and not c["system"] and not c["hasDefault"]
            for n, c in columns.items()
        ):
            raise ValidationError("新增数据需要填写数据表的必填字段")
    if set(inputs) != consumed:
        raise ValidationError("请配置数据表输入对应的写入字段或筛选条件")


def child_contract(version):
    nodes = parsed(version.data)["nodes"]
    start = next(n["data"] for n in nodes if n["id"].startswith("node-start::"))
    end = next(n["data"] for n in nodes if n["id"].startswith("node-end::"))

    def ports(items):
        return [port_contract(p["name"], p["schema"], bool(p.get("required"))) for p in items]

    outputs = (
        [port("content", "string")]
        if end["nodeParam"].get("outputMode") == 1
        else ports(end.get("inputs", []))
    )
    return ports(start.get("outputs", [])), outputs


def agent_entries(scope, row_id):
    query = scoped(Agent.objects.filter(is_delete=0, version=1), scope, definitions.READ)
    states = AgentState.objects.filter(current_version_id__isnull=False)
    if row_id is not None:
        query = query.filter(pk=row_id)
    return {
        f"agent-{row.pk}": {
            "kind": "agent",
            "name": row.bot_name or str(row.pk),
            "agentId": row.pk,
            "inputs": [port("input", "string", True)],
            "outputs": [port("output", "string"), port("REASONING_CONTENT", "string")],
        }
        for row in query.filter(pk__in=states.values("agent_id")).only("id", "bot_name")
    }


def flow_entries(scope, row_id):
    query = scoped(
        Workflow.objects.filter(deleted=False, current_version_id__isnull=False), scope, EXECUTE
    )
    if row_id is not None:
        query = query.filter(pk=row_id)
    flows = list(query.only("id", "flow_id", "name", "current_version_id"))
    versions = WorkflowVersion.objects.filter(
        pk__in=[f.current_version_id for f in flows], deleted=1, is_deleted=0
    ).in_bulk()
    entries = {}
    for row in flows:
        version = versions.get(row.current_version_id)
        if version is None or version.flow_id != row.flow_id:
            continue
        try:
            inputs, outputs = child_contract(version)
        except (KeyError, ValueError, TypeError, AttributeError, StopIteration):
            continue
        entries[f"flow-{row.pk}"] = {
            "kind": "flow",
            "name": row.name,
            "flowId": row.flow_id,
            "version": version.version_num,
            "inputs": inputs,
            "outputs": outputs,
        }
    return entries


def database_entries(scope, row_id):
    query = scoped(
        Database.objects.filter(deleted=0, db_id__isnull=False),
        scope,
        "DataBaseController_getDatabaseInfo_GET",
    )
    dbs = query.only("id", "name").in_bulk()
    tables = DatabaseTable.objects.filter(db_id__in=dbs, deleted=0)
    if row_id is not None:
        tables = tables.filter(pk=row_id)
    columns = {}
    for field in DatabaseField.objects.filter(tb_id__in=tables.values("id")):
        columns.setdefault(field.tb_id, {})[field.name] = {
            "type": (field.type or "String").lower(),
            "required": bool(field.is_required),
            "system": bool(field.is_system),
            "hasDefault": field.default_value is not None,
        }
    return {
        f"table-{t.pk}": {
            "kind": "database",
            "name": t.name,
            "description": dbs[t.db_id].name or "",
            "dbId": str(t.db_id),
            "tableName": t.name,
            "columns": columns.get(t.pk, {}),
        }
        for t in tables
        if t.name
    }


def remote_key(kind, pk, identity):
    suffix = hashlib.sha256(identity.encode()).hexdigest()[:16]
    return f"{kind}-{pk}-{suffix}"


def mcp_entries(scope, row_id):
    query = scoped(McpConfig.objects.filter(is_deleted=False), scope, mcp.READ)
    rows = list(query.filter(pk=row_id) if row_id is not None else query)
    discoveries = mcp.discover_many(rows)
    entries = {}
    for row in rows:
        for server in discoveries[row.pk]["tools"]["servers"]:
            if server.get("server_status") != 0:
                continue
            for tool in server.get("tools", []):
                try:
                    name, schema = tool["name"], tool["inputSchema"]
                    if not isinstance(name, str) or not name:
                        continue
                    inputs = [
                        port_contract(k, v, k in schema.get("required", []))
                        for k, v in schema.get("properties", {}).items()
                    ]
                except (ValueError, TypeError, KeyError, AttributeError):
                    continue
                entries[remote_key("mcp", row.pk, name)] = {
                    "kind": "mcp",
                    "name": name,
                    "description": row.name,
                    "toolName": name,
                    "mcpServerId": str(row.pk),
                    "inputs": inputs,
                }
    return entries


def rpa_entries(scope, row_id):
    query = scoped(RpaAssistant.objects.filter(status=1), scope, rpa.READ, "user_id")
    if row_id is not None:
        query = query.filter(pk=row_id)
    entries = {}
    for row in query:
        credentials = dict(
            RpaField.objects.filter(assistant_id=row.pk).values_list("field_key", "field_value")
        )
        try:
            robots = rpa.robot_list(credentials)["records"]
        except (UpstreamError, ValidationError, KeyError, TypeError, AttributeError):
            continue
        for robot in robots:
            try:
                project = str(robot["project_id"])
                version = int(robot["version"]) if robot.get("version") is not None else None
                name = robot["name"]
                if not project or not name:
                    continue
                ports = [[], []]
                for p in robot.get("parameters", []):
                    ports[p["varDirection"]].append(
                        port_contract(p["varName"], p, bool(p.get("required")))
                    )
            except (IndexError, KeyError, ValueError, TypeError):
                continue
            entries[remote_key("rpa", row.pk, project)] = {
                "kind": "rpa",
                "name": name,
                "description": row.assistant_name,
                "projectId": project,
                "assistantId": row.pk,
                "source": robot.get("platform") or "xiaowu",
                "version": version,
                "inputs": ports[0],
                "outputs": ports[1],
            }
    return entries


def resource_entries(scope, kind, row_id=None):
    getter = {
        "agent": agent_entries,
        "flow": flow_entries,
        "database": database_entries,
        "mcp": mcp_entries,
        "rpa": rpa_entries,
    }[kind]
    try:
        return getter(scope, row_id)
    except PermissionDenied:
        return {}


def bind_extended(compiler, node, key, entry):
    from .authoring_graph import kind

    k = kind(node)
    params = node["data"]["nodeParam"]
    if k == "agent":
        params.update(agentId=entry["agentId"], agentName=entry["name"])
    elif k == "flow":
        params.update(flowId=entry["flowId"], version=entry["version"])
    elif k == "database":
        # A change of table must not inherit an operation that wrote to a different table.
        if params.get("dbId") != entry["dbId"] or params.get("tableName") != entry["tableName"]:
            node["data"]["inputs"] = []
            for field in ("sql", "assignmentList", "orderData", "cases"):
                params.pop(field, None)
            params.pop("mode", None)
        params.update(dbId=entry["dbId"], tableName=entry["tableName"])
    elif k == "mcp":
        params.update(mcpServerId=entry["mcpServerId"], toolName=entry["toolName"])
    elif k == "rpa":
        params.update(
            {field: entry[field] for field in ("assistantId", "projectId", "source", "version")}
        )
        params.pop("header", None)
    compiler.bound_resources[node["id"]] = entry
    node["data"]["authoringResourceKey"] = key
    node["data"]["authoringResourceName"] = entry["name"]
    for side in ("inputs", "outputs"):
        if side in entry:
            compiler.resource_ports(node, side, entry[side])


def configure_database(compiler, node, op):
    from .authoring_compiler import fields, require
    from .authoring_graph import kind

    fields(op, ("op", "node", "action"), ("fields", "where", "limit"))
    entry = compiler.bound_resources.get(node["id"])
    require(kind(node) == "database" and entry, "请先选择当前空间的数据库和表")
    action = op["action"]
    modes = {"select": 3, "insert": 1, "update": 2, "delete": 4}
    require(isinstance(action, str) and action in modes, "请选择查询、新增、更新或删除")
    cols = entry["columns"]
    names = op.get("fields", [])
    require(
        isinstance(names, list)
        and all(isinstance(n, str) and n in cols for n in names)
        and len(names) == len(set(names)),
        "请使用所选表中列出的字段",
    )
    inputs = {p["name"]: p for p in node["data"]["inputs"]}
    written = set(names) if action in {"insert", "update"} else set()
    if action in {"insert", "update"}:
        require(
            written and written.issubset(inputs) and not any(cols[n]["system"] for n in written),
            "写入字段必须有对应输入且可修改",
        )
        for name in written:
            require(
                _compatible(cols[name]["type"], inputs[name]["schema"]["type"]),
                f"字段 {name} 的输入类型不匹配",
            )
        if action == "insert":
            require(
                all(
                    n in written or c["system"] or not c["required"] or c["hasDefault"]
                    for n, c in cols.items()
                ),
                "新增数据需要填写数据表的必填字段",
            )
    if action == "delete":
        require(not names, "删除操作不使用输出字段或写入字段")
    filters = op.get("where", [])
    require(
        isinstance(filters, list)
        and len(filters) <= 32
        and (action not in {"update", "delete"} or filters),
        "更新和删除需要指定筛选条件",
    )
    require(action != "insert" or not filters, "新增数据不使用筛选条件")
    conditions, consumed = [], set(written)
    for item in filters:
        fields(item, ("field", "operator", "input"))
        col, operator, name = item["field"], item["operator"], item["input"]
        require(
            isinstance(col, str) and col in cols and isinstance(name, str) and name in inputs,
            "筛选条件需要已声明的表字段和已绑定的输入",
        )
        require(operator in ("=", "!=", "<", ">", "<=", ">=", "like", "not like"), "筛选运算符无效")
        require(
            _compatible(cols[col]["type"], inputs[name]["schema"]["type"]),
            f"筛选字段 {col} 的输入类型不匹配",
        )
        conditions.append(
            {
                "id": compiler.uid(),
                "fieldName": col,
                "fieldType": cols[col]["type"],
                "selectCondition": operator,
                "varIndex": inputs[name]["id"],
            }
        )
        consumed.add(name)
    require(set(inputs) == consumed, "请移除未用于当前操作的数据表输入")
    limit = op.get("limit", 50)
    require(
        type(limit) is int and 1 <= limit <= 1000 and ("limit" not in op or action == "select"),
        "查询条数必须在 1 到 1000 之间",
    )
    params = node["data"]["nodeParam"]
    params.update(
        mode=modes[action],
        assignmentList=list(names),
        orderData=[],
        limit=limit,
        cases=[{"id": compiler.uid(), "logicalOperator": "and", "conditions": conditions}]
        if conditions
        else [],
    )
    outputs = node["data"]["outputs"]
    if action == "delete":
        node["data"]["outputs"] = [p for p in outputs if p["name"] != "outputList"]
    else:
        slot = next((p for p in outputs if p["name"] == "outputList"), None)
        if slot is None:
            slot = copy.deepcopy(
                next(
                    p
                    for p in compiler.templates["database"]["data"]["outputs"]
                    if p["name"] == "outputList"
                )
            )
            slot["id"] = compiler.uid()
            outputs.append(slot)
        # The runtime projects written rows onto these named result fields. Keep
        # their canvas IDs stable when a later turn edits the operation.
        result_columns = names or list(cols)
        slot["schema"]["properties"] = compiler.plugin_properties(
            [port(n, cols[n]["type"], required=True) for n in result_columns],
            slot["schema"].get("properties", []),
        )


def _compatible(column_type, value_type):
    return column_type == value_type or (column_type, value_type) in {
        ("number", "integer"),
        ("time", "string"),
    }


def recheck_resource_bindings(graph, scope, workflow):
    """Compare a newly proposed binding against current authorized contracts before each save."""
    from .protocol import iter_nodes

    saved = {n["id"]: n for n in iter_nodes(parsed(workflow.data))} if workflow else {}
    seen = {}
    for node in iter_nodes(graph):
        key = node["data"].get("authoringResourceKey")
        if not key or node == saved.get(node["id"]):
            continue
        kind = node["id"].split("::", 1)[0]
        if (
            kind not in RESOURCE_KINDS
            or not isinstance(key, str)
            or not re.fullmatch(RESOURCE_KEY, key)
        ):
            raise ValidationError("资源选择已变更，请重新选择")
        row_id = int(key.split("-")[1])
        if (kind, row_id) not in seen:
            seen[kind, row_id] = resource_entries(scope, kind, row_id)
        entry = seen[kind, row_id].get(key)
        if not entry:
            raise ValidationError(f"「{node['data']['label']}」的资源已不可用，请重新选择")
        params = node["data"]["nodeParam"]
        if kind == "flow" and workflow and entry["flowId"] == workflow.flow_id:
            raise ValidationError("子工作流不能引用自身")
        for name in (
            "agentId",
            "flowId",
            "mcpServerId",
            "toolName",
            "assistantId",
            "projectId",
            "version",
            "tableName",
            "dbId",
        ):
            if name in entry and params.get(name) != entry[name]:
                raise ValidationError("已选资源版本或操作已变化，请重新生成")
        for side in ("inputs", "outputs"):
            if side not in entry:
                continue
            contract = {p["name"]: p for p in entry[side]}
            current = {
                p["name"]: port_contract(p["name"], p["schema"], bool(p.get("required")))
                for p in node["data"][side]
            }
            if any(n not in contract or contract[n] != v for n, v in current.items()) or any(
                name not in current
                for name, field in contract.items()
                if side == "outputs" or field["required"]
            ):
                raise ValidationError("资源输入输出已变化，请重新生成")
        if kind == "database":
            check_database_ports(node, entry["columns"])
