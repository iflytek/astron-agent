"""Server-owned tool checkpoints. Never infer a safe retry from a lost stream."""

import hashlib
import json
import re

from django.core.exceptions import ValidationError
from django.db import transaction
from django.views.decorators.csrf import csrf_exempt

from astron_console.http import api_endpoint
from astron_console.resources.sandbox import service_auth
from astron_console.workflows.execution_context import checked_root

from .conversation_models import AgentRun

MAX_CALLS = 128
MAX_RESULT = 32000
MAX_ARGUMENTS = 8000
MAX_CONTEXT = 128000
UNKNOWN = "Tool outcome unknown. Verify external effects before any new attempt."


def digest(value):
    data = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def begin(calls, data):
    call_id, name, args = data.get("id"), data.get("name"), data.get("args")
    if (
        not isinstance(call_id, str)
        or not 0 < len(call_id) <= 256
        or not isinstance(name, str)
        or not 0 < len(name) <= 256
        or not isinstance(args, dict)
        or len(calls) >= MAX_CALLS
    ):
        raise ValidationError("工具调用参数无效或超过恢复上限")
    key = digest([name, args])
    if any(
        item["id"] == call_id or (item["key"] == key and item["status"] != "completed")
        for item in calls
    ):
        raise ValidationError("重复调用或上次执行结果不明，请先核对")
    if len(json.dumps(args, ensure_ascii=False)) > MAX_ARGUMENTS:
        args = {"_omitted": "Arguments too large to retain"}
    calls.append({"id": call_id, "name": name, "args": args, "key": key, "status": "unknown"})


def finish(calls, data):
    call = next((item for item in calls if item["id"] == data.get("id")), None)
    content, status = data.get("content"), data.get("status")
    if (
        not call
        or call["status"] != "unknown"
        or status not in ("completed", "error")
        or not isinstance(content, str)
        or len(content) > MAX_RESULT + 100
    ):
        raise ValidationError("工具结果不匹配")
    call.update(status=status, content=content)


@csrf_exempt
@api_endpoint(["POST"], authenticated=False)
@transaction.atomic
def boundary(request, run_id):
    service_auth(request, "WORKFLOW_INTERNAL_API_KEY", "X-Workflow-Internal-Key")
    root = checked_root(run_id, lock=True)
    if root.agent_run_id != run_id:
        raise ValidationError("执行上下文无效")
    row = AgentRun.objects.select_for_update().get(pk=run_id)
    if row.status != "running" or row.cancel_requested or row.steering.get("recovery"):
        raise ValidationError("运行已停止或处于恢复阶段")
    data = request.payload
    calls = row.steering.get("toolCalls")
    if data.get("phase") == "ready" and calls is None:
        row.steering["toolCalls"] = []
    elif calls is None:
        raise ValidationError("未初始化工具检查点")
    elif data.get("phase") == "begin":
        begin(calls, data)
    elif data.get("phase") == "finish":
        finish(calls, data)
    else:
        raise ValidationError("工具检查点无效")
    row.save(update_fields=["steering"])
    return {"saved": True}


def legacy_calls(events):
    """Older streams only recorded public tool responses, without stable IDs."""
    calls = []
    for event in events:
        if event.get("type") != "tool":
            continue
        tool = event.get("data")
        fn = tool.get("function") if isinstance(tool, dict) else None
        if not isinstance(fn, dict) or not isinstance(fn.get("name"), str):
            continue
        try:
            args = json.loads(fn.get("arguments", "{}"))
        except (TypeError, ValueError):
            args = {}
        content = fn.get("response")
        if not isinstance(content, str) or not content:
            continue
        calls.append(
            {
                "id": f"saved_{len(calls)}",
                "name": fn["name"],
                "args": args if isinstance(args, dict) else {},
                "content": content,
                "status": "completed",
            }
        )
    return calls


def recovery_mode(row):
    if (
        row.status == "completed"
        and row.steering.get("recovery") == "answer_only"
        and row.steering.get("toolCalls") == []
    ):
        return None
    if row.steering.get("recovery"):
        return row.steering["recovery"]
    calls = row.steering.get("toolCalls")
    if calls:
        return "uncertain" if any(c["status"] != "completed" for c in calls) else "answer_only"
    if calls is None and row.status in ("failed", "interrupted", "cancelled"):
        return "uncertain"
    if row.answer and row.status in ("failed", "interrupted", "cancelled"):
        return "answer_only"
    if any(e.get("type") == "tool" for e in row.events):
        return "answer_only"
    return None


def recovery_calls(row):
    calls = row.steering.get("toolCalls") or legacy_calls(row.events)
    # Keep call/result pairs intact. Make any loss of detail visible to the model.
    result = []
    budget = MAX_CONTEXT
    for item in calls[:MAX_CALLS]:
        content = item.get("content", UNKNOWN)
        args = item["args"]
        size = len(json.dumps(args, ensure_ascii=False))
        if size > min(MAX_ARGUMENTS, budget):
            args = {"_omitted": "Arguments omitted for length"}
        else:
            budget -= size
        limit = min(MAX_RESULT, budget)
        if item["status"] == "unknown":
            content = UNKNOWN
        elif len(content) > limit:
            content = content[:limit] + " [result truncated]"
        budget = max(0, budget - len(content))
        name = item["name"]
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", name):
            name = "astron_tool_" + hashlib.sha256(name.encode()).hexdigest()[:24]
        result.append(
            {
                "id": item["id"],
                "name": name,
                "status": item["status"],
                "args": args,
                "content": content,
            }
        )
    return result


def saved_knowledge(row):
    if "savedKnowledge" in row.steering:
        return row.steering["savedKnowledge"]
    references = [
        item["data"].get("references", [])
        for item in row.events
        if item.get("type") == "knowledge" and isinstance(item.get("data"), dict)
    ]
    if not references:
        return ""
    rendered = json.dumps(references, ensure_ascii=False)
    return rendered if len(rendered) <= MAX_RESULT else rendered[:MAX_RESULT] + " [truncated]"
