"""Compile an editable Python node without running user or planner code in Console."""

import ast
import io
import keyword
import tokenize

from django.core.exceptions import ValidationError

CODE_INSTRUCTIONS = """
For dates/months, calculations or local data transformations use ifly-code, the built-in Python
node. No plugin is required. Use the runtime date in the requested business timezone, never a
month guessed by the language model. First addNode, then setCode {node,code,outputs:[{name,type}]}.
Source must define def main(...): returning a dictionary keyed by output names. Each plain
parameter needs a matching bindInput; main() needs no input. Model nodes downstream can bind
their input from the named code output. Do not wrap code in Markdown. Example setCode:
{"op":"setCode","node":"clock","code":"def main():\\n    from datetime import datetime as dt\\n\
    return {'month': dt.now().month}","outputs":[{"name":"month","type":"integer"}]}
For an existing Python node use editCode {node,before,after,outputs:[{name,type}]} instead.
Use a unique, verbatim substring from fields.code for before, and its replacement for after.
Keep the rest of the source and unaffected outputs. Ask the user to select the Python node
if fields.code is absent. Bullets hide literals and comments. To change a masked literal, use
its entire mask in before and supply the new literal in after.
For seasonal fruit, connect start -> clock -> recommendation -> end. The recommendation consumes
clock.month. Use the user's stated region/timezone when provided. If the user requests a calendar
month and recommendations in Chinese without a timezone, default to UTC+8 in that example.
""".strip()


def signature(source):
    if not isinstance(source, str) or not source.strip() or len(source) > 16000:
        raise ValidationError("请为代码节点提供完整的 Python 函数")
    try:
        tree = ast.parse(source, mode="exec")
    except (SyntaxError, ValueError, RecursionError, OverflowError) as exc:
        raise ValidationError("Python 代码的语法无效，请修正后重新生成") from exc
    mains = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "main"]
    if len(mains) != 1:
        raise ValidationError("代码节点需要一个 main 函数")
    main = mains[0]
    args = main.args
    if (
        main.decorator_list
        or args.posonlyargs
        or args.kwonlyargs
        or args.vararg
        or args.kwarg
        or args.defaults
    ):
        raise ValidationError("请为 main 使用与节点输入同名的普通参数")
    if not any(isinstance(n, ast.Return) and n.value is not None for n in ast.walk(main)):
        raise ValidationError("请从 main 返回包含输出字段的字典")
    return {arg.arg for arg in args.args}


def project_code(node):
    """Expose the selected function's structure without embedded strings or comments."""
    data = node["data"]
    source = data.get("nodeParam", {}).get("code")
    if not isinstance(source, str) or not source or len(source) > 16000:
        return None
    # Preserve spacing exactly so the compiler can apply edits to the original text.
    offsets = [0]
    for line in source.split("\n"):
        offsets.append(offsets[-1] + len(line) + 1)
    contract = {p.get("name") for p in data.get("inputs", []) + data.get("outputs", [])}
    pieces, last = [], 0
    try:
        for token in tokenize.generate_tokens(io.StringIO(source).readline):
            if token.type == tokenize.STRING:
                try:
                    if ast.literal_eval(token.string) in contract:
                        continue
                except (SyntaxError, ValueError):
                    pass
            elif token.type not in (tokenize.NUMBER, tokenize.COMMENT):
                # Python 3.12+ tokenizes f-strings separately.
                if tokenize.tok_name[token.type] == "ERRORTOKEN":
                    return None
                if not tokenize.tok_name[token.type].endswith("STRING_MIDDLE"):
                    continue
            start_line, start_col = token.start
            end_line, end_col = token.end
            start = offsets[start_line - 1] + start_col
            end = offsets[end_line - 1] + end_col
            mask = "".join("\n" if char == "\n" else "•" for char in source[start:end])
            pieces.extend((source[last:start], mask))
            last = end
    except (IndentationError, tokenize.TokenError, RecursionError):
        return None
    return "".join((*pieces, source[last:]))


def set_code(compiler, node, operation):
    # Keep validation and generated IDs in the compiler's existing plan protocol.
    from .authoring_compiler import TYPES, fields, require, word

    data = node["data"]
    if operation["op"] == "editCode":
        fields(operation, ("op", "node", "before", "after", "outputs"))
        before, after = operation["before"], operation["after"]
        visible = project_code(node)
        original = data["nodeParam"].get("code")
        require(
            node["id"] in compiler.code_targets
            and visible is not None
            and isinstance(before, str)
            and before.strip()
            and visible.count(before) == 1
            and isinstance(after, str)
            and "•" not in after,
            "请选中要修改的代码节点，并定位到唯一的可见代码片段",
        )
        start = visible.index(before)
        end = start + len(before)
        require(
            not (start and visible[start - 1 : start + 1] == "••")
            and visible[end - 1 : end + 1] != "••",
            "请完整指定要更改的字面值",
        )
        source = original[:start] + after + original[end:]
    else:
        fields(operation, ("op", "node", "code", "outputs"))
        require(node["id"] in compiler.created, "请用 editCode 局部修改已有 Python 函数")
        source = operation["code"]
    outputs = operation["outputs"]
    signature(source)
    require(node["id"].startswith("ifly-code::"), "请在代码节点设置 Python 函数")
    require(isinstance(outputs, list) and 1 <= len(outputs) <= 64, "请声明代码返回的输出字段")
    old = {p["name"]: p for p in data.get("outputs", [])}
    ports = {}
    for field in outputs:
        fields(field, ("name", "type"))
        name, typ = word(field["name"]), field["type"]
        require(
            name not in ports
            and not keyword.iskeyword(name)
            and isinstance(typ, str)
            and typ in TYPES,
            "代码输出名或类型无效",
        )
        prior = old.get(name, {})
        ports[name] = (
            prior
            if prior.get("schema", {}).get("type") == typ and prior.get("id")
            else {"id": compiler.uid(), "name": name, "schema": {"type": typ}}
        )
    data["outputs"] = list(ports.values())
    data["nodeParam"].update(code=source, codeLanguage="python")
    data["nodeParam"].pop("codeErrMsg", None)


def validate_code_ports(node):
    data = node["data"]
    if signature(data["nodeParam"].get("code")) != {p["name"] for p in data.get("inputs", [])}:
        raise ValidationError(f"请将「{data['label']}」的输入与 main 的参数一一对应")
    if not data.get("outputs"):
        raise ValidationError(f"请声明「{data['label']}」返回的输出字段")
