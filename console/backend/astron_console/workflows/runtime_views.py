"""Authenticated run, resume, history and trace endpoints for the workflow canvas."""

import io
import json
import logging

from django.core.exceptions import ValidationError
from django.http import FileResponse, Http404, StreamingHttpResponse
from django.utils import timezone

from astron_console.http import api_endpoint
from astron_console.publishing.public_files import hide_workflow_file_references
from astron_console.resources.common import page, scope_for, upstream_errors
from astron_console.resources.local_sandbox import delete_resource_file, resource_files

from .authorization import EXECUTE, READ, current_workflow_version, get_workflow
from .execution_context import cancel_root, select_graph
from .input_files import (
    display_event,
    display_node_debug,
    file_metadata,
    input_file_data,
    run_input_files,
    run_input_references,
)
from .lifecycle import (
    claim_run,
    prepare_run,
    reconcile,
    run_data,
    stream_run,
)
from .management_views import WRITE
from .models import WorkflowDialog, WorkflowRun

logger = logging.getLogger(__name__)


@api_endpoint(["GET"])
@upstream_errors
def sandbox_files(request, workflow_id, download=False):
    scope = scope_for(request, READ)
    workflow = get_workflow(scope, workflow_id)
    return resource_files(
        request, workflow, "workflow", scope, download=download, write_permission=WRITE
    )


@api_endpoint(["DELETE"])
@upstream_errors
def delete_sandbox_file(request, workflow_id):
    scope = scope_for(request, WRITE)
    workflow = get_workflow(scope, workflow_id, WRITE)
    return delete_resource_file(request, workflow, "workflow", scope)


def streaming(run, **kwargs):
    claim_run(run, resume="resume_content" in kwargs)
    response = StreamingHttpResponse(stream_run(run, **kwargs), content_type="text/event-stream")
    response["Cache-Control"] = "no-cache"
    response["X-Accel-Buffering"] = "no"
    return response


def owned_run(request, run_id, permission=READ):
    scope = scope_for(request, permission)
    run = WorkflowRun.objects.filter(pk=run_id, uid=scope.uid, space_id=scope.space_id).first()
    if run is None:
        raise Http404
    from astron_console.publishing.models import PublicRunGrant

    if PublicRunGrant.objects.filter(root_id=run.context_id).exists():
        raise Http404
    get_workflow(scope, run.workflow_id, permission)
    return reconcile(run)


def canvas_upload_policy(request, values):
    from .upload_policy import input_policy

    scope = scope_for(request, EXECUTE)
    workflow = get_workflow(scope, values.get("flowId"), EXECUTE)
    graph, _ = select_graph(workflow, values.get("version") or None)
    policy = input_policy(graph, scope, values.get("field"), node_id=values.get("nodeId") or "")
    return scope, workflow, policy


@api_endpoint(["GET"])
def upload_formats(request):
    return canvas_upload_policy(request, request.GET)[2]


@api_endpoint(["POST"])
@upstream_errors
def upload_input(request):
    from astron_console.publishing.public_files import store_workflow_input

    from .upload_policy import require_extension

    scope, workflow, policy = canvas_upload_policy(request, request.payload)
    upload = request.FILES.get("files")
    category = require_extension(policy, upload.name if upload else "")
    binding = ["canvas", workflow.pk, scope.uid, scope.space_id]
    return [store_workflow_input(upload, category, binding)]


@api_endpoint(["GET"])
@upstream_errors
def input_content(request, run_id, file_id):
    from astron_console.knowledge import storage
    from astron_console.knowledge.clients import ResourceServiceError
    from astron_console.publishing.public_files import (
        WORKFLOW_FILE_MAX_BYTES,
        workflow_input_bucket,
    )

    run = owned_run(request, run_id)
    for _, _, ref, identifier in run_input_references(run):
        if identifier == file_id:
            data = input_file_data(run, ref)
            metadata = file_metadata(data)
            try:
                body = storage.read(
                    data["key"], workflow_input_bucket(), limit=WORKFLOW_FILE_MAX_BYTES
                )
            except ResourceServiceError:
                raise Http404("工作流输入文件不可用") from None
            result = FileResponse(
                io.BytesIO(body),
                as_attachment=True,
                filename=metadata["name"],
                content_type=metadata["contentType"],
            )
            result["Cache-Control"] = "private, no-store"
            result["X-Content-Type-Options"] = "nosniff"
            return result
    raise Http404


@api_endpoint(["POST"])
def chat(request):
    scope = scope_for(request, EXECUTE)
    payload = request.payload
    workflow = get_workflow(scope, payload.get("flow_id", payload.get("flowId")), EXECUTE)
    if payload.get("regen"):
        raise ValidationError("重试请使用原运行标识，不能重新选择当前版本")
    requested_version = payload.get("version")
    debug = payload.get("debug", False)
    if not isinstance(debug, bool):
        raise ValidationError("debug 必须为布尔值")
    if debug:
        graph, version_id = select_graph(workflow, requested_version)
    else:
        version = current_workflow_version(workflow)
        if requested_version and str(requested_version) != version.version_num:
            raise ValidationError("正式运行只能使用当前版本")
        graph, version_id = version.data, version.pk
    inputs = payload.get("inputs", payload.get("parameters", {}))
    if isinstance(inputs, list):
        inputs = {item["name"]: item.get("content", item.get("default", "")) for item in inputs}
    run = prepare_run(
        scope,
        workflow,
        inputs,
        graph=graph,
        version_id=version_id,
        conversation_id=payload.get("chatId", payload.get("chat_id")) or None,
    )
    return streaming(run)


@api_endpoint(["POST"])
def resume(request):
    run_id = request.payload.get("runId")
    if not run_id:
        # Retained canvas event identifier is only a lookup key; scope is checked below.
        row = WorkflowRun.objects.filter(event_id=str(request.payload.get("eventId"))).first()
        if row is None:
            raise Http404
        run_id = row.pk
    run = owned_run(request, run_id, EXECUTE)
    content = request.payload.get("content")
    if not isinstance(content, str) or len(content) > 200000:
        raise ValidationError("恢复内容无效")
    return streaming(run, resume_content=content)


@api_endpoint(["POST"])
def stop(request, run_id):
    run = owned_run(request, run_id, EXECUTE)
    if run.status not in {"completed", "failed", "cancelled", "interrupted"}:
        cancel_root(run.context_id)
        run.refresh_from_db()
    return run_data(run)


@api_endpoint(["POST"])
def retry(request, run_id):
    previous = owned_run(request, run_id, EXECUTE)
    scope = scope_for(request, EXECUTE)
    workflow = get_workflow(scope, previous.workflow_id, EXECUTE)
    run = prepare_run(scope, workflow, previous.inputs, retry_of=previous)
    return streaming(run)


@api_endpoint(["GET"])
def detail(request, run_id):
    run = owned_run(request, run_id)
    files = run_input_files(run)
    return {
        **run_data(run),
        "output": hide_workflow_file_references(run.output),
        "events": [display_event(run, event, files) for event in run.events],
    }


@api_endpoint(["GET"])
def eligibility(request):
    scope = scope_for(request, EXECUTE)
    get_workflow(scope, request.GET.get("flowId"), EXECUTE)
    return True


def dialogue_data(run):
    files = run_input_files(run)
    question = [
        {
            "name": name,
            "type": "string",
            "default": files.get(name, value),
            **(
                {
                    "fileType": "file",
                    "type": "array-string" if isinstance(value, list) else "string",
                }
                if name in files
                else {}
            ),
            "description": "",
            "required": False,
            "validationSchema": None,
            "errorMsg": "",
            "originErrorMsg": "",
        }
        for name, value in run.inputs.items()
    ]
    answer = {
        "messageContent": "",
        "content": hide_workflow_file_references(run.output),
        "reasoningContent": "",
    }
    events = [display_event(run, event, files) for event in run.events]
    output = {}
    for event in events:
        node = (event.get("workflow_step") or {}).get("node") or {}
        if str(node.get("id", "")).startswith("node-end::"):
            output = node.get("outputs", {})
    return {
        "id": run.pk,
        "runId": run.pk,
        "workflowId": run.workflow_id,
        "question": json.dumps(question, ensure_ascii=False),
        "answer": json.dumps(answer, ensure_ascii=False),
        "answerItem": json.dumps(output, ensure_ascii=False),
        "data": json.dumps(events, ensure_ascii=False),
        "sid": run.pk,
        "status": run.status,
        "resolvedAgents": run.resolved_agents,
        "eventId": run.event_id,
        "interrupt": next(
            (e["event_data"] for e in reversed(run.events) if e.get("event_data")), None
        ),
        "createTime": run.create_time,
        "type": 1,
        "chatId": run.chat_id,
    }


@api_endpoint(["GET"])
def history(request):
    scope = scope_for(request, READ)
    workflow = get_workflow(scope, request.GET.get("workflowId"), READ)
    rows = WorkflowRun.objects.filter(
        workflow_id=workflow.pk,
        uid=scope.uid,
        space_id=scope.space_id,
        parent_run_id__isnull=True,
        history_hidden=False,
    )
    from astron_console.publishing.models import PublicRunGrant

    rows = rows.exclude(context_id__in=PublicRunGrant.objects.values("root_id"))
    requested_version = request.GET.get("version")
    if requested_version:
        _, version_id = select_graph(workflow, requested_version)
        rows = rows.filter(version_id=version_id)
    else:
        rows = rows.filter(version_id__isnull=True)
    rows = rows.exclude(kind="node-debug")
    result = [
        dialogue_data(reconcile(row))
        for row in reversed(list(rows.order_by("-create_time", "-id")[:500]))
    ]
    if requested_version:
        return result
    legacy = WorkflowDialog.objects.filter(
        workflow_id=workflow.pk,
        uid=scope.uid,
        deleted=False,
        type=int(request.GET.get("type", 1)),
    ).order_by("create_time")[:500]
    retained = [
        {
            "id": r.pk,
            "question": r.question,
            "answer": r.answer,
            "answerItem": r.answer_item,
            "data": r.data,
            "sid": r.sid,
            "createTime": r.create_time,
            "type": r.type,
            "status": "interrupted",
            "chatId": r.chat_id,
        }
        for r in legacy
    ]
    return retained + result


def trace_item(run, workflow):
    end = (
        run.update_time
        if run.status in {"completed", "failed", "cancelled", "interrupted"}
        else timezone.now()
    )
    usage = {}
    for event in run.events:
        if event.get("usage"):
            usage = event["usage"]
        elif event.get("node_debug"):
            usage = event["node_debug"].get("token_cost", {})
    return {
        "sid": run.pk,
        "runId": run.pk,
        "flowId": workflow.flow_id,
        "flowName": workflow.name,
        "startTime": int(run.create_time.timestamp() * 1000),
        "endTime": int(end.timestamp() * 1000),
        "duration": int((end - run.create_time).total_seconds() * 1000),
        "status": run.status,
        "usage": {
            "promptTokens": usage.get("prompt_tokens", 0),
            "completionTokens": usage.get("completion_tokens", 0),
            "totalTokens": usage.get("total_tokens", 0),
        },
    }


def trace_rows(request, flow_id):
    scope = scope_for(request, READ)
    workflow = get_workflow(scope, flow_id, READ)
    query = WorkflowRun.objects.filter(
        workflow_id=workflow.pk, uid=scope.uid, space_id=scope.space_id
    ).order_by("-create_time")
    from astron_console.publishing.models import PublicRunGrant

    query = query.exclude(context_id__in=PublicRunGrant.objects.values("root_id"))
    return workflow, query


@api_endpoint(["GET"])
def traces(request, flow_id, run_id=None):
    workflow, query = trace_rows(request, flow_id)
    if run_id:
        run = query.filter(pk=run_id).first()
        if run is None:
            raise Http404
        reconcile(run)
        nodes = []
        files = run_input_files(run)
        for event in run.events:
            event = display_event(run, event, files)
            node = (event.get("workflow_step") or {}).get("node")
            debug = event.get("node_debug")
            if debug:
                debug = display_node_debug(run, debug, files)
                from astron_console.resources.common import parsed

                node = {
                    "id": debug.get("node_id", event.get("node_id", "")),
                    "alias_name": debug.get("alias_name", ""),
                    "executed_time": debug.get("node_exec_cost", 0),
                    "inputs": parsed(debug.get("input")),
                    "outputs": parsed(debug.get("output")),
                    "usage": debug.get("token_cost", {}),
                    "finish_reason": "stop" if run.status == "completed" else run.status,
                }
            if not node:
                continue
            nodes.append(
                {
                    "id": str(len(nodes)),
                    "nodeId": node.get("id"),
                    "nodeName": node.get("alias_name"),
                    "nodeType": str(node.get("id", "")).split("::")[0],
                    "duration": float(node.get("executed_time") or 0) * 1000,
                    "status": "failed"
                    if node.get("error_outputs")
                    else node.get("finish_reason", "running"),
                    "input": node.get("inputs", {}),
                    "output": node.get("outputs", {}),
                    "usage": node.get("usage", {}),
                    "logs": [],
                }
            )
        return {"execution": trace_item(run, workflow), "nodes": nodes}
    paginated = page(query, request.GET, lambda run: trace_item(reconcile(run), workflow))
    return {"list": paginated["records"], "total": paginated["total"]}


@api_endpoint(["GET"])
def statistics(request):
    workflow, rows = trace_rows(request, request.GET.get("flowId"))
    result = {
        key: 0
        for key in [
            "total",
            "completed",
            "failed",
            "cancelled",
            "interrupted",
            "paused",
            "running",
            "totalTokens",
            "averageDurationMs",
        ]
    }
    duration = 0
    for row in rows:
        reconcile(row)
        item = trace_item(row, workflow)
        result["total"] += 1
        result[row.status] = result.get(row.status, 0) + 1
        result["totalTokens"] += item["usage"]["totalTokens"]
        duration += item["duration"]
    if result["total"]:
        result["averageDurationMs"] = duration / result["total"]
    return result


def prepare_node(request, node_id, code_params=None):
    from astron_console.publishing.public_files import is_workflow_file_reference

    from .execution_context import graph_nodes, graph_value, select_graph
    from .upload_policy import input_file_type

    scope = scope_for(request, EXECUTE)
    workflow = get_workflow(scope, request.payload.get("flowId"), EXECUTE)
    requested_version = request.payload.get("version")
    graph, version_id = (
        select_graph(workflow, requested_version) if requested_version else (None, None)
    )
    graph = graph or graph_value(workflow.data)
    selected = next((n for n in graph_nodes(graph) if n["id"] == node_id), None)
    supplied = (request.payload.get("data") or {}).get("nodes", [])
    if selected is None or len(supplied) != 1 or supplied[0].get("id") != node_id:
        raise ValidationError("调试节点不存在")
    if code_params is not None:
        selected.setdefault("data", {}).setdefault("nodeParam", {}).update(code_params)
        selected["data"]["inputs"] = supplied[0]["data"]["inputs"]
        selected["data"]["outputs"] = []
    inputs = {}
    for item in supplied[0].get("data", {}).get("inputs", []):
        value = item.get("schema", {}).get("value", {})
        if value.get("type") == "literal":
            inputs[item["name"]] = value.get("content")
    # Core replaces a reference with the uploaded URL for isolated node debug. Preserve
    # the media type and represent that literal as a URL, even on legacy object ports.
    if node_id.startswith(("spark-llm::", "agent::")):
        for port in selected["data"].get("inputs", []):
            value = inputs.get(port["name"])
            values = value if isinstance(value, list) else [value]
            if any(is_workflow_file_reference(item) for item in values):
                kind = input_file_type(node_id, port)
                if kind in ("audio", "image", "video"):
                    port["fileType"] = kind
                    port["schema"]["type"] = "array-string" if isinstance(value, list) else "string"
    run = prepare_run(
        scope,
        workflow,
        inputs,
        kind="node-debug",
        graph={"nodes": [selected], "edges": []},
        version_id=version_id,
    )
    claim_run(run)
    return run


@api_endpoint(["POST"])
def node_debug(request, node_id):
    from asgiref.sync import async_to_sync

    return async_to_sync(_node_debug)(request, node_id)


@api_endpoint(["POST"])
def code_run(request):
    from asgiref.sync import async_to_sync

    from .execution_context import graph_nodes, graph_value, select_graph

    node_id = request.payload.get("node_id")
    scope = scope_for(request, EXECUTE)
    workflow = get_workflow(scope, request.payload.get("flow_id"), EXECUTE)
    requested_version = request.payload.get("version")
    graph, _ = select_graph(workflow, requested_version) if requested_version else (None, None)
    graph = graph or graph_value(workflow.data)
    node = next((item for item in graph_nodes(graph) if item.get("id") == node_id), None)
    if node is None or node_id.split("::")[0] != "ifly-code":
        raise Http404
    param = node.setdefault("data", {}).setdefault("nodeParam", {})
    param["code"] = request.payload.get("code", "")
    variables = request.payload.get("variables", [])
    if not isinstance(variables, list) or any(
        not isinstance(v, dict) or not isinstance(v.get("name"), str) for v in variables
    ):
        raise ValidationError("代码输入格式无效")
    values = {v["name"]: v.get("content") for v in variables}

    def input_type(value):
        if isinstance(value, list):
            return "array-" + (input_type(value[0]) if value else "string")
        return {bool: "boolean", int: "integer", float: "number", dict: "object"}.get(
            type(value), "string"
        )

    node["data"]["inputs"] = [
        {
            "name": name,
            "schema": {"type": input_type(value), "value": {"type": "literal", "content": value}},
        }
        for name, value in values.items()
    ]
    request.payload["flowId"] = workflow.flow_id
    request.payload["version"] = requested_version
    request.payload["data"] = {"nodes": [node], "edges": []}
    result = async_to_sync(_node_debug)(request, node_id, code_params={"code": param["code"]})
    if result.status_code != 200:
        return result
    data = json.loads(result.content)["data"]
    output = data.get("raw_output") or data.get("output", "")
    try:
        output = json.loads(output)
    except (TypeError, ValueError):
        pass
    return {"code": 0, "data": output, "message": "执行成功", "runId": data["runId"]}


async def _node_debug(request, node_id, code_params=None):
    import asyncio

    import httpx
    from asgiref.sync import sync_to_async
    from django.conf import settings

    from astron_console.accounts.http import response

    from .lifecycle import cancel_core, checkpoint, core_headers, core_request

    run = await sync_to_async(prepare_node)(request, node_id, code_params)
    status, error = "failed", "node_debug_failed"
    core_code, http_status = None, None

    async def heartbeat():
        while True:
            await asyncio.sleep(2)
            await sync_to_async(checkpoint)(run)

    heartbeat_task = asyncio.create_task(heartbeat())
    try:
        app_id, payload = await sync_to_async(core_request)(run)
        async with httpx.AsyncClient(timeout=httpx.Timeout(600, connect=10)) as client:
            result = await client.post(
                settings.WORKFLOW_URL.rstrip("/") + f"/workflow/v1/console/node/{node_id}",
                json=payload,
                headers=core_headers(app_id),
            )
            http_status = result.status_code
            result.raise_for_status()
            value = result.json()
            # Only a bounded numeric code is diagnostic-safe. Core messages and
            # exception strings may contain upstream URLs, credentials or bodies.
            code = value.get("code")
            if type(code) is int and 0 <= code <= 999999:
                core_code = code
            elif isinstance(code, str) and code.isascii() and code.isdigit() and len(code) <= 6:
                core_code = int(code)
            if value.get("code") not in (0, "0"):
                raise ValueError("Core node failed")
        files = run_input_files(run)
        data = value.get("data") or {}
        if files:
            data = hide_workflow_file_references(data)
        run.events.append({"node_debug": data, "node_id": node_id})
        run.output = str(data.get("output", ""))
        status, error = "completed", ""
        return response({**display_node_debug(run, data, files), "runId": run.pk})
    except asyncio.CancelledError:
        status, error = "interrupted", "client_disconnected"
        raise
    except Exception:
        logger.warning(
            "Workflow node debug failed run_id=%s node_id=%r core_code=%s http_status=%s",
            run.pk,
            node_id[:128],
            core_code,
            http_status,
        )
        return response(
            message="单节点执行失败，未获得可展示的输出，请检查节点配置或服务后重试", status=502
        )
    finally:
        heartbeat_task.cancel()
        await asyncio.gather(heartbeat_task, return_exceptions=True)
        if status != "completed":
            await asyncio.shield(sync_to_async(cancel_root)(run.context_id, status))
            await asyncio.shield(cancel_core(run))
        await asyncio.shield(sync_to_async(checkpoint)(run, status, error))
