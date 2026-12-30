"""Authorized model generation and private artifacts shared by all Console consumers."""

import hashlib
import io
import json
import logging
from datetime import timedelta
from urllib.parse import urlsplit, urlunsplit

import httpx
from django.conf import settings
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import OperationalError, transaction
from django.http import FileResponse, Http404
from django.utils import timezone

from astron_console.http import api_endpoint
from astron_console.knowledge import storage
from astron_console.knowledge.clients import ResourceServiceError

from .common import UpstreamError, http_url, number, owned, text, upstream_errors
from .model_views import READ
from .models import Model, ModelGeneration

logger = logging.getLogger(__name__)
PATHS = {"image": "/images/generations", "speech": "/audio/speech"}
EXTENSIONS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
}
LIMIT = 20 * 1024 * 1024
TRIAL_LIFETIME = timedelta(hours=24)


def generation_base(endpoint, operation):
    parts = urlsplit(http_url(endpoint))
    if parts.query:
        raise ValidationError("服务地址不能包含查询参数")
    path = parts.path.rstrip("/")
    if path.endswith(PATHS[operation]):
        path = path[: -len(PATHS[operation])]
    elif any(path.endswith(item) for item in (*PATHS.values(), "/chat/completions", "/messages")):
        raise ValidationError("服务地址与模型用途不匹配")
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def generation_model(scope, pk, operation):
    from astron_console.agents.resource_resolution import scoped

    query = scoped(
        Model.objects.filter(is_deleted=False, enable=True, operation=operation), scope, READ
    )
    model = query.filter(pk=number(pk)).first()
    if model is None or not model.credentials_ready:
        raise ValidationError("生成模型不可用，请重新选择")
    return model


def generation_bindings(scope, values):
    if not isinstance(values, dict) or values.keys() - PATHS.keys():
        raise ValidationError("生成模型绑定无效")
    return {
        kind: generation_model(scope, pk, kind).pk for kind, pk in values.items() if pk is not None
    }


def parameters(values, operation):
    if operation not in PATHS:
        raise ValidationError("请选择图像或语音生成模型")
    data = {"operation": operation, "input": text(values, "input", required=True, limit=16000)}
    for key, limit in [("size", 32)] if operation == "image" else [("voice", 128)]:
        if values.get(key):
            data[key] = text(values, key, limit=limit)
    if operation == "speech" and values.get("format"):
        if values["format"] not in ("mp3", "wav"):
            raise ValidationError("请选择 MP3 或 WAV 格式")
        data["format"] = values["format"]
    return data


def digest(values):
    return hashlib.sha256(
        json.dumps(values, ensure_ascii=False, sort_keys=True).encode()
    ).hexdigest()


def invoke(model, data):
    if not settings.WORKFLOW_INTERNAL_API_KEY:
        raise UpstreamError("生成服务内部身份未配置")
    request = {
        **data,
        "connection": {
            "provider": model.provider,
            "domain": model.domain,
            "api": model.url,
            "auth_mode": model.auth_mode,
            "api_key": model.api_key or "",
        },
    }
    headers = {"X-Workflow-Internal-Key": settings.WORKFLOW_INTERNAL_API_KEY}
    with httpx.Client(timeout=httpx.Timeout(190, connect=10), follow_redirects=False) as client:
        with client.stream(
            "POST",
            settings.AGENT_URL.rstrip("/") + "/agent/v1/models/generate",
            headers=headers,
            json=request,
        ) as response:
            response.raise_for_status()
            mime = response.headers.get("content-type", "").split(";")[0]
            if mime not in EXTENSIONS or (model.operation == "speech") != mime.startswith("audio/"):
                raise UpstreamError("模型返回了无效的媒体类型")
            body = bytearray()
            for chunk in response.iter_bytes():
                if len(body) + len(chunk) > LIMIT:
                    raise UpstreamError("生成文件超过大小限制")
                body.extend(chunk)
            if not body:
                raise UpstreamError("模型返回了空文件")
    return body, mime


def claim(scope, model, values, purpose, owner):
    request_id = text(values, "requestId", required=True, limit=128)
    data = parameters(values, model.operation)
    pk = digest([purpose, scope.uid, scope.space_id, owner, request_id])
    fingerprint = digest([model.pk, data])
    job, created = ModelGeneration.objects.get_or_create(
        pk=pk,
        defaults={
            "model_id": model.pk,
            "uid": scope.uid,
            "space_id": scope.space_id,
            "purpose": purpose,
            "operation": model.operation,
            "input_hash": fingerprint,
        },
    )
    if fingerprint != job.input_hash:
        raise ValidationError("请求标识已用于其他内容")
    return job, created, data


def result(job):
    status = job.status
    if job.purpose == "trial" and job.created_at < timezone.now() - TRIAL_LIFETIME:
        status = "expired"
    if status == "running" and job.created_at < timezone.now() - timedelta(minutes=5):
        status = "unknown"
    resumable = job.purpose == "trial" and status == "unknown" and job.status == "running"
    return {
        "id": job.pk,
        "operation": job.operation,
        "status": status,
        **({"canResume": True} if resumable else {}),
        "files": [] if status == "expired" else job.files,
        "message": {
            "failed": "服务拒绝生成请求，请检查模型参数",
            "output_failed": (
                "模型已响应，但返回的文件无法读取。请检查服务是否返回有效的图片或音频。"
            ),
            "archive_failed": "模型已生成，但产物归档失败",
            "cancelled": "生成已取消",
            "expired": "试用文件已过期",
            "unknown": (
                "服务仍未确认本次生成，可以继续等待。"
                if resumable
                else "生成服务未能确认上游结果，已停止查询。重新生成可能再次计费。"
            ),
        }.get(status, ""),
    }


def finish(job, model, data, store, *, fail=None):
    key = None
    received = False
    try:
        body, mime = invoke(model, data)
        received = True
        name = ("image" if job.operation == "image" else "speech") + "." + EXTENSIONS[mime]
        for attempt in range(2):
            try:
                with transaction.atomic():
                    # The callback assigns a unique private key, and never returns a model URL.
                    key, file = store(job, name, body, mime)
                    job.files = [file]
                    job.object_key = key
                    job.status = "completed"
                    job.save(update_fields=["status", "files", "object_key"])
                    Model.objects.filter(pk=model.pk, update_time=model.update_time).update(
                        verified_at=timezone.now()
                    )
                break
            except (OperationalError, ResourceServiceError):
                if attempt:
                    raise
                logger.info("Retrying artifact archive id=%s", job.pk)
    except Exception as exc:
        if isinstance(exc, (PermissionDenied, ValidationError, Http404)):
            job.status = "cancelled"
        elif received:
            job.status = "archive_failed"
        elif isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code < 500:
            job.status = "output_failed" if exc.response.status_code == 424 else "failed"
        else:
            job.status = "unknown"
        job.files = []
        with transaction.atomic():
            job.save(update_fields=["status"])
            if fail:
                fail(job.status)
        if key:
            try:
                storage.remove(key, settings.SKILL_SANDBOX_ARTIFACT_BUCKET)
            except ResourceServiceError:
                logger.warning("Generation object cleanup failed id=%s", job.pk)
        logger.warning(
            "Generation failed id=%s operation=%s error=%s",
            job.pk,
            job.operation,
            type(exc).__name__,
        )
    return result(job)


def write_media(key, body, mime):
    try:
        storage.put(key, io.BytesIO(body), len(body), mime, settings.SKILL_SANDBOX_ARTIFACT_BUCKET)
    except ResourceServiceError:
        # A lost acknowledgement can leave a complete object behind.
        try:
            storage.remove(key, settings.SKILL_SANDBOX_ARTIFACT_BUCKET)
        except ResourceServiceError:
            logger.warning("Could not verify removal of uncommitted generation object")
        raise


def trial_file(job, name, body, mime):
    key = f"model-trials/{job.pk}/{name}"
    write_media(key, body, mime)
    url = f"/console-api/api/model/{job.model_id}/generations/{job.pk}/file"
    return key, {
        "id": job.pk,
        "name": name,
        "contentType": mime,
        "size": len(body),
        "downloadUrl": url,
    }


@api_endpoint(["POST"])
@upstream_errors
def trial(request, pk):
    model, scope = owned(request, Model, pk, READ)
    model = generation_model(scope, model.pk, model.operation)
    job, fresh, data = claim(scope, model, request.payload, "trial", pk)
    outcome = finish(job, model, data, trial_file) if fresh else result(job)
    model.refresh_from_db(fields=["verified_at"])
    return {**outcome, "modelVerified": bool(model.verified_at)}


@api_endpoint(["GET"])
@upstream_errors
def trial_status(request, pk, request_id):
    model, scope = owned(request, Model, pk, READ)
    job = ModelGeneration.objects.filter(
        pk=digest(["trial", scope.uid, scope.space_id, pk, request_id]),
        model_id=pk,
        purpose="trial",
        uid=scope.uid,
        space_id=scope.space_id,
    ).first()
    outcome = result(job) if job else {"status": "not_found", "files": []}
    return {**outcome, "modelVerified": bool(model.verified_at)}


@api_endpoint(["GET"])
@upstream_errors
def trial_download(request, pk, job_id):
    _, scope = owned(request, Model, pk, READ)
    job = ModelGeneration.objects.filter(
        pk=job_id,
        model_id=pk,
        purpose="trial",
        uid=scope.uid,
        space_id=scope.space_id,
        status="completed",
    ).first()
    if (
        not job
        or not job.files
        or not job.object_key
        or job.created_at < timezone.now() - TRIAL_LIFETIME
    ):
        raise Http404
    try:
        body = storage.read(job.object_key, settings.SKILL_SANDBOX_ARTIFACT_BUCKET, limit=LIMIT)
    except ResourceServiceError:
        raise UpstreamError("读取生成文件失败") from None
    file = job.files[0]
    response = FileResponse(
        io.BytesIO(body), filename=file["name"], content_type=file["contentType"]
    )
    response["Cache-Control"] = "private, no-store"
    response["X-Content-Type-Options"] = "nosniff"
    return response


@api_endpoint(["POST"])
@upstream_errors
def agent_turn(request, agent_id, session_id, *, super_agent=False):
    from astron_console.agents import (
        conversations,
        definitions,
        super_conversations,
        super_definitions,
    )
    from astron_console.agents.models import AgentState, AgentVersion

    get_session = super_conversations.owned_session if super_agent else conversations.get_session
    agent, scope, session = get_session(request, agent_id, session_id)
    if session.kind == "debug":
        if not super_agent:
            definitions.get_agent(request, agent_id, definitions.WRITE)
        config = (
            super_definitions.config_for(agent) if super_agent else definitions.definition(agent)
        )
        version_id = None
    else:
        version_id = (
            AgentState.objects.filter(agent_id=agent.pk)
            .values_list("current_version_id", flat=True)
            .first()
        )
        version = AgentVersion.objects.filter(agent_id=agent.pk, pk=version_id).first()
        if not version:
            raise ValidationError("请先发布 Agent")
        config = version.definition
    return generate_turn(
        scope, scope, session, config, version_id, request.payload, super_agent=super_agent
    )


def current_operations(state):
    from astron_console.agents.models import AgentVersion

    if not state or not state.current_version_id:
        return []
    config = (
        AgentVersion.objects.filter(pk=state.current_version_id, agent_id=state.agent_id)
        .values_list("definition", flat=True)
        .first()
    )
    return list((config or {}).get("generationModels", {}))


def agent_artifact(record, run, name, body, mime, *, published=False, super_agent=False):
    from astron_console.agents.conversation_models import AgentFile, AgentRun
    from astron_console.agents.files import file_data
    from astron_console.publishing.public_files import file_data as published_file_data

    if (
        not AgentRun.objects.select_for_update()
        .filter(pk=run.pk, cancel_requested=False, status="running", session__deleted=False)
        .exists()
    ):
        raise ValidationError("生成已取消")
    session = run.session
    file = AgentFile.objects.create(
        pk=record.pk,
        agent_id=session.agent_id,
        uid=session.uid,
        space_id=session.space_id,
        name=name,
        size=len(body),
        bucket=settings.SKILL_SANDBOX_ARTIFACT_BUCKET,
        object_key=f"agent-files/{session.agent_id}/{record.pk}/{name}",
        content_type=mime,
        direction="output",
        run_id=run.pk,
    )
    descriptor = (
        published_file_data(file) if published else file_data(file, super_agent=super_agent)
    )
    write_media(file.object_key, body, mime)
    return file.object_key, descriptor


def generate_turn(
    resource_scope,
    caller_scope,
    session,
    config,
    version_id,
    values,
    *,
    super_agent=False,
    publication=None,
    share_id=None,
):
    from astron_console.agents import conversations
    from astron_console.agents.conversation_models import AgentRun, AgentSession
    from astron_console.publishing.public_runtime import new_grant
    from astron_console.publishing.runtime_authorization import check_grant

    kind = values.get("operation")
    if (
        not isinstance(kind, str)
        or kind not in PATHS
        or kind not in config.get("generationModels", {})
    ):
        raise ValidationError("请先在 Agent 中绑定相应用途的生成模型")
    model = generation_model(resource_scope, config["generationModels"][kind], kind)
    with transaction.atomic():
        if publication:
            session = published_session(publication, caller_scope, session, share_id)
        else:
            session = AgentSession.objects.select_for_update().get(pk=session.pk, deleted=False)
        job, fresh, data = claim(caller_scope, model, values, "agent", session.pk)
        identity = {"runId": job.pk, "sessionId": session.pk}
        if not fresh:
            return {**result(job), **identity}
        conversations.recover_interrupted(session)
        if session.active_run_id:
            raise ValidationError("当前会话仍在生成")
        run = AgentRun.objects.create(
            pk=job.pk,
            session=session,
            question=data["input"],
            version_id=version_id,
            definition=config,
        )
        grant = None
        if publication:
            grant = new_grant(
                publication,
                run.pk,
                run.pk,
                caller_scope.uid,
                kind="console",
                session_id=session.pk,
                caller_space_id=caller_scope.space_id,
                share_id=share_id,
            )
            check_grant(grant)
        session.active_run_id = run.pk
        if session.title == "新会话":
            session.title = data["input"][:80]
        session.save(update_fields=["active_run_id", "title", "update_time"])

    def finalize(status):
        answer = (
            ("已生成图片" if kind == "image" else "已生成语音") if status == "completed" else ""
        )
        AgentRun.objects.filter(pk=run.pk, status="running").update(
            status=status, answer=answer, finished_at=timezone.now(), update_time=timezone.now()
        )
        AgentSession.objects.filter(pk=session.pk, active_run_id=run.pk).update(active_run_id=None)

    def store(record, name, body, mime):
        if grant:
            check_grant(grant)
        key, file = agent_artifact(
            record, run, name, body, mime, published=bool(grant), super_agent=super_agent
        )
        finalize("completed")
        return key, file

    return {
        **finish(
            job,
            model,
            data,
            store,
            fail=lambda state: finalize("cancelled" if state == "cancelled" else "failed"),
        ),
        **identity,
    }


@api_endpoint(["POST"])
@upstream_errors
def published_turn(request, bot_id):
    from astron_console.publishing.public_runtime import browser_publication
    from astron_console.publishing.services import candidate_scope
    from astron_console.spaces.permissions import resolve_scope

    publication, share_id = browser_publication(request, bot_id)
    candidate = publication.candidate
    if candidate.resource_kind == "workflow":
        raise ValidationError("工作流请使用生成节点")
    caller = resolve_scope(request)
    values = request.payload
    request_id = text(values, "requestId", required=True, limit=128)
    session_id = text(values, "sessionId", limit=96) or digest(
        [publication.pk, caller.uid, caller.space_id, share_id, request_id]
    )
    return generate_turn(
        candidate_scope(candidate),
        caller,
        session_id,
        candidate.definition,
        candidate.version_id,
        values,
        publication=publication,
        share_id=share_id,
    )


def published_session(publication, caller, session_id, share_id):
    from astron_console.agents.conversation_models import AgentSession
    from astron_console.publishing.models import Publication, PublicRunGrant

    Publication.objects.select_for_update().get(pk=publication.pk)
    session = AgentSession.objects.select_for_update().filter(pk=session_id).first()
    if session:
        if (
            session.deleted
            or session.kind != "published"
            or not PublicRunGrant.objects.filter(
                publication=publication,
                candidate=publication.candidate,
                session_id=session_id,
                caller_uid=caller.uid,
                caller_space_id=caller.space_id,
                share_id=share_id,
                identity_kind="console",
            ).exists()
        ):
            raise PermissionDenied
    else:
        session = AgentSession.objects.create(
            pk=session_id,
            agent_id=publication.bot_id,
            uid=caller.uid,
            space_id=caller.space_id,
            kind="published",
        )
    return session


def purge_expired_trials():
    expired = ModelGeneration.objects.filter(
        purpose="trial", created_at__lt=timezone.now() - TRIAL_LIFETIME
    ).exclude(object_key="")
    for pk in expired.order_by("created_at").values_list("pk", flat=True)[:100]:
        with transaction.atomic():
            job = expired.select_for_update().filter(pk=pk).first()
            if job:
                try:
                    storage.remove(job.object_key, settings.SKILL_SANDBOX_ARTIFACT_BUCKET)
                except ResourceServiceError:
                    logger.warning("Expired trial cleanup failed id=%s", pk)
                    continue
                job.status, job.object_key, job.files = "expired", "", []
                job.save(update_fields=["status", "object_key", "files"])
