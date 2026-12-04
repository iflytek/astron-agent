"""Compile the editor's flat, parent-scoped iteration and loop subgraphs."""

from copy import deepcopy

from django.core.exceptions import ValidationError

CONTAINERS = {"iteration", "loop"}
BOUNDARIES = {f"{kind}-node-{side}" for kind in CONTAINERS for side in ("start", "end")}

CONTAINER_INSTRUCTIONS = """
For iteration (map over an array) or loop (bounded stateful repetition) use addNode as usual.
The compiler creates two boundary nodes with aliases <key>_start and <key>_end. They are
initially unconnected. Create each body step with addNode {..., parent:"<key>"} and use connect
within the body from its start to its end. Connect the container itself on the outer path.
For iteration, bindInput on the container named input from an upstream array. The body's
start.input is its current element. Bind the body's end.output to the transformed element.
The container exposes output as the collected array. For parallel items optionally use
setIteration {node,concurrency:2..10,errorStrategy:"fail_fast"|"continue"|"ignore_error_output"};
concurrency 1 means serial. Keep interactive question-answer bodies serial.
For loop use setLoop {node,maxCount:1..100,variables:[{name,literal:initialValue}
or {name,from:[source,output]}],until?:{left:variableName,operator,value?:literal}}.
For existing loops, setLoop may omit unchanged maxCount, variables and until.
Use <key>_start.<name> as current state, bind matching inputs on <key>_end to update it, and read
<key>.<name> after the loop. For an unconditional break connect the last body step directly to a \
loop-exit
inside that loop, leaving <key>_end disconnected. For a conditional break connect the stop branch
to loop-exit and connect the continuing branch to <key>_end. Never connect loop-exit onward.
Bind the exit inputs to the final values of any changed state variables. \
Use scoped edges only. A container cannot be nested inside another container.
Example operations for formatting a collection of strings, in compilation order:
[{"op":"addOutput","node":"start","name":"rows","type":"array-string","required":true},
{"op":"addNode","key":"batch","kind":"iteration","label":"逐项格式化"},
{"op":"bindInput","node":"batch","input":"input","from":["start","rows"]},
{"op":"addNode","key":"format","kind":"text-joiner","label":"格式化条目","parent":"batch"},
{"op":"setField","node":"format","field":"template","value":"条目：{{row}}"},
{"op":"bindInput","node":"format","input":"row","from":["batch_start","input"]},
{"op":"bindInput","node":"batch_end","input":"output","from":["format","output"]},
{"op":"connect","source":"batch_start","target":"format"},
{"op":"connect","source":"format","target":"batch_end"},
{"op":"connect","source":"start","target":"batch"},
{"op":"connect","source":"batch","target":"end"},
{"op":"setField","node":"end","field":"outputMode","value":0},
{"op":"bindInput","node":"end","input":"output","from":["batch","output"]}]
For a loop that must exit after returning its first processed state, configure a state variable
with setLoop, connect <key>_start -> body -> loop-exit, bind the exit input with the same name
as the state variable from the body output, and bind the outer end from the container variable.
Use a text-joiner for a textual transformation. For a user-specified constant list, use a
zero-input code node returning a named array-string output and bind the iteration input to it.
""".strip()


def parent_id(node):
    return node.get("parentId") or node.get("parentNode") or node["data"].get("parentId")


def node_kind(node):
    return node["id"].split("::", 1)[0]


def assign_parent(node, parent):
    node.update(parentId=parent["id"], extent="parent", zIndex=1, draggable=False)
    node["data"]["parentId"] = parent["id"]


def boundaries(compiler, parent):
    k = node_kind(parent)
    children = [n for n in compiler.nodes.values() if parent_id(n) == parent["id"]]
    result = []
    for side in ("start", "end"):
        matches = [n for n in children if node_kind(n) == f"{k}-node-{side}"]
        if len(matches) != 1:
            raise ValidationError(f"请先检查「{parent['data']['label']}」的内部起止节点")
        result.append(matches[0])
    return result


def init_container(compiler, parent, key):
    k = node_kind(parent)
    for side, label in (("start", "开始"), ("end", "结束")):
        boundary_kind = f"{k}-node-{side}"
        alias = f"{key}_{side}"
        if alias in compiler.aliases:
            raise ValidationError("容器起止节点代号已被使用")
        identifier = f"{boundary_kind}::{compiler.uid()}"
        data = {
            "label": label,
            "nodeMeta": {"nodeType": "基础节点", "aliasName": label + "节点"},
            "inputs": [],
            "outputs": [],
            "nodeParam": {} if side == "start" else {"outputMode": 0, "template": ""},
        }
        node = {
            "id": identifier,
            "type": "custom",
            "nodeType": boundary_kind,
            "position": {"x": 0, "y": 0},
            "data": data,
        }
        assign_parent(node, parent)
        compiler.aliases[alias] = identifier
        compiler.nodes[identifier] = node
        compiler.graph["nodes"].append(node)
        compiler.created.add(identifier)
        compiler.changed.add(identifier)
        if side == "start":
            parent["data"]["nodeParam"][f"{k.title()}StartNodeId"] = identifier
    parent["data"]["outputs"] = []
    if k == "iteration":
        parent["data"]["nodeParam"].update(key="input", runMode="serial", isParallel=False)


def _replace_port(compiler, ports, name, schema):
    port = next((p for p in ports if p.get("name") == name), None)
    if port is None:
        port = {"id": compiler.uid(), "name": name}
        ports.append(port)
    port["schema"] = schema
    return port


def after_bind(compiler, node, port):
    """Synchronize item and collection ports after their concrete source type is known."""
    k = node_kind(node)
    name = port["name"]
    schema = port["schema"]
    typ = schema["type"]
    if k == "loop":
        # The runtime resolves loopVariables, while the graph validator also checks canvas inputs.
        for variable in node["data"]["nodeParam"].get("loopVariables", []):
            if variable.get("name") != name:
                continue
            value = deepcopy(schema["value"])
            if value["type"] == "literal" and typ != "string":
                import json

                value["content"] = json.loads(value["content"])
            variable["value"] = value
            break
    elif k == "iteration":
        if len(node["data"]["inputs"]) != 1 or not typ.startswith("array-"):
            raise ValidationError("迭代需要一个数组输入")
        start, _ = boundaries(compiler, node)
        node["data"]["nodeParam"]["key"] = name
        element = {**deepcopy(schema), "type": typ.removeprefix("array-")}
        element.pop("value", None)
        start["data"]["outputs"] = [
            _replace_port(compiler, start["data"]["outputs"], name, element)
        ]
        compiler.changed.add(start["id"])
    elif k == "iteration-node-end":
        parent = compiler.nodes[parent_id(node)]
        if typ.startswith("array-"):
            raise ValidationError("迭代单项输出请使用基础类型或对象，当前画布不支持嵌套数组")
        result = {**deepcopy(schema), "type": f"array-{typ}"}
        result.pop("value", None)
        _replace_port(compiler, parent["data"]["outputs"], name, result)
        compiler.changed.add(parent["id"])
    elif k in {"loop-node-end", "loop-exit"}:
        parent = compiler.nodes[parent_id(node)]
        matches = [v for v in parent["data"]["outputs"] if v["name"] == name]
        if len(matches) != 1 or matches[0]["schema"]["type"] != typ:
            raise ValidationError("循环返回值必须与声明的循环变量名称、类型一致")


def configure_iteration(compiler, op):
    from .authoring_compiler import fields, require

    fields(op, ("op", "node", "concurrency"), ("errorStrategy",))
    node = compiler.node(op["node"])
    concurrency = op["concurrency"]
    strategy = op.get("errorStrategy", node["data"]["nodeParam"].get("errorStrategy", "fail_fast"))
    require(
        node_kind(node) == "iteration"
        and type(concurrency) is int
        and 1 <= concurrency <= 10
        and strategy in ("fail_fast", "continue", "ignore_error_output"),
        "请为迭代设置 1 至 10 的并发数及有效错误处理方式",
    )
    params = node["data"]["nodeParam"]
    params.update(
        isParallel=concurrency > 1,
        runMode="parallel" if concurrency > 1 else "serial",
        errorStrategy=strategy,
    )
    if concurrency > 1:
        params["maxConcurrency"] = concurrency
    else:
        params.pop("maxConcurrency", None)
    compiler.changed.add(node["id"])


def configure_loop(compiler, op):
    from .authoring_compiler import BINARY, UNARY, comparison_types, fields, require

    fields(op, ("op", "node"), ("maxCount", "variables", "until"))
    node = compiler.node(op["node"])
    params = node["data"]["nodeParam"]
    count = op.get("maxCount", params.get("maxLoopCount", 10))
    require(
        node_kind(node) == "loop" and type(count) is int and 1 <= count <= 100,
        "循环次数须在 1 至 100 之间",
    )
    start, end = boundaries(compiler, node)
    if "variables" in op:
        _set_loop_variables(compiler, node, start, end, op["variables"])
    variables = {v["name"]: v for v in params.get("loopVariables", [])}
    if "until" not in op:
        conditions = params.get("termination", {}).get("conditions", [])
        valid = {v["id"] for v in variables.values()} | set(variables)
        require(
            all(
                c.get("leftVarIndex") in valid
                and (
                    not c.get("rightVarIndex")
                    or c["rightVarIndex"] in valid
                    or c.get("rightValue") is not None
                )
                for c in conditions
            ),
            "循环变量已变更，请同时更新使用它的终止条件",
        )
    elif op["until"] is None:
        params["termination"] = {"logicalOperator": "and", "conditions": []}
    else:
        until = op["until"]
        fields(until, ("left", "operator"), ("value",))
        left, operator = until["left"], until["operator"]
        require(
            isinstance(left, str)
            and left in variables
            and isinstance(operator, str)
            and operator in UNARY | BINARY
            and ("value" in until) == (operator in BINARY),
            "循环终止条件需要有效的变量、运算符和比较值",
        )
        test = {"leftVarIndex": variables[left]["id"], "compareOperator": operator}
        if operator in BINARY:
            value = until["value"]
            typ = {str: "string", bool: "boolean", int: "integer", float: "number"}.get(type(value))
            require(
                typ and comparison_types(operator, variables[left]["schema"]["type"], typ),
                "循环终止条件类型不匹配",
            )
            test["rightValue"] = {"type": "literal", "content": value}
        params["termination"] = {"logicalOperator": "and", "conditions": [test]}
    params["maxLoopCount"] = count
    compiler.changed.add(node["id"])


def _set_loop_variables(compiler, node, start, end, specs):
    from .authoring_compiler import fields, require, word

    require(isinstance(specs, list) and 1 <= len(specs) <= 64, "请提供循环变量及初始值")
    data = node["data"]
    old_vars = {v["name"]: v for v in data["nodeParam"].get("loopVariables", [])}
    old_inputs = {p["name"]: p for p in data["inputs"]}
    data["inputs"] = []
    variables = {}
    for spec in specs:
        fields(spec, ("name", "from" if isinstance(spec, dict) and "from" in spec else "literal"))
        name = word(spec["name"])
        require(name not in variables, "循环变量名重复")
        if name in old_inputs:
            data["inputs"].append(old_inputs[name])
        compiler.bind(node, {**spec, "input": name})
        bound = data["inputs"][-1]
        schema = deepcopy(bound["schema"])
        value = schema.pop("value")
        if "literal" in spec:
            value["content"] = spec["literal"]
        variables[name] = {
            "id": old_vars.get(name, {}).get("id") or compiler.uid(),
            "name": name,
            "schema": schema,
            "value": value,
        }
    ports = [{k: deepcopy(v[k]) for k in ("id", "name", "schema")} for v in variables.values()]
    data["outputs"] = ports
    start["data"]["outputs"] = deepcopy(ports)
    # A retained state value passes unchanged to the next round until a body result replaces it.
    end["data"]["inputs"] = [p for p in end["data"]["inputs"] if p["name"] in variables]
    for v in variables.values():
        if not any(p["name"] == v["name"] for p in end["data"]["inputs"]):
            compiler.bind(end, {"input": v["name"], "from": [start["id"], v["name"]]})
    data["nodeParam"]["loopVariables"] = list(variables.values())
    compiler.changed.update((start["id"], end["id"]))
