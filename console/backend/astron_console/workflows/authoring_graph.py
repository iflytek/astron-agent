"""Read-only graph projection, reference checks, and layout for compiled proposals."""

import re
from collections import defaultdict
from graphlib import CycleError, TopologicalSorter

from django.core.exceptions import ValidationError

from .authoring_catalog import KINDS
from .protocol import iter_nodes, normalize_graph


def kind(node):
    return node["id"].split("::", 1)[0]


def editable(node):
    return kind(node) in KINDS and not any(
        (
            node.get("parentId"),
            node.get("parentNode"),
            node["data"].get("parentId"),
            node.get("children"),
            node.get("nodes"),
        )
    )


def endpoints(edge):
    return edge.get("source", edge.get("sourceNodeId")), edge.get(
        "target", edge.get("targetNodeId")
    )


def project_graph(graph, selected_node_ids=()):
    graph = normalize_graph(graph)
    selected = set(selected_node_ids)
    edges = [
        dict(source=endpoints(e)[0], target=endpoints(e)[1], branch=e.get("sourceHandle"))
        for e in graph["edges"]
    ]
    focus = selected | {e["source"] for e in edges if e["target"] in selected}
    focus |= {e["target"] for e in edges if e["source"] in selected}
    nodes = []
    for n in graph["nodes"]:
        data = n["data"]
        item = {
            "id": n["id"],
            "kind": kind(n),
            "label": str(data.get("label", ""))[:160],
            "editable": editable(n),
            "selected": n["id"] in selected,
        }
        if editable(n) and (not selected or n["id"] in focus):
            for side in ("inputs", "outputs"):
                ports = []
                side_ports = data.get(side, [])
                port_error = f"请在画布上检查「{item['label']}」的输入和输出配置。"
                if not isinstance(side_ports, list):
                    raise ValidationError(port_error)
                for p in side_ports:
                    if not isinstance(p, dict) or not isinstance(p.get("schema", {}), dict):
                        raise ValidationError(port_error)
                    schema = p.get("schema", {})
                    projected = {"name": p.get("name"), "type": schema.get("type")}
                    binding = schema.get("value") or {}
                    if not isinstance(binding, dict):
                        raise ValidationError(port_error)
                    ref = binding.get("content")
                    if binding.get("type") == "ref" and isinstance(ref, dict) and ref.get("nodeId"):
                        projected["from"] = [ref["nodeId"], ref.get("name")]
                    ports.append(projected)
                item[side] = ports
            params = data.get("nodeParam", {})
            item["fields"] = {
                key: params[key]
                for key in ("template", "systemTemplate", "prompt")
                if isinstance(params.get(key), str)
            }
            if kind(n) == "if-else":
                names = {p.get("id"): p.get("name") for p in data.get("inputs", [])}
                item["branches"] = [
                    {
                        "id": case.get("id"),
                        "level": case.get("level"),
                        "logic": case.get("logicalOperator"),
                        "conditions": [
                            {
                                "left": names.get(c.get("leftVarIndex")),
                                "op": c.get("compareOperator"),
                                "right": names.get(c.get("rightVarIndex")),
                            }
                            for c in case.get("conditions", [])
                        ],
                    }
                    for case in params.get("cases", [])
                ]
            item["bindings"] = {
                key: params[key]
                for key in ("modelName", "pluginId", "operationId", "version")
                if isinstance(params.get(key), (str, int))
            }
            item["bindings"]["knowledge"] = [
                r.get("name") for r in params.get("repoList", []) if isinstance(r, dict)
            ]
        nodes.append(item)
    return {"nodes": nodes, "edges": edges}


def output_slots(outputs, path):
    """Match the canvas reference path. The ID and type belong to the selected leaf."""
    if not isinstance(path, str):
        return []
    level = outputs
    for part in path.split("."):
        matches = [item for item in level if item.get("name") == part]
        level = []
        for item in matches:
            schema = {**item, **item.get("schema", {})}
            if schema.get("type") in {"object", "array-object"}:
                level.extend(schema.get("properties") or [])
    return [
        {
            "id": item.get("id"),
            "schema": {"type": item.get("schema", {}).get("type", item.get("type", "string"))},
        }
        for item in matches
    ]


def _check_ports(node, producers, required_upstream, previous_upstream, original, touched):
    previous = original.get(node["id"], {}).get("data", {})
    old_inputs = {p.get("id"): p for p in previous.get("inputs", [])}
    name = node["data"].get("label", node["id"])
    data = node["data"]
    for p in data.get("inputs", []):
        schema = p.get("schema", {})
        value = schema.get("value") or {}
        if value.get("type") == "literal":
            continue
        ref = value.get("content")
        if not isinstance(ref, dict) or not ref.get("nodeId"):
            if touched and (p.get("required", True) or kind(node) != "plugin"):
                if kind(node) == "plugin":
                    raise ValidationError(
                        "%(step)s 的输入 %(field)s 未绑定",
                        code="missing_tool_input",
                        params={
                            "step": name,
                            "field": p.get("name"),
                            "description": p.get("description"),
                        },
                    )
                raise ValidationError(f"{name} 的输入 {p.get('name')} 未绑定")
            continue
        source_id = ref["nodeId"]
        if source_id not in producers:
            raise ValidationError(f"{name} 的输入 {p.get('name')} 引用了已删除的节点")
        binding_changed = old_inputs.get(p.get("id")) != p
        if (
            required_upstream is not None
            and source_id not in required_upstream
            and (binding_changed or previous_upstream is None or source_id in previous_upstream)
        ):
            raise ValidationError(f"{name} 的输入 {p.get('name')} 并非来自所有分支都可用的上游")
        # Routing changes can invalidate a producer without changing either port. After checking
        # availability, only re-interpret the port contract when the binding or output changed.
        original_outputs = original.get(source_id, {}).get("data", {}).get("outputs", [])
        if not binding_changed and original_outputs == producers[source_id]["data"].get(
            "outputs", []
        ):
            continue
        outputs = producers[source_id]["data"].get("outputs", [])
        matches = [
            out
            for out in output_slots(outputs, ref.get("name"))
            if not ref.get("id") or ref["id"] == out.get("id")
        ]
        if len(matches) != 1:
            raise ValidationError(f"{name} 的输入 {p.get('name')} 引用了不存在的输出")
        actual_type = matches[0].get("schema", {}).get("type")
        if schema.get("type") != actual_type and not (
            schema.get("type") == "number" and actual_type == "integer"
        ):
            raise ValidationError(f"{name} 的输入 {p.get('name')} 类型不匹配")


def _input_sources(data):
    sources = set()
    for port in data.get("inputs", []):
        value = port.get("schema", {}).get("value") or {}
        if value.get("type") == "ref" and isinstance(value.get("content"), dict):
            sources.add(value["content"].get("nodeId"))
    return sources


def _branch_return_sources(end, nodes, incoming, edges, original):
    """Only mutually exclusive, string-valued terminal adapters have a safe empty default."""
    route = end["data"].get("branchReturnRoute")
    previous = original.get(end["id"], {}).get("data", {})
    if route not in nodes and previous.get("branchReturnRoute") == route:
        # The router, its incoming result edges and both bindings must all have been removed.
        retained_sources = incoming[end["id"]] | _input_sources(end["data"])
        if _input_sources(previous).isdisjoint(retained_sources):
            del end["data"]["branchReturnRoute"]
            return set()
    error = "分支返回需要两条独立条件路径，每条路径直接连接一个文本结果到结束节点"
    if route not in nodes or kind(nodes[route]) != "if-else":
        raise ValidationError(error)
    parents = incoming[end["id"]]
    bindings = end["data"].get("inputs", [])
    if len(parents) != 2 or len(bindings) != 2:
        raise ValidationError(error)
    replies = set()
    heads = set()
    for port in bindings:
        ref = (port.get("schema", {}).get("value") or {}).get("content")
        if not isinstance(ref, dict) or ref.get("nodeId") not in parents:
            raise ValidationError(error)
        reply = ref["nodeId"]
        data = nodes[reply]["data"]
        slots = output_slots(data.get("outputs", []), ref.get("name"))
        if (
            kind(nodes[reply]) != "text-joiner"
            or len(slots) != 1
            or slots[0]["schema"]["type"] != "string"
            or data.get("nodeParam", {}).get("mode", 0) != 0
            or data["outputs"][0]["schema"].get("default", "") != ""
        ):
            raise ValidationError(error)
        replies.add(reply)
        head = reply
        while incoming[head] != {route}:
            if len(incoming[head]) != 1:
                raise ValidationError(error)
            head = next(iter(incoming[head]))
        heads.add(head)
    branches = [(endpoints(e)[1], e.get("sourceHandle")) for e in edges if endpoints(e)[0] == route]
    cases = {case["id"] for case in nodes[route]["data"]["nodeParam"].get("cases", [])}
    if (
        len(heads) != 2
        or len(replies) != 2
        or len(branches) != 2
        or heads != {target for target, _ in branches}
        or len(cases) != 2
        or cases != {handle for _, handle in branches}
    ):
        raise ValidationError(error)
    return replies


def _topology(graph):
    nodes = {
        node["id"]: node
        for node in graph["nodes"]
        if not (node.get("parentId") or node.get("parentNode") or node["data"].get("parentId"))
    }
    incoming = {n: set() for n in nodes}
    outgoing = defaultdict(set)
    handles = defaultdict(set)
    for edge in graph["edges"]:
        source, target = endpoints(edge)
        if source in nodes and target in nodes:
            incoming[target].add(source)
            outgoing[source].add(target)
            handles[source].add(edge.get("sourceHandle"))
    return nodes, incoming, outgoing, handles


def _required_sources(incoming, order):
    upstream = {}
    for n in order:
        parents = incoming[n]
        upstream[n] = set.intersection(*(upstream[p] | {p} for p in parents)) if parents else set()
    return upstream


def check_graph(graph, changed, created, original_graph):
    normalize_graph(graph)
    all_nodes = {node["id"]: node for node in iter_nodes(graph)}
    original = {node["id"]: node for node in iter_nodes(original_graph)}
    nodes, incoming, outgoing, handles = _topology(graph)
    _, old_incoming, _, _ = _topology(original_graph)
    try:
        order = list(TopologicalSorter(incoming).static_order())
    except CycleError as exc:
        raise ValidationError("顶层工作流连线形成循环") from exc
    upstream = _required_sources(incoming, order)
    try:
        previous = (
            upstream
            if incoming == old_incoming
            else _required_sources(old_incoming, TopologicalSorter(old_incoming).static_order())
        )
    except CycleError:
        # A cycle may be the reason the user is repairing this draft. Check the repaired graph
        # in full when its old guarantees cannot be computed.
        previous = {}
    starts = [n for n in nodes if kind(nodes[n]) == "node-start"]
    ends = {n for n in nodes if kind(nodes[n]) == "node-end"}
    if len(starts) != 1 or len(ends) != 1:
        raise ValidationError("工作流需要一个开始节点和结束节点")
    for n in order:
        if (not incoming[n]) != (n == starts[0]) or (not outgoing[n]) != (n in ends):
            raise ValidationError(f"请检查 {nodes[n]['data'].get('label', n)} 与起止节点之间的连线")
        if kind(nodes[n]) == "if-else" and n in changed:
            cases = nodes[n]["data"]["nodeParam"].get("cases", [])
            if (
                len(cases) < 2
                or cases[-1].get("level") != 999
                or {c["id"] for c in cases} != handles[n]
            ):
                raise ValidationError(
                    f"{nodes[n]['data'].get('label', n)} 的每个条件和兜底分支都需要出边"
                )
    for n, node in all_nodes.items():
        if n in nodes and editable(node):
            available = upstream[n]
            if kind(node) == "node-end" and node["data"].get("branchReturnRoute"):
                available = available | _branch_return_sources(
                    node, nodes, incoming, graph["edges"], original
                )
            _check_ports(node, all_nodes, available, previous.get(n), original, n in changed)
            if n in changed:
                data = node["data"]
                names = {i.get("name") for i in data.get("inputs", [])}
                params = data["nodeParam"]
                k = kind(node)
                if k in {"message", "spark-llm"} or (
                    k == "node-end" and params.get("outputMode") == 1
                ):
                    if not str(params.get("template") or "").strip():
                        raise ValidationError(f"{data.get('label', n)} 的文本模板为空")
                if k == "text-joiner" and not params.get("mode", 0) and not params.get("prompt"):
                    raise ValidationError(f"{data.get('label', n)} 的拼接模板为空")
                if k == "text-joiner" and params.get("mode") == 1:
                    inputs = data.get("inputs", [])
                    if len(inputs) != 1 or inputs[0].get("schema", {}).get("type") != "string":
                        raise ValidationError(f"{data.get('label', n)} 的文本拆分需要一个文本输入")
                if k == "knowledge-base" and "query" not in names:
                    raise ValidationError(f"{data.get('label', n)} 缺少检索词 query")
                if k == "if-else":
                    ids = {i.get("id") for i in data["inputs"]}
                    for case in params.get("cases", []):
                        for cond in case.get("conditions", []):
                            if cond.get("leftVarIndex") not in ids or (
                                cond.get("rightVarIndex") and cond["rightVarIndex"] not in ids
                            ):
                                raise ValidationError(f"{data.get('label', n)} 的条件操作数未绑定")
                for field in ("template", "prompt", "systemTemplate"):
                    value = data["nodeParam"].get(field, "")
                    if (
                        isinstance(value, str)
                        and set(re.findall(r"\{\{\s*([\w]+)\s*\}\}", value)) - names
                    ):
                        raise ValidationError(f"{data.get('label', n)} 的模板引用了未绑定输入")
        else:
            _check_ports(node, all_nodes, upstream.get(n), previous.get(n), original, False)
    occupied = [node.get("position", {}) for n, node in nodes.items() if n not in created]
    for n in order:
        if n not in created:
            continue
        parents = incoming[n]
        x = max((nodes[p].get("position", {}).get("x", 0) + 500 for p in parents), default=0)
        y = min((nodes[p].get("position", {}).get("y", 200) for p in parents), default=200)
        while any(
            abs(pos.get("x", 0) - x) < 390 and abs(pos.get("y", 0) - y) < 300 for pos in occupied
        ):
            y += 300
        position = {"x": x, "y": y}
        nodes[n]["position"] = position
        occupied.append(position)
