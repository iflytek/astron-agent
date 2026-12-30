"""Execute Console-owned immutable run graphs with the existing DAG engine."""

from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field, SecretStr, ValidationError
from starlette.responses import JSONResponse, Response

from workflow.cache.event_registry import Event, EventRegistry
from workflow.consts.app_audit import AppAuditPolicy
from workflow.domain.entities.chat import ChatVo
from workflow.domain.entities.response import Resp, Streaming
from workflow.engine.dsl_engine import WorkflowEngineFactory
from workflow.engine.entities.workflow_dsl import WorkflowDSL
from workflow.exception.e import CustomException
from workflow.exception.errors.err_code import CodeEnum
from workflow.extensions.fastapi.middleware.auth import (
    require_workflow_internal_api_key,
)
from workflow.extensions.middleware.database.utils import session_getter
from workflow.extensions.otlp.trace.span import Span
from workflow.infra.console_runtime import control, validate_context
from workflow.service import app_service, chat_service

router = APIRouter(
    prefix="/console", dependencies=[Depends(require_workflow_internal_api_key)]
)


class ConsoleRun(BaseModel):
    protocol: dict
    chat: ChatVo


class ConsoleCancel(BaseModel):
    run_id: str = Field(min_length=1)
    root_id: str = Field(min_length=1)


async def _bind_database_identity(nodes: list[dict], app_id: str, span: Span) -> None:
    """Resolve the caller's platform key only for this internal request's database nodes."""
    database_nodes = [
        n
        for n in nodes
        if isinstance(n, dict) and str(n.get("id")).startswith("database::")
    ]
    if not database_nodes:
        return
    if not app_id:
        raise HTTPException(status_code=400, detail="Missing application identity")
    with session_getter(auto_commit=False) as session:
        app = await app_service.get_info(app_id, session, span)
        if not app.api_key:
            raise HTTPException(
                status_code=503, detail="Database service identity unavailable"
            )
        for node in database_nodes:
            node["data"].setdefault("nodeParam", {}).update(
                appId=app_id, apiKey=SecretStr(app.api_key)
            )


@router.post("/run")
async def run(
    request: ConsoleRun, x_consumer_username: Annotated[str, Header()]
) -> Response:
    context = validate_context(request.chat.ext.get("console_context"))
    await control(context)
    span = Span(
        app_id=x_consumer_username, uid=request.chat.uid, chat_id=request.chat.chat_id
    )
    await _bind_database_identity(
        request.protocol.get("data", {}).get("nodes", []), x_consumer_username, span
    )
    # Use the durable run ID as event ID, enabling stop before the first SSE frame.
    event = Event(
        event_id=context["run_id"],
        app_id=x_consumer_username,
        uid=request.chat.uid,
        flow_id=request.chat.flow_id,
        chat_id=request.chat.chat_id,
        console_run_id=context["run_id"],
        console_root_id=context["root_id"],
        timeout=1800,
    )
    EventRegistry.init_event(event)
    stream = await chat_service.event_stream(
        x_consumer_username,
        event.event_id,
        request.protocol,
        datetime.now(timezone.utc),
        request.chat,
        False,
        AppAuditPolicy.DEFAULT,
        span,
        model_flow_id=request.chat.flow_id,
    )
    return await Streaming.send(stream)


@router.post("/events/{event_id}/cancel")
async def cancel(event_id: str, request: ConsoleCancel) -> JSONResponse:
    try:
        event = EventRegistry.get_event(event_id)
    except CustomException as exc:
        if exc.code != CodeEnum.EVENT_REGISTRY_NOT_FOUND_ERROR.code:
            raise
        # An already-finished event has nothing left to cancel. The durable
        # Console root still prevents any subsequent nested work.
        return Resp.success({"cancelled": True})
    if (
        event.console_run_id != request.run_id
        or event.console_root_id != request.root_id
    ):
        raise HTTPException(status_code=403, detail="Execution context mismatch")
    EventRegistry.request_cancel(event_id)
    return Resp.success({"cancelled": True})


class ConsoleProtocol(BaseModel):
    protocol: dict


@router.post("/validate")
async def validate(
    request: ConsoleProtocol, x_consumer_username: Annotated[str, Header()] = ""
) -> JSONResponse:
    try:
        data = request.protocol.get("data", {})
        span = Span(app_id=x_consumer_username)
        await _bind_database_identity(data.get("nodes", []), x_consumer_username, span)
        dsl = WorkflowDSL.model_validate(data)
        WorkflowEngineFactory.create_engine(dsl, span)
    except (
        ValidationError,
        CustomException,
        KeyError,
        TypeError,
        AttributeError,
        ValueError,
    ):
        # Validation detail may contain persisted configuration; do not echo the graph.
        return Resp.error(400, "Invalid workflow protocol", data={"valid": False})
    return Resp.success({"valid": True})


@router.post("/node/{node_id}")
async def node(
    node_id: str, request: ConsoleRun, x_consumer_username: Annotated[str, Header()]
) -> JSONResponse:
    from copy import deepcopy

    from workflow.service import flow_service

    context = validate_context(request.chat.ext.get("console_context"))
    await control(context)
    selected = next(
        (
            deepcopy(item)
            for item in request.protocol.get("data", {}).get("nodes", [])
            if item.get("id") == node_id
        ),
        None,
    )
    if selected is None:
        return Resp.error(404, "Node not found")
    for item in selected.get("data", {}).get("inputs", []):
        if item.get("name") in request.chat.parameters:
            item["schema"]["value"] = {
                "type": "literal",
                "content": request.chat.parameters[item["name"]],
            }
    span = Span(
        app_id=x_consumer_username, uid=request.chat.uid, chat_id=request.chat.chat_id
    )
    try:
        await _bind_database_identity([selected], x_consumer_username, span)
        result = await flow_service.node_debug(
            WorkflowDSL.model_validate({"nodes": [selected], "edges": []}),
            request.chat.flow_id,
            request.chat.uid,
            span,
            console_context=context,
        )
    except CustomException as exc:
        return Resp.error(exc.code, exc.message)
    return Resp.success(result.model_dump())
