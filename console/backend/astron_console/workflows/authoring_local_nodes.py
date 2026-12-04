"""Canvas contracts for intent routing, interviews, extraction and workflow variables."""

import json
import re

from django.core.exceptions import ValidationError

LOCAL_INSTRUCTIONS = """
Use setField with these additional business fields:
decision-making: bind Query to the user's text. Set intents to [{key,name,description}, ...,
{key,default:true}], with a final fallback. Connect each outgoing edge with its branch key.
For existing branches use the existing id as key to retain its edges.
extractor-parameter: bind its single input named input and set extractedFields to a complete list
of {name,type,description,required}. Use primitive or array-of-primitive types.
Bind an authorized spark-llm model to a decision or extractor only if requested.
question-answer: set question to the text to ask. The default is direct user input with outputs
query and content. For choice routing set options to [{key,text},...,{key,default:true}].
Connect each option including the fallback with its branch key. To require an explicit choice,
omit the fallback. Empty options switches to direct input. Bind any {{variables}} in the question.
variable-aggregation: set candidates to ordered [[sourceNode,outputName], ...] of the same type.
When users can leave candidate fields blank (e.g. preferred text then alternative text), make
each such start field optional. For an existing primary AGENT_USER_INPUT use
{"op":"setStartRequired","node":"start","name":"userInput","required":false}; for a new alternate
use addOutput with required:false. If primary and alternate are custom fields, also mark the unused
starter userInput optional. For branch outputs keep their producers' input contracts unchanged.
Output is output (the first non-empty value); optional fallback is a literal value of that type.
node-variable: for writing persistent workflow variables bind inputs named after the stored keys.
To read keys set storedVariables to [[setterNode,inputName],...]; the getter exposes those names.
Keep stored variables scoped to the current workflow. Use user-facing labels for all nodes.
""".strip()


def _kind(node):
    return node["id"].split("::", 1)[0]


def needs_local_model(node):
    return _kind(node) in {"decision-making", "extractor-parameter"} or (
        _kind(node) == "question-answer"
        and bool(node["data"]["nodeParam"].get("directAnswer", {}).get("handleResponse"))
    )


def _check(condition, message):
    if not condition:
        raise ValidationError(message)


def _branch_rows(node):
    params = node["data"]["nodeParam"]
    if _kind(node) == "decision-making":
        return params.get("intentChains", [])
    if _kind(node) == "question-answer" and params.get("answerType") == "option":
        return params.get("optionAnswer", [])
    return None


def local_branch_ids(node):
    rows = _branch_rows(node)
    if rows is None:
        return None
    _check(
        isinstance(rows, list)
        and all(isinstance(row, dict) and isinstance(row.get("id"), str) for row in rows),
        "请检查该节点的分支配置",
    )
    return {row["id"] for row in rows}


def _branches(compiler, node, value, *, intents):
    from .authoring_compiler import SYMBOL, fields, short

    _check(isinstance(value, list) and 0 <= len(value) <= 27, "请提供有效的意图或选项列表")
    params = node["data"]["nodeParam"]
    key_name = "intentChains" if intents else "optionAnswer"
    prefix = "intent-one-of::" if intents else "option-one-of::"
    existing = {row["id"] for row in params.get(key_name, [])}
    rows, aliases, names = [], {}, set()
    fallback = False
    for idx, item in enumerate(value):
        fallback = isinstance(item, dict) and item.get("default") is True
        keys = ("default",) if fallback else ("name", "description") if intents else ("text",)
        fields(item, ("key", *keys))
        key = item["key"]
        _check(
            isinstance(key, str)
            and (SYMBOL.fullmatch(key) or key in existing)
            and key not in aliases,
            "请为每个分支提供唯一代号",
        )
        _check(not fallback or idx == len(value) - 1, "兜底必须是最后一个分支")
        _check(idx < 26 or fallback, "最多支持 26 个选项")
        identifier = key if key in existing else prefix + compiler.uid()
        aliases[key] = identifier
        if intents:
            name = "default" if fallback else short(item["name"], 160)
            _check(name not in names and (fallback or name != "default"), "意图名称重复")
            names.add(name)
            rows.append(
                {
                    "name": name,
                    "description": "默认意图" if fallback else short(item["description"], 1000),
                    "id": identifier,
                    "intentType": 1 if fallback else 2,
                }
            )
        else:
            rows.append(
                {
                    "id": identifier,
                    "name": "default" if fallback else chr(ord("A") + idx),
                    "type": 1 if fallback else 2,
                    "content_type": "string",
                    "content": "" if fallback else short(item["text"], 1000),
                }
            )
    if intents:
        _check(len(rows) >= 2 and fallback, "决策至少需要一个明确意图和一个兜底分支")
    else:
        _check(not rows or rows[0]["type"] == 2, "问答选项至少需要一个回答")
        params["answerType"] = "option" if rows else "direct"
        if rows:
            params["needReply"] = not fallback
            params["directAnswer"]["handleResponse"] = False
        outputs = node["data"]["outputs"]
        system = ["query", "id", "content"] if rows else ["query", "content"]
        node["data"]["outputs"] = [
            next((p for p in outputs if p["name"] == name), None)
            or {"id": compiler.uid(), "name": name, "required": True, "schema": {"type": "string"}}
            for name in system
        ]
    params[key_name] = rows
    compiler.branches[node["id"]] = aliases


def _extract(compiler, node, value):
    from .authoring_compiler import fields, short, word

    _check(isinstance(value, list) and 1 <= len(value) <= 64, "请填写要提取的字段")
    existing = {p["name"]: p for p in node["data"]["outputs"]}
    ports, names = [], set()
    for item in value:
        fields(item, ("name", "type", "description", "required"))
        name, typ = word(item["name"]), item["type"]
        _check(
            isinstance(typ, str) and re.fullmatch(r"(array-)?(string|integer|number|boolean)", typ),
            "当前变量提取字段类型无效",
        )
        _check(type(item["required"]) is bool and name not in names, "提取字段定义重复或无效")
        names.add(name)
        previous = existing.get(name, {})
        ports.append(
            {
                "id": previous.get("id") or compiler.uid(),
                "name": name,
                "required": item["required"],
                "schema": {"type": typ, "description": short(item["description"], 1000)},
            }
        )
    node["data"]["outputs"] = ports


def _refs(value):
    _check(isinstance(value, list) and 1 <= len(value) <= 64, "请提供需要使用的变量")
    for ref in value:
        _check(
            isinstance(ref, list) and len(ref) == 2 and all(isinstance(s, str) for s in ref),
            "变量需指明来源节点及名称",
        )
    return value


def _candidates(compiler, node, value):
    data = node["data"]
    previous = {p["name"]: p for p in data["inputs"]}
    data["inputs"] = []
    for i, ref in enumerate(_refs(value), 1):
        name = f"candidate{i}"
        if name in previous:
            data["inputs"].append(previous[name])
        compiler.bind(node, {"input": name, "from": ref})
    types = {p["schema"]["type"] for p in data["inputs"]}
    _check(len(types) == 1, "用于聚合的候选变量类型必须相同")
    schema = data["outputs"][0]["schema"]
    schema["type"] = types.pop()
    schema.pop("default", None)


def _fallback_matches(value, typ):
    if typ.startswith("array-"):
        return isinstance(value, list) and all(_fallback_matches(v, typ[6:]) for v in value)
    allowed = {
        "string": (str,),
        "integer": (int,),
        "boolean": (bool,),
        "number": (float, int),
        "object": (dict,),
    }
    return type(value) in allowed.get(typ, ())


def _read_stored(compiler, node, value):
    data = node["data"]
    existing = {p["name"]: p for p in data["outputs"]}
    ports, names = [], set()
    for setter_key, name in _refs(value):
        setter = compiler.node(setter_key)
        _check(
            _kind(setter) == "node-variable"
            and setter["data"]["nodeParam"].get("method") == "set"
            and setter["id"] != node["id"],
            "请选择用于写入变量的存储节点",
        )
        port = next((p for p in setter["data"]["inputs"] if p["name"] == name), None)
        _check(port and name not in names, "请先给写入节点配置该变量，且每个变量仅选择一次")
        names.add(name)
        ports.append(
            {
                "id": existing.get(name, {}).get("id") or compiler.uid(),
                "name": name,
                "refId": port["id"],
                "schema": {"type": port["schema"]["type"]},
            }
        )
    data["inputs"], data["outputs"], data["nodeParam"]["method"] = [], ports, "get"


def set_local_field(compiler, node, field, value):
    from .authoring_compiler import short

    k, data = _kind(node), node["data"]
    params = data["nodeParam"]
    if k == "decision-making" and field == "intents":
        _branches(compiler, node, value, intents=True)
    elif k == "decision-making" and field == "instruction":
        params["promptPrefix"] = short(value, 16000)
    elif k == "extractor-parameter" and field == "extractedFields":
        _extract(compiler, node, value)
    elif k == "question-answer" and field == "question":
        params["question"] = short(value, 16000)
    elif k == "question-answer" and field == "options":
        _branches(compiler, node, value, intents=False)
    elif k == "variable-aggregation" and field == "candidates":
        _candidates(compiler, node, value)
    elif k == "variable-aggregation" and field == "fallback":
        typ = data["outputs"][0]["schema"]["type"]
        _check(value is None or _fallback_matches(value, typ), "兜底值必须与聚合输出类型一致")
        params["fallbackEnabled"] = value is not None
        params["fallbackValue"] = (
            json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else value
        )
    elif k == "node-variable" and field == "storedVariables":
        _read_stored(compiler, node, value)
    elif k == "node-variable" and field == "method" and value == "set":
        params["method"], data["outputs"] = "set", []
    else:
        return False
    return True


def project_local_fields(node):
    data = node["data"]
    keys = {
        "decision-making": ("promptPrefix",),
        "question-answer": ("question", "answerType"),
        "variable-aggregation": ("fallbackEnabled",),
        "node-variable": ("method",),
    }.get(_kind(node), ())
    params = data.get("nodeParam", {})
    result = {key: params[key] for key in keys if isinstance(params.get(key), (str, bool))}
    for key, allowed in {
        "intentChains": ("name", "description", "intentType", "id"),
        "optionAnswer": ("name", "content", "type", "id"),
    }.items():
        if _kind(node) in {"decision-making", "question-answer"} and isinstance(
            params.get(key), list
        ):
            result[key] = [
                {k: row[k] for k in allowed if isinstance(row.get(k), (str, int))}
                for row in params[key]
                if isinstance(row, dict)
            ]
    if _kind(node) == "extractor-parameter":
        result["extractedFields"] = [
            {
                "name": p["name"],
                "type": p["schema"]["type"],
                "required": p.get("required", False),
                "description": p["schema"].get("description", ""),
            }
            for p in data.get("outputs", [])
        ]
    return result


def validate_local_node(node, handles):
    k, data = _kind(node), node["data"]
    params = data["nodeParam"]
    inputs, outputs = data.get("inputs", []), data.get("outputs", [])
    label = data.get("label", k)
    ids = local_branch_ids(node)
    if ids is not None:
        _check(ids and ids == handles, f"请连接「{label}」的每个分支")
    if k == "decision-making":
        intents = params.get("intentChains", [])
        _check(
            inputs
            and len(intents) >= 2
            and any(c.get("intentType") == 1 for c in intents)
            and all(c.get("name") and c.get("description") for c in intents),
            f"请为「{label}」绑定输入并填写意图及兜底",
        )
    elif k == "extractor-parameter":
        _check(
            len(inputs) == 1 and outputs and all(p["schema"].get("description") for p in outputs),
            f"请为「{label}」绑定一个输入，并说明要提取哪些字段",
        )
    elif k == "question-answer":
        question = params.get("question", "")
        _check(isinstance(question, str) and question.strip(), f"请填写「{label}」要询问的问题")
        values = [question]
        if params.get("answerType") == "option":
            values.extend(row["content"] for row in params["optionAnswer"])
        names = {p["name"] for p in inputs}
        for template in values:
            _check(
                not set(re.findall(r"\{\{\s*([\w]+)\s*\}\}", template)) - names,
                f"「{label}」的问题或选项用到了尚未绑定的变量",
            )
    elif k == "variable-aggregation":
        _check(
            len(outputs) == 1
            and inputs
            and all(
                p["schema"].get("type") == outputs[0]["schema"]["type"]
                and p["schema"].get("value", {}).get("type") == "ref"
                for p in inputs
            ),
            f"请给「{label}」选择同一类型的候选变量",
        )
        if params.get("fallbackEnabled"):
            typ, value = outputs[0]["schema"]["type"], params.get("fallbackValue")
            if (typ.startswith("array-") or typ == "object") and isinstance(value, str):
                try:
                    value = json.loads(value)
                except ValueError as exc:
                    raise ValidationError(f"「{label}」的兜底值无效") from exc
            _check(_fallback_matches(value, typ), f"「{label}」的兜底值类型不匹配")
    elif k == "node-variable":
        writing = params.get("method") == "set"
        _check(
            (inputs and not outputs) if writing else (outputs and not inputs),
            f"请给「{label}」选择要存取的变量",
        )


def stored_references(graph):
    """Getters select a setter input, unlike standard canvas references to outputs."""
    declarations = {}
    getters = {}
    for node in graph["nodes"]:
        if _kind(node) != "node-variable":
            continue
        data = node["data"]
        if data.get("nodeParam", {}).get("method") == "set":
            for port in data.get("inputs", []):
                declarations[port.get("id")] = (
                    port.get("name"),
                    port.get("schema", {}).get("type"),
                )
        else:
            getters[node["id"]] = data
    return declarations, getters


def validate_stored_references(graph, original, changed):
    declarations, getters = stored_references(graph)
    if not getters:
        return
    previous, _ = stored_references(original)
    for node_id, data in getters.items():
        for port in data.get("outputs", []):
            ref = port.get("refId")
            if node_id not in changed and declarations.get(ref) == previous.get(ref):
                continue
            _check(
                ref
                and declarations.get(ref) == (port.get("name"), port.get("schema", {}).get("type")),
                f"请在「{data.get('label', '变量存储器')}」中重新选择要读取的已声明变量",
            )
