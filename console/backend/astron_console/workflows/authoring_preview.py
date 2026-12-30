"""Native writing proposals and user-facing outlines for incomplete plans."""

import re

from django.core.exceptions import ValidationError

from .authoring_graph import kind
from .authoring_resource_nodes import RESOURCE_KEY

# A single, self-contained writing step on a fresh canvas uses known node ports.
# The planner handles arbitrary language, compound workflows, edits and explicit bindings.
TEXT_INPUT = r"(?:主题|要求|写作要求|关键词|受众|风格|素材|原文|正文|文本|会议记录|会议内容)"
COPY_FORMAT = r"(?:(?:小红书|公众号|微博|短视频|社交媒体|宣传|营销|产品|活动)(?:风格)?的?)?文案"
TEXT_TASK = re.compile(
    rf"(?:请|帮我)?用户(?:输入|提供)(?P<inputs>{TEXT_INPUT}(?:(?:和|及|、){TEXT_INPUT})*)[，,。]\s*"
    r"(?P<action>生成|撰写|写出|写|起草|整理|总结|改写|润色|翻译|提炼)"
    r"(?:一个|一篇|一份|一段)?"
    rf"(?P<subject>(?:{COPY_FORMAT}|会议纪要|会议摘要|会议总结|摘要|译文|草稿|标题|文章))"
    r"(?:并?(?:输出|返回)(?:结果)?)?[。！! ]*"
)
CHOICE_KEY = rf"(?:{RESOURCE_KEY}|[\w-]+::[\w-]+)"
SELECTION = re.compile(rf"\[{CHOICE_KEY}\]\s*$")
INTERNAL_KEY = re.compile(rf"\s*(?:\[{CHOICE_KEY}\]|\({CHOICE_KEY}\)|\b{CHOICE_KEY}\b)")
NODE_NAMES = {
    "spark-llm": ("大模型", "language model"),
    "knowledge-base": ("知识库", "knowledge base"),
    "text-joiner": ("文本处理", "text processing"),
    "if-else": ("条件分支", "condition"),
    "node-start": ("开始", "start"),
    "node-end": ("结束", "end"),
    "plugin": ("工具", "tool"),
    "message": ("消息", "message"),
}
NODE_MENTION = re.compile(
    r"(?:(?<=[\u4e00-\u9fff])[ \t]+)?(?<![A-Za-z0-9_./-])"
    r"(spark-llm|knowledge-base|text-joiner|if-else|node-start|node-end|"
    r"(?:plugin|message)(?=\s*节点))(?![A-Za-z0-9_./:-])(?:[ \t]*节点)?"
    r"(?:[ \t]+(?=[\u4e00-\u9fff]))?"
)


def business_text(plan, instruction, context, projection, catalog):
    """Normalize planner-authored prose only. Keep user text and authorized names verbatim."""
    requests = "\n".join([instruction, *(item.get("instruction", "") for item in context)])
    names = {n["label"] for n in projection["nodes"]} | {r["name"] for r in catalog.values()}
    names = {name for name in names if NODE_MENTION.search(name)}
    if names:
        name_pattern = "|".join(re.escape(name) for name in sorted(names, key=len, reverse=True))
        protected = re.compile(f"({name_pattern})")
    else:
        protected = None
    preserve = {m[1] for m in NODE_MENTION.finditer(requests)}

    def clean(value):
        locale = 0 if re.search(r"[\u4e00-\u9fff]", value) else 1
        parts = protected.split(value) if protected else [value]
        return "".join(
            part
            if part in names
            else NODE_MENTION.sub(
                lambda m: m[0] if m[1] in preserve else NODE_NAMES[m[1]][locale], part
            )
            for part in parts
        )

    for field in ("question", "step"):
        if isinstance(plan.get(field), str):
            plan[field] = clean(plan[field])
    steps = plan.get("outline")
    if isinstance(steps, list) and all(isinstance(step, str) for step in steps):
        plan["outline"] = [clean(step) for step in steps]


def writing_plan(instruction, context, graph, selected):
    if (
        selected
        or graph["edges"]
        or any(turn["instruction"] != instruction for turn in context if "instruction" in turn)
    ):
        return None
    if sorted(kind(node) for node in graph["nodes"]) != ["node-end", "node-start"]:
        return None
    start = next(node for node in graph["nodes"] if kind(node) == "node-start")
    end = next(node for node in graph["nodes"] if kind(node) == "node-end")
    for node, side, name in (
        (start, "outputs", "AGENT_USER_INPUT"),
        (end, "inputs", "output"),
    ):
        ports = node["data"].get(side)
        if not (
            isinstance(ports, list)
            and len(ports) == 1
            and isinstance(ports[0], dict)
            and ports[0].get("id")
            and ports[0].get("name") == name
            and isinstance(ports[0].get("schema"), dict)
            and ports[0]["schema"].get("type") == "string"
        ):
            return None
    match = TEXT_TASK.fullmatch(instruction.strip())
    if not match:
        return None
    label = match["action"] + match["subject"]
    prompt = (
        f"根据用户提供的{match['inputs']}，{label}。遵循用户给出的风格和格式要求，直接返回成稿。"
    )
    return {
        "schemaVersion": 1,
        "kind": "plan",
        "operations": [
            {
                "op": "addNode",
                "key": "draft",
                "kind": "spark-llm",
                "label": label,
            },
            {"op": "setField", "node": "draft", "field": "instruction", "value": prompt},
            {
                "op": "setField",
                "node": "draft",
                "field": "template",
                "value": match["inputs"] + "\n{{input}}",
            },
            {
                "op": "bindInput",
                "node": "draft",
                "input": "sourceText",
                "from": ["start", "userInput"],
            },
            {"op": "bindInput", "node": "end", "input": "output", "from": ["draft", "answer"]},
            {"op": "connect", "source": "start", "target": "draft"},
            {"op": "connect", "source": "draft", "target": "end"},
        ],
    }


def outline_for(plan, context, instruction):
    outline = plan.get("outline")
    if outline is not None:
        if not (
            isinstance(outline, list)
            and 1 <= len(outline) <= 10
            and all(isinstance(s, str) and 0 < len(s.strip()) <= 250 for s in outline)
        ):
            raise ValidationError("请用一到十个简短的业务步骤描述方案")
        steps = [INTERNAL_KEY.sub("", step).strip() for step in outline]
        if all(steps):
            return steps
        raise ValidationError("请用业务步骤描述方案")
    # A saved outline incorporates everything before it. Carry subsequent edits forward.
    steps = []
    for turn in [*context, {"instruction": instruction}]:
        if turn.get("outline"):
            steps = [INTERNAL_KEY.sub("", s).strip() for s in turn["outline"]]
        elif turn.get("instruction"):
            for line in turn["instruction"].splitlines():
                # The editor appends its choice label and opaque key on a separate line.
                if SELECTION.search(line) or (steps and line.strip() == "按这些步骤重新生成"):
                    continue
                for part in re.split(
                    r"[，,；;。]+|(?:然后|并且|并)(?=发布|发送|推送|保存|写入)",
                    INTERNAL_KEY.sub("", line),
                ):
                    step = part.strip()
                    if step and step not in steps:
                        steps.append(step)
    return [s for s in steps if s] or ["确认所选步骤的输入与输出"]


def missing_tool_input_question(step, field, description=None):
    if isinstance(description, str) and description.strip():
        label = description.strip()[:250]
        return f"「{step}」需要确认“{label}”。希望每次运行时填写，还是从前一步取得？"
    normalized = re.sub(r"[^a-z0-9]", "", str(field).casefold())
    if normalized in {
        "to",
        "recipient",
        "recipients",
        "recipientemail",
        "receiver",
        "sendto",
        "email",
        "emailaddress",
        "recipientaddress",
    }:
        return f"「{step}」还需要确定接收方。请说明要发给谁，或让用户在每次运行时填写收件人。"
    label = {
        "subject": "标题",
        "body": "正文",
        "content": "内容",
        "query": "查询内容",
        "keyword": "关键词",
        "orderid": "订单号",
        "ticketid": "工单号",
        "channel": "发送渠道",
    }.get(normalized)
    return f"「{step}」需要确认“{label or field}”。希望用户每次运行时填写，还是从前一步取得？"
