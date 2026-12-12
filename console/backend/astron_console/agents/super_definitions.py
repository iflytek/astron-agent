"""Space-scoped Super Agent drafts and member selection."""

import logging

from django.conf import settings
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.http import Http404
from django.utils import timezone

from astron_console.http import api_endpoint, error_response
from astron_console.publishing.models import Approval, Publication
from astron_console.resources.clients import normalize_provider
from astron_console.resources.common import page, scope_for, text
from astron_console.resources.generation import current_operations
from astron_console.resources.models import Model
from astron_console.spaces.permissions import (
    identifier,
    permits,
    require_resource_access,
    require_space_permission,
    scope_queryset,
)

from .conversation_models import AgentRun
from .definitions import CREATE, DELETE, LIST, READ, WRITE, get_scoped_agent, resolve_version
from .models import Agent, AgentState
from .resource_resolution import resolve_resources, scoped, select

SUPER_AGENT_VERSION = 5
MAX_MEMBERS = 20
DEFAULT_MEMBER_TIMEOUT_SECONDS = 120
MODEL_READ = "ModelController_list_POST"
logger = logging.getLogger(__name__)


def get_scoped_super_agent(scope, agent_id, permission=READ, *, lock=False):
    query = Agent.objects.select_for_update() if lock else Agent.objects
    agent = query.filter(pk=agent_id, version=SUPER_AGENT_VERSION, is_delete=0).first()
    if agent is None:
        raise Http404
    require_resource_access(
        scope, owner_uid=agent.uid, space_id=agent.space_id, permission_key=permission
    )
    return agent


def get_super_agent(request, agent_id, permission=READ, *, lock=False):
    scope = scope_for(request, permission)
    return get_scoped_super_agent(scope, agent_id, permission, lock=lock), scope


def config_for(agent):
    state = AgentState.objects.filter(agent_id=agent.pk).first()
    return state.config if state else {"members": []}


def can(scope, permission):
    return scope.space_id is None or permits(
        require_space_permission, scope.uid, scope.space_id, permission
    )


def model_query(scope):
    return scoped(Model.objects.filter(operation="chat", is_deleted=False), scope, MODEL_READ)


def model_availability(model):
    if not model.enable or not model.credentials_ready or not model.url:
        return "模型未启用或配置不完整"
    try:
        normalize_provider(model.provider)
    except ValidationError:
        return "模型协议暂不支持"
    return ""


def model_unavailability(scope, model_id):
    if not model_id:
        return "请选择路由模型"
    try:
        return model_availability(select(model_query(scope), model_id))
    except PermissionDenied:
        return "原模型已移除或无权使用，请重新选择模型"


def member_data(agent, scope):
    reason = ""
    try:
        current = resolve_version(scope, agent.pk)["definition"]
        resolve_resources(scope, current, runtime=False, check_ready=True)
    except ValidationError as exc:
        reason = exc.messages[0]
    except (PermissionDenied, Http404):
        reason = "Agent 的资源不可用"
    return {
        "agentId": agent.pk,
        "name": agent.bot_name or f"Agent {agent.pk}",
        "description": agent.bot_desc or "",
        "available": not reason,
        "unavailableReason": reason,
    }


def current_member(scope, reference):
    member_id = reference["agentId"]
    try:
        member = member_data(get_scoped_agent(scope, member_id), scope)
    except (PermissionDenied, Http404):
        member = {
            "agentId": member_id,
            "name": f"Agent {member_id}",
            "description": "",
            "available": False,
            "unavailableReason": "Agent 已删除或当前空间无权访问",
        }
    return {
        **member,
        "responsibility": reference["responsibility"],
        "timeoutSeconds": reference.get("timeoutSeconds"),
    }


def agent_data(agent, scope):
    from .media import agent_capabilities

    state = AgentState.objects.filter(agent_id=agent.pk).first()
    references = state.config.get("members", []) if state else []
    members = [current_member(scope, reference) for reference in references]
    model_reason = model_unavailability(scope, agent.model_id)
    bindings = state.config.get("generationModels", {}) if state else {}
    ready = not model_reason and (
        bool(bindings)
        or any(member["available"] and member["responsibility"] for member in members)
    )
    can_edit = can(scope, WRITE)
    return {
        "id": agent.pk,
        "name": agent.bot_name or "",
        "description": agent.bot_desc or "",
        "modelId": agent.model_id,
        "generationModels": bindings,
        "modelUnavailableReason": model_reason,
        "members": members,
        "timeoutSeconds": state.config.get("timeoutSeconds") if state else None,
        "timeoutDefaults": {
            "runSeconds": settings.AGENT_TIMEOUT_SECONDS,
            "memberSeconds": DEFAULT_MEMBER_TIMEOUT_SECONDS,
        },
        "revision": state.revision if state else 1,
        "currentVersionId": state.current_version_id if state else None,
        "currentGenerationOperations": current_operations(state),
        **agent_capabilities(scope, {"modelId": agent.model_id, "members": references}, state),
        "chatReady": bool(state and state.current_version_id is not None),
        "ready": ready,
        "canEdit": can_edit,
        "canDelete": can(scope, DELETE),
        "canPublish": bool(
            ready
            and can_edit
            and all(member["available"] and member["responsibility"] for member in members)
        ),
    }


def configured_timeout(value, label):
    if value is not None and (type(value) is not int or value < 1):
        raise ValidationError(f"{label}须为正整数")
    return value


def configured_members(scope, values, previous):
    if not isinstance(values, list) or len(values) > MAX_MEMBERS:
        raise ValidationError(f"最多可以配置 {MAX_MEMBERS} 个成员 Agent")
    previous_by_id = {member["agentId"]: member for member in previous}
    members = {}
    for value in values:
        if not isinstance(value, dict) or set(value) - {
            "agentId",
            "responsibility",
            "timeoutSeconds",
        }:
            raise ValidationError("成员 Agent 格式无效")
        member_id = identifier(value.get("agentId"), required=True)
        if member_id in members:
            raise ValidationError("同一个成员 Agent 只能添加一次")
        if member_id not in previous_by_id:
            try:
                agent = get_scoped_agent(scope, member_id)
            except Http404:
                raise ValidationError("只能添加当前空间已有的普通 Agent") from None
            if not member_data(agent, scope)["available"]:
                raise ValidationError("所选 Agent 尚不可用，请检查模型和资源配置")
        members[member_id] = {
            "agentId": member_id,
            "responsibility": text(value, "responsibility", limit=2000),
        }
        timeout = configured_timeout(
            value.get("timeoutSeconds", previous_by_id.get(member_id, {}).get("timeoutSeconds")),
            "成员执行时限",
        )
        if timeout is not None:
            members[member_id]["timeoutSeconds"] = timeout
    return list(members.values())


def save_config(agent, scope, payload, state, *, creating=False):
    if set(payload) - {
        "name",
        "description",
        "modelId",
        "members",
        "revision",
        "timeoutSeconds",
        "generationModels",
    }:
        raise ValidationError("包含不支持的 Super Agent 配置字段")
    if not creating:
        revision = identifier(payload.get("revision"), required=True)
        if revision != state.revision:
            return error_response("Super Agent 已被修改，请重新读取配置后再次保存", 409)
        state.revision += 1
    if creating or "name" in payload:
        agent.bot_name = text(payload, "name", required=True, limit=48)
    if creating or "description" in payload:
        agent.bot_desc = text(payload, "description", limit=255)
    if "modelId" in payload:
        model_id = identifier(payload["modelId"])
        if model_id is not None and model_id != agent.model_id:
            reason = model_availability(select(model_query(scope), model_id))
            if reason:
                raise ValidationError(reason)
        agent.model_id = model_id
    if "generationModels" in payload:
        from astron_console.resources.generation import generation_bindings

        state.config["generationModels"] = generation_bindings(scope, payload["generationModels"])
    if "members" in payload:
        members = configured_members(scope, payload["members"], state.config.get("members", []))
        state.config = {**state.config, "members": members}
    if "timeoutSeconds" in payload:
        timeout = configured_timeout(payload["timeoutSeconds"], "整轮执行时限")
        if timeout is None:
            state.config.pop("timeoutSeconds", None)
        else:
            state.config["timeoutSeconds"] = timeout
    agent.update_time = timezone.now()
    agent.save(update_fields=["bot_name", "bot_desc", "model_id", "update_time"])
    state.save(update_fields=["config", "revision"])
    logger.info("Super Agent configuration saved agent_id=%s revision=%s", agent.pk, state.revision)
    return agent_data(agent, scope)


@api_endpoint(["GET", "POST"])
@transaction.atomic
def collection(request):
    if request.method == "POST":
        scope = scope_for(request, CREATE)
        agent = Agent.objects.create(
            uid=scope.uid, space_id=scope.space_id, version=SUPER_AGENT_VERSION
        )
        state = AgentState.objects.create(agent_id=agent.pk, config={"members": []})
        return save_config(agent, scope, request.payload, state, creating=True)
    scope = scope_for(request, LIST)
    query = scope_queryset(Agent.objects.filter(version=SUPER_AGENT_VERSION, is_delete=0), scope)
    if name := text(request.GET, "name", limit=255):
        query = query.filter(bot_name__icontains=name)
    return {
        **page(
            query.order_by("-update_time", "-id"), request.GET, lambda row: agent_data(row, scope)
        ),
        "canCreate": can(scope, CREATE),
    }


@api_endpoint(["GET", "PUT", "DELETE"])
@transaction.atomic
def item(request, agent_id):
    permission = {"GET": READ, "PUT": WRITE, "DELETE": DELETE}[request.method]
    agent, scope = get_super_agent(request, agent_id, permission, lock=request.method != "GET")
    if request.method == "GET":
        return agent_data(agent, scope)
    if request.method == "PUT":
        state, _ = AgentState.objects.get_or_create(
            agent_id=agent.pk, defaults={"config": {"members": []}}
        )
        return save_config(agent, scope, request.payload, state)
    if (
        Publication.objects.filter(bot_id=agent.pk, active=True).exists()
        or Approval.objects.filter(
            resource_type="BOT", resource_id=str(agent.pk), approval_status="PENDING", deleted=0
        ).exists()
    ):
        raise ValidationError("请先下架已发布的渠道并撤回待审批申请")
    AgentRun.objects.filter(session__agent_id=agent.pk, status="running").update(
        cancel_requested=True
    )
    agent.is_delete = 1
    agent.update_time = timezone.now()
    agent.save(update_fields=["is_delete", "update_time"])
    logger.info("Super Agent deleted agent_id=%s", agent.pk)
    return {"deleted": True}


@api_endpoint(["GET"])
def candidates(request):
    scope = scope_for(request, READ)
    query = scope_queryset(Agent.objects.filter(version=1, is_delete=0), scope)
    if name := text(request.GET, "name", limit=255):
        query = query.filter(bot_name__icontains=name)
    return page(
        query.order_by("-update_time", "-id"), request.GET, lambda row: member_data(row, scope)
    )


@api_endpoint(["GET"])
def models(request):
    scope = scope_for(request, READ)
    return [
        {"id": model.pk, "name": model.name or str(model.pk)}
        for model in model_query(scope).order_by("name", "id")
        if not model_availability(model)
    ]
