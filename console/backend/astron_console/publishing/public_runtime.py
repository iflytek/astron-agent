"""Published entry points reuse the Console execution services and durable grants."""

import hashlib
import json
import uuid

from asgiref.sync import async_to_sync, sync_to_async
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.http import Http404, JsonResponse, StreamingHttpResponse
from django.views.decorators.csrf import csrf_exempt

from astron_console.agents import conversations, super_conversations
from astron_console.agents.definitions import effective_definition
from astron_console.agents.models import Agent, AgentFile, AgentRun, AgentSession
from astron_console.agents.resource_resolution import resolve_resources
from astron_console.http import api_endpoint
from astron_console.knowledge.artifact_queries import artifacts_for_root
from astron_console.knowledge.models import Artifact
from astron_console.resources.common import text, upstream_errors
from astron_console.spaces.permissions import resolve_scope
from astron_console.workflows.authorization import EXECUTE, get_workflow
from astron_console.workflows.execution_context import (
    cancel_root,
    freeze_dependencies,
    register_agent_root,
)
from astron_console.workflows.lifecycle import (
    claim_run,
    conversation_messages,
    prepare_run,
    reconcile,
    stream_run,
)
from astron_console.workflows.models import ExecutionContext, WorkflowRun

from . import tenant
from .models import Publication, PublicationCandidate, PublicRunGrant, ShareRecord
from .runtime_authorization import check_grant, memory_scope
from .services import candidate_scope, require_publication, require_share, validate_candidate
from .super_release import SUPER_AGENT_KIND


def external_uid(kind, namespace, subject):
    if not isinstance(subject, str) or not subject or len(subject) > 512:
        raise ValidationError("缺少有效的调用用户标识")
    return kind + ":" + hashlib.sha256(f"{namespace}\0{subject}".encode()).hexdigest()


def browser_publication(request, bot_id):
    values = request.GET if request.method == "GET" else request.payload
    key = values.get("shareKey")
    publication = require_share(key) if key else require_publication(bot_id=bot_id)
    if publication.bot_id != bot_id:
        raise PermissionDenied
    share = ShareRecord.objects.filter(share_key=key, is_act=1).first() if key else None
    return publication, share.pk if share else None


def workflow_inputs(config, scope=None):
    from astron_console.workflows.upload_policy import input_policy

    inputs = []
    for node in config["graph"].get("nodes", []):
        if not str(node.get("id", "")).startswith("node-start::"):
            continue
        for item in node.get("data", {}).get("outputs", []):
            schema = item.get("schema") or {}
            default = schema.get("default")
            inputs.append(
                {
                    "name": item["name"],
                    "type": schema.get("type", "string"),
                    "description": item.get("description")
                    or (default if isinstance(default, str) else ""),
                    "required": bool(item.get("required", False)),
                    "allowedFileType": item.get("allowedFileType") or [],
                    "fileType": item.get("fileType"),
                    **(
                        {
                            "uploadPolicy": input_policy(
                                config["graph"],
                                scope,
                                item["name"],
                                fixed_agents=config.get("executionSnapshots", {}).get("agents", {}),
                            )
                        }
                        if scope and item.get("fileType") == "file"
                        else {}
                    ),
                }
            )
    return inputs


def public_data(publication):
    from astron_console.agents.media import config_capabilities

    candidate = publication.candidate
    config = candidate.definition
    return {
        "id": publication.bot_id,
        "publicationId": publication.pk,
        "kind": candidate.resource_kind,
        "name": config.get("botName", ""),
        "description": config.get("botDesc", ""),
        "avatar": config.get("avatar", ""),
        "prologue": config.get("prologue", ""),
        "generationOperations": list(config.get("generationModels", {})),
        "mediaCapabilities": config_capabilities(candidate_scope(candidate), config)
        if candidate.resource_kind in {"agent", SUPER_AGENT_KIND}
        else {},
        "supportUpload": candidate.resource_kind in {"agent", SUPER_AGENT_KIND},
        "inputs": workflow_inputs(config, candidate_scope(candidate))
        if candidate.resource_kind == "workflow"
        else [],
    }


@api_endpoint(["GET"])
def published_detail(request, bot_id):
    publication, _ = browser_publication(request, bot_id)
    return public_data(publication)


def new_grant(
    publication,
    run_id,
    root_id,
    caller,
    *,
    kind,
    app_id="",
    session_id="",
    caller_space_id=None,
    share_id=None,
):
    return PublicRunGrant.objects.create(
        publication=publication,
        candidate=publication.candidate,
        run_id=run_id,
        root_id=root_id,
        caller_uid=caller,
        identity_kind=kind,
        app_id=app_id,
        session_id=session_id,
        caller_space_id=caller_space_id,
        share_id=share_id,
    )


def current_dependencies(scope, definition, *, workflow=None):
    approved = definition.get("executionSnapshots")
    current = freeze_dependencies(
        scope,
        workflow=workflow,
        graph=definition.get("graph") if workflow is not None else None,
        agent_config=definition if workflow is None else None,
    )
    if approved is not None and any(
        not current[kind].keys() <= approved[kind].keys() for kind in current
    ):
        raise PermissionDenied("当前版本包含未经发布授权的依赖，请重新发布")
    return current


@transaction.atomic
def prepare_public(
    publication, caller, values, *, kind="console", app_id="", caller_space_id=None, share_id=None
):
    candidate = publication.candidate
    scope = candidate_scope(candidate)
    is_super = candidate.resource_kind == SUPER_AGENT_KIND
    request_id = (
        text(values, "requestId", limit=128)
        if is_super or candidate.resource_kind == "agent"
        else ""
    )
    session_id = values.get("sessionId") or uuid.uuid4().hex
    if request_id and not values.get("sessionId"):
        session_id = hashlib.sha256(
            json.dumps(
                [publication.pk, caller, caller_space_id, kind, app_id, share_id, request_id]
            ).encode()
        ).hexdigest()
    if not isinstance(session_id, str) or len(session_id) > 96:
        raise ValidationError("会话标识无效")
    # A session key is an opaque client correlation identifier, never an identity credential.
    if candidate.resource_kind == "workflow":
        workflow = get_workflow(scope, candidate.resource_id, EXECUTE)
        inputs = values.get("inputs", values.get("parameters", {}))
        history = []
        if kind == "console":
            from .public_files import hide_workflow_file_references, validate_workflow_file_inputs

            validate_workflow_file_inputs(publication, caller, caller_space_id, share_id, inputs)
            grants = PublicRunGrant.objects.filter(
                publication=publication,
                candidate=candidate,
                caller_uid=caller,
                caller_space_id=caller_space_id,
                identity_kind=kind,
                share_id=share_id,
                session_id=session_id,
            )
            history = conversation_messages(
                WorkflowRun.objects.filter(workflow_id=workflow.pk, pk__in=grants.values("run_id")),
                transform_inputs=hide_workflow_file_references,
                transform_output=workflow_output,
            )
        run = prepare_run(
            scope,
            workflow,
            inputs,
            graph=candidate.definition["graph"],
            version_id=candidate.version_id,
            kind="published",
            execution_snapshots=current_dependencies(
                scope, candidate.definition, workflow=workflow
            ),
            published_history=history,
        )
        grant = new_grant(
            publication,
            run.pk,
            run.context_id,
            caller,
            kind=kind,
            app_id=app_id,
            session_id=session_id,
            caller_space_id=caller_space_id,
            share_id=share_id,
        )
        claim_run(run)
        return run, grant, None
    question = text(values, "message", required=True, limit=32000)
    agent = Agent.objects.get(pk=candidate.bot_id, is_delete=0)
    config = candidate.definition if is_super else effective_definition(candidate.definition)
    from .public_files import authorize_inputs, file_data

    def load_files(ids):
        if kind != "console" and ids:
            raise PermissionDenied
        return authorize_inputs(publication, caller, caller_space_id, ids, share_id=share_id)

    uploads = load_files(values.get("files", []))
    existing = PublicRunGrant.objects.filter(
        session_id=session_id,
        caller_uid=caller,
        caller_space_id=caller_space_id,
        identity_kind=kind,
        publication_id=publication.pk,
        app_id=app_id,
    ).first()
    if existing and existing.share_id != share_id:
        raise PermissionDenied
    session = None
    if existing:
        session = (
            AgentSession.objects.select_for_update()
            .filter(pk=session_id, kind="published", deleted=False)
            .first()
        )
    if session is None:
        if request_id:
            # Serialize first use of the same correlation key and recheck after the lock.
            Publication.objects.select_for_update().get(pk=publication.pk)
            match = (
                AgentSession.objects.select_for_update()
                .filter(
                    pk=session_id,
                    kind="published",
                    deleted=False,
                    uid=caller,
                    agent_id=agent.pk,
                    space_id=caller_space_id,
                )
                .first()
            )
            if (
                match is not None
                and PublicRunGrant.objects.filter(
                    publication=publication,
                    caller_uid=caller,
                    caller_space_id=caller_space_id,
                    identity_kind=kind,
                    session_id=session_id,
                    app_id=app_id,
                    share_id=share_id,
                ).exists()
            ):
                session = match
    if session is None:
        # Never reuse someone else's session, including a colliding caller-supplied ID.
        if AgentSession.objects.filter(pk=session_id).exists():
            raise PermissionDenied
        session = AgentSession.objects.create(
            id=session_id,
            agent_id=agent.pk,
            uid=caller,
            space_id=caller_space_id,
            kind="published",
            title=question[:80],
        )
    conversations.recover_interrupted(session)
    run_key = {}
    if request_id:
        full_key = hashlib.sha256(f"{session.pk}\0{request_id}".encode()).hexdigest()
        # Only ordinary Agent roots are stored in the workflow context columns.
        run_key["pk"] = full_key if is_super else full_key[:32]
        prior = AgentRun.objects.filter(pk__in=[full_key, run_key["pk"]], session=session).first()
        if prior:
            if prior.question != question or [f["id"] for f in prior.files] != [
                f.pk for f in uploads
            ]:
                raise ValidationError("请求标识已用于另一条消息")
            if prior.status == "running":
                raise ValidationError("此请求仍在生成，请刷新会话查看")
            grant = PublicRunGrant.objects.select_related("candidate").get(run_id=prior.pk)
            check_grant(grant)
            return prior, grant, ()
    if session.active_run_id:
        raise ValidationError("当前会话仍在生成")
    if is_super:
        history = super_conversations.history_for(session)
    else:
        runtime = resolve_resources(scope, config, with_capabilities=True)
        inputs = conversations.MessageInputs(
            runtime["model_config"]["provider"], runtime.pop("mediaCapabilities", {})
        )
        content = inputs.content(question, uploads)
        history = conversations.history_for(session, inputs=inputs, load_files=load_files)
    if is_super:
        config = {**config, "memberSnapshots": super_conversations.snapshot_members(scope, config)}
    run = AgentRun.objects.create(
        **run_key,
        session=session,
        question=question,
        definition=config,
        version_id=candidate.version_id,
        files=[file_data(row) for row in uploads],
    )
    session.active_run_id = run.pk
    session.save(update_fields=["active_run_id"])
    if is_super:
        grant = new_grant(
            publication,
            run.pk,
            run.pk,
            caller,
            kind=kind,
            app_id=app_id,
            session_id=session_id,
            caller_space_id=caller_space_id,
            share_id=share_id,
        )
        return run, grant, (scope, agent, config, history)
    if runtime["sandbox"].get("provider") == "docker":
        runtime["sandbox"] = {"enabled": False}
    context = register_agent_root(
        run, agent, scope, config, execution_snapshots=current_dependencies(scope, config)
    )
    grant = new_grant(
        publication,
        run.pk,
        context["root_id"],
        caller,
        kind=kind,
        app_id=app_id,
        session_id=session_id,
        caller_space_id=caller_space_id,
        share_id=share_id,
    )
    subject_scope = memory_scope(ExecutionContext.objects.get(pk=context["root_id"]), agent)
    prompt = conversations.prompt_for(config)
    payload = {
        **runtime,
        "uid": caller,
        "stream": True,
        "messages": history + [{"role": "user", "content": content}],
        "instruction": {"reasoning": prompt, "answer": prompt},
        "max_loop_count": config.get("maxLoopCount", 5),
        "meta_data": {
            "caller": "console-published",
            "tool_checkpoint": True,
            "execution_uid": scope.uid,
            "source": kind,
            "agent_id": str(agent.pk),
            "space_id": candidate.space_id,
            "session_id": session.pk,
            "run_id": run.pk,
            "caller_sid": run.pk,
            "console_context": context,
        },
    }
    return run, grant, (payload, agent, subject_scope)


async def public_super_stream(run, data):
    from contextlib import aclosing

    count = 0
    source = (
        super_conversations.stream_turn(run, *data) if data else super_conversations.replay(run)
    )
    async with aclosing(source) as events:
        async for item in events:
            if item.startswith("event: memberActivity\n"):
                continue
            if item.startswith("event: dispatch\n"):
                data_line = next(
                    line[6:] for line in item.splitlines() if line.startswith("data: ")
                )
                if json.loads(data_line)["status"] == "queued":
                    count += 1
                    yield conversations.sse("progress", {"count": count})
                continue
            yield item


def source_for(prepared):
    run, grant, agent_data = prepared
    if grant.candidate.resource_kind == SUPER_AGENT_KIND:
        return public_super_stream(run, agent_data)
    if agent_data == ():
        return conversations.replay(run)
    if agent_data is None:
        return stream_run(run)
    payload, agent, scope = agent_data
    return conversations.stream_run(run, payload, agent, scope, use_memory=scope is not None)


async def api_source(prepared):
    run, _, agent_data = prepared
    async for event in source_for(prepared):
        if event.startswith("event: routingMessage\n"):
            continue
        if agent_data is None or event.startswith(":"):
            yield event
            continue
        lines = event.splitlines()
        event_type = next((line[7:] for line in lines if line.startswith("event: ")), "")
        raw = next((line[6:] for line in lines if line.startswith("data: ")), "{}")
        value = json.loads(raw)
        if event_type == "delta":
            yield (
                "data: "
                + json.dumps(
                    {
                        "id": run.pk,
                        "code": 0,
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "content": value.get("content", ""),
                                    "reasoning_content": value.get("reasoningContent", ""),
                                },
                                "finish_reason": None,
                            }
                        ],
                    },
                    ensure_ascii=False,
                )
                + "\n\n"
            )
        elif event_type == "end":
            succeeded = value["status"] in {"completed", "partial"}
            yield (
                "data: "
                + json.dumps(
                    {
                        "id": run.pk,
                        "code": 0 if succeeded else 500,
                        **(
                            {"status": value["status"]}
                            if prepared[1].candidate.resource_kind == SUPER_AGENT_KIND
                            else {}
                        ),
                        "choices": [
                            {
                                "index": 0,
                                "delta": {},
                                "finish_reason": "stop" if succeeded else "error",
                            }
                        ],
                    }
                )
                + "\n\ndata: [DONE]\n\n"
            )
        else:
            yield event


async def completed_response(prepared):
    async for _ in source_for(prepared):
        pass
    run = prepared[0]
    await sync_to_async(run.refresh_from_db)()
    content = run.answer if isinstance(run, AgentRun) else run.output
    succeeded = run.status in {"completed", "partial"}
    return JsonResponse(
        {
            "id": run.pk,
            "runId": run.pk,
            "sessionId": prepared[1].session_id,
            "code": 0 if succeeded else 500,
            "status": run.status,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": content},
                    "finish_reason": "stop" if succeeded else "error",
                }
            ],
        },
        status=200 if succeeded else 502,
    )


def response_for(prepared, *, api=False, stream=True):
    if not isinstance(stream, bool):
        raise ValidationError("stream必须为布尔值")
    if not stream:
        return async_to_sync(completed_response)(prepared)
    response = StreamingHttpResponse(
        api_source(prepared) if api else source_for(prepared), content_type="text/event-stream"
    )
    response["Cache-Control"] = "no-store"
    response["X-Accel-Buffering"] = "no"
    return response


@api_endpoint(["POST"])
def published_chat(request, bot_id):
    publication, share_id = browser_publication(request, bot_id)
    scope = resolve_scope(request)
    return response_for(
        prepare_public(
            publication,
            scope.uid,
            request.payload,
            caller_space_id=scope.space_id,
            share_id=share_id,
        )
    )


def api_publication(request, resource_kind):
    app = tenant.authenticate(request.headers.get("Authorization", ""))
    values = request.payload
    resource_id = (
        values.get("bot_id", values.get("botId"))
        if resource_kind == "agent"
        else values.get("flow_id", values.get("flowId"))
    )
    if not resource_id:
        raise ValidationError("缺少已发布资源标识")
    if not isinstance(values.get("stream", True), bool):
        raise ValidationError("stream必须为布尔值")
    publication = require_publication(
        bot_id=values.get("bot_id", values.get("botId")) if resource_kind == "agent" else None,
        flow_id=values.get("flow_id", values.get("flowId"))
        if resource_kind == "workflow"
        else None,
        channel="API",
        app_id=app.app_id,
    )
    allowed = {"agent", SUPER_AGENT_KIND} if resource_kind == "agent" else {resource_kind}
    if publication.candidate.resource_kind not in allowed:
        raise PermissionDenied
    subject = values.get("user", values.get("uid", "default"))
    return app, publication, external_uid("api", app.app_id, subject)


@csrf_exempt
@api_endpoint(["POST"], authenticated=False)
@upstream_errors
def workflow_api(request):
    app, publication, caller = api_publication(request, "workflow")
    return response_for(
        prepare_public(publication, caller, request.payload, kind="api", app_id=app.app_id),
        api=True,
        stream=request.payload.get("stream", True),
    )


@csrf_exempt
@api_endpoint(["POST"], authenticated=False)
@upstream_errors
def agent_api(request):
    app, publication, caller = api_publication(request, "agent")
    values = dict(request.payload)
    if "message" not in values:
        messages = values.get("messages", [])
        if (
            not isinstance(messages, list)
            or len(messages) != 1
            or not isinstance(messages[0], dict)
            or messages[0].get("role") != "user"
        ):
            raise ValidationError("请提供一条用户消息；历史由服务端会话维护")
        values["message"] = messages[0].get("content")
    return response_for(
        prepare_public(publication, caller, values, kind="api", app_id=app.app_id),
        api=True,
        stream=values.get("stream", True),
    )


def grant_run(grant):
    check_grant(grant)
    if grant.candidate.resource_kind in (SUPER_AGENT_KIND, "agent"):
        run = AgentRun.objects.select_related("session").get(pk=grant.run_id)
        if run.status == "running":
            conversations.recover_interrupted(run.session)
            run.refresh_from_db()
        return run
    return reconcile(WorkflowRun.objects.get(pk=grant.run_id))


def workflow_interrupt(run):
    if not isinstance(run, WorkflowRun) or run.status != "paused":
        return None
    event = next(
        (
            frame["event_data"]
            for frame in reversed(run.events)
            if isinstance(frame.get("event_data"), dict)
            and any(
                choice.get("finish_reason") == "interrupt" for choice in frame.get("choices") or []
            )
        ),
        None,
    )
    if event is None:
        return None
    value = event.get("value") or {}
    return {
        "prompt": value.get("content") or "",
        "needsReply": event.get("need_reply", True),
        "options": [
            {"id": item["id"], "text": item.get("text") or item["id"]}
            for item in value.get("option") or []
            if isinstance(item, dict)
            and isinstance(item.get("id"), str)
            and item["id"] != "default"
        ],
    }


def workflow_output(run):
    if isinstance(run, AgentRun):
        return run.answer
    for frame in reversed(run.events):
        node = (frame.get("workflow_step") or {}).get("node") or {}
        if (
            str(node.get("id", "")).startswith("node-end::")
            and node.get("outputs")
            and ((node.get("ext") or {}).get("answer_mode") == 0 or not run.output)
        ):
            messages = []
            for earlier in run.events:
                if earlier is frame:
                    break
                for choice in earlier.get("choices") or []:
                    content = (choice.get("delta") or {}).get("content")
                    if isinstance(content, str):
                        messages.append(content)
            structured = json.dumps(node["outputs"], ensure_ascii=False, indent=2)
            return "".join(messages) + f"\n\n```json\n{structured}\n```"
    return run.output


def control_grant(grant, action, values):
    run = grant_run(grant)
    if action == "resume":
        if grant.candidate.resource_kind != "workflow":
            raise ValidationError("仅暂停的工作流支持恢复")
        interrupt = workflow_interrupt(run)
        content = text(
            values, "content", required=not interrupt or interrupt["needsReply"], limit=200000
        )
        options = {item["id"] for item in interrupt["options"]} if interrupt else set()
        if content and options and content not in options:
            raise ValidationError("请选择工作流提供的选项")
        claim_run(run, resume=True)
        response = StreamingHttpResponse(
            stream_run(
                run, resume_content=content, resume_event_type="resume" if content else "ignore"
            ),
            content_type="text/event-stream",
        )
        response["Cache-Control"] = "no-store"
        response["X-Accel-Buffering"] = "no"
        return response
    if action == "stop":
        if grant.candidate.resource_kind == SUPER_AGENT_KIND:
            super_conversations.cancel_super_run(run.pk)
        else:
            cancel_root(grant.root_id)
        run.refresh_from_db()
        return {"id": run.pk, "status": run.status, "cancelRequested": True}
    raise Http404


def api_grant(request):
    app = tenant.authenticate(request.headers.get("Authorization", ""))
    key = request.payload.get("runId", request.payload.get("event_id"))
    if not isinstance(key, str) or not key.strip() or len(key) > 128:
        raise ValidationError("缺少有效的运行标识")
    grant = (
        PublicRunGrant.objects.filter(run_id=key, app_id=app.app_id, identity_kind="api")
        .select_related("candidate")
        .first()
    )
    if grant is None:
        run = WorkflowRun.objects.filter(event_id=key).first()
        grant = (
            PublicRunGrant.objects.filter(run_id=run.pk, app_id=app.app_id, identity_kind="api")
            .select_related("candidate")
            .first()
            if run
            else None
        )
    if grant is None:
        raise Http404
    return grant


@csrf_exempt
@api_endpoint(["POST"], authenticated=False)
@upstream_errors
def resume_api(request):
    return control_grant(api_grant(request), "resume", request.payload)


@csrf_exempt
@api_endpoint(["POST"], authenticated=False)
@upstream_errors
def stop_api(request):
    """Cancel an API-owned run after re-authenticating the same application."""
    return control_grant(api_grant(request), "stop", request.payload)


@api_endpoint(["POST"])
def published_control(request, run_id, action):
    scope = resolve_scope(request)
    grant = (
        PublicRunGrant.objects.filter(
            run_id=run_id,
            caller_uid=scope.uid,
            caller_space_id=scope.space_id,
            identity_kind="console",
        )
        .select_related("candidate")
        .first()
    )
    if grant is None:
        raise Http404
    return control_grant(grant, action, request.payload)


@api_endpoint(["GET"])
def published_history(request, bot_id):
    from .public_files import file_data, hide_workflow_file_references

    publication, share_id = browser_publication(request, bot_id)
    scope = resolve_scope(request)
    grants = PublicRunGrant.objects.filter(
        publication=publication,
        caller_uid=scope.uid,
        caller_space_id=scope.space_id,
        identity_kind="console",
    )
    grants = grants.filter(share_id=share_id)
    session_id = request.GET.get("sessionId")
    if session_id:
        grants = grants.filter(session_id=session_id)
    result = []
    for grant in grants.select_related("candidate").order_by("-create_time")[:100]:
        run = grant_run(grant)
        artifacts = (
            [item for item in run.files or [] if item.get("direction") == "input"]
            if isinstance(run, AgentRun)
            else []
        )
        artifacts.extend(file_data(row) for row in AgentFile.objects.filter(run_id=run.pk))
        artifacts.extend(
            {
                "id": str(row.pk),
                "name": row.file_name,
                "contentType": row.content_type,
                "size": row.file_size,
                "direction": "output",
                "downloadUrl": f"/console-api/published/workflow-artifacts/{row.pk}",
            }
            for row in artifacts_for_root(
                Artifact.objects.filter(
                    uid=grant.caller_uid, space_id=grant.caller_space_id, deleted=False
                ),
                grant.root_id,
            )
        )
        result.append(
            {
                "id": run.pk,
                "sessionId": grant.session_id,
                "kind": grant.candidate.resource_kind,
                "question": run.question
                if isinstance(run, AgentRun)
                else hide_workflow_file_references(run.inputs),
                "answer": workflow_output(run),
                **(
                    {
                        "routingMessages": [
                            item["data"] for item in run.events if item["type"] == "routingMessage"
                        ]
                    }
                    if grant.candidate.resource_kind == SUPER_AGENT_KIND
                    else {}
                ),
                "status": run.status,
                "interrupt": workflow_interrupt(run),
                "files": artifacts,
                "createdAt": run.create_time,
            }
        )
    return list(reversed(result))


def frozen_channel_publication(publication_id, candidate_id):
    """Resolve the trusted queue's snapshot while checking its channel remains active."""
    publication = Publication.objects.filter(
        pk=publication_id, active=True, channel="WECHAT"
    ).first()
    if publication is None or not candidate_id:
        raise PermissionDenied
    candidate = PublicationCandidate.objects.filter(
        pk=candidate_id, bot_id=publication.bot_id
    ).first()
    if candidate is None:
        raise PermissionDenied
    validate_candidate(candidate)
    publication.candidate = candidate
    return publication


def wechat_workflow_input(candidate):
    if candidate.resource_kind != "workflow":
        return None
    inputs = workflow_inputs(candidate.definition)
    if len(inputs) != 1 or inputs[0]["type"] != "string" or not inputs[0]["name"]:
        raise ValidationError("微信工作流需要一个文本输入")
    return inputs[0]["name"]


async def execute_channel(
    publication_id, external_subject, text, conversation_key, *, candidate_id, request_id=None
):
    publication = await sync_to_async(frozen_channel_publication)(publication_id, candidate_id)
    caller = external_uid("wechat", publication.target_id, external_subject)
    session_id = hashlib.sha256(
        f"{publication.pk}\0{caller}\0{conversation_key}".encode()
    ).hexdigest()
    values = {"message": text, "sessionId": session_id}
    if request_id is not None:
        values["requestId"] = request_id
    input_name = wechat_workflow_input(publication.candidate)
    if input_name is not None:
        values["inputs"] = {input_name: text}
    prepared = await sync_to_async(prepare_public)(publication, caller, values, kind="wechat")
    async for _ in source_for(prepared):
        pass
    run = prepared[0]
    await sync_to_async(run.refresh_from_db)()
    if publication.candidate.resource_kind == SUPER_AGENT_KIND:
        if run.status in {"completed", "partial"}:
            return run.answer
        if run.status in {"failed", "interrupted"}:
            return run.answer or "本轮任务未完成，请补充信息或稍后再试。"
    if run.status != "completed":
        raise ValidationError("渠道执行未成功完成")
    return run.answer if isinstance(run, AgentRun) else run.output
