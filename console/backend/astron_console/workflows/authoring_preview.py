"""User-facing proposals for incomplete planner replies."""

import re

from django.core.exceptions import ValidationError

from .authoring_graph import kind

# A conservative recovery for a single, self-contained writing step on a fresh canvas.
# The planner handles arbitrary language, compound workflows, edits and explicit bindings.
TEXT_INPUT = r"(?:主题|要求|写作要求|关键词|受众|风格|素材|原文|正文|文本|会议记录|会议内容)"
TEXT_TASK = re.compile(
    rf"(?:请|帮我)?用户(?:输入|提供){TEXT_INPUT}(?:(?:和|及|、){TEXT_INPUT})*[，,。]\s*"
    r"(?P<action>生成|撰写|写出|写|起草|整理|总结|改写|润色|翻译|提炼)"
    r"(?:一个|一篇|一份|一段)?"
    r"(?P<subject>(?:[\w ·-]{0,12}文案|会议纪要|会议摘要|会议总结|摘要|译文|草稿|标题|文章))"
    r"(?:并?(?:输出|返回)(?:结果)?)?[。！! ]*"
)
EXTERNAL_SUBJECT = re.compile(
    r"并|然后|再|如果|分别|多个|分支|循环|上传|下载|发布|推送|发送|查询|检索|搜索|抓取|读取|"
    r"爬取|联网|获取|调用|同步|保存|写入|创建工单|数据库|知识库|插件|工具|模型|使用|基于|"
    r"借助|通过|依赖|根据|最新|实时|当前|今日|订单|物流|网页|链接"
)
CHOICE_KEY = r"(?:model-\d+|repo-\d+|tool-\d+|[\w-]+::[\w-]+)"
SELECTION = re.compile(rf"\[{CHOICE_KEY}\]\s*$")
INTERNAL_KEY = re.compile(rf"\s*(?:\[{CHOICE_KEY}\]|\({CHOICE_KEY}\)|\b{CHOICE_KEY}\b)")


def recover_writing_plan(instruction, context, graph, selected):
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
            and ports[0].get("name") == name
            and isinstance(ports[0].get("schema"), dict)
            and ports[0]["schema"].get("type") == "string"
        ):
            return None
    match = TEXT_TASK.fullmatch(instruction.strip())
    if not match or EXTERNAL_SUBJECT.search(match["subject"]):
        return None
    return {
        "schemaVersion": 1,
        "kind": "plan",
        "operations": [
            {
                "op": "addNode",
                "key": "draft",
                "kind": "spark-llm",
                "label": match["action"] + match["subject"],
            },
            {"op": "setField", "node": "draft", "field": "instruction", "value": instruction},
            {"op": "setField", "node": "draft", "field": "template", "value": "{{input}}"},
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
                if SELECTION.search(line):
                    continue
                for part in re.split(r"[，,；;。]+", INTERNAL_KEY.sub("", line)):
                    step = part.strip()
                    if step and step not in steps:
                        steps.append(step)
    return [s for s in steps if s] or ["确认所选步骤的输入与输出"]
