"""Authenticated release management and safe market projections."""

import secrets
from collections import defaultdict
from datetime import timedelta

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import models, transaction
from django.http import Http404
from django.utils import timezone
from django.views.decorators.cache import never_cache

from astron_console.accounts.deployment import public_origin
from astron_console.agents.definitions import LIST as AGENT_LIST
from astron_console.agents.models import Agent, AgentFavorite, AgentRun, AgentState, AgentVersion
from astron_console.agents.super_definitions import (
    SUPER_AGENT_VERSION,
    current_member,
)
from astron_console.http import api_endpoint, error_response
from astron_console.resources.common import number, serialize, text, upstream_errors
from astron_console.spaces.permissions import (
    permits,
    require_space_permission,
    resolve_scope,
    scope_queryset,
)
from astron_console.workflows.management_views import LIST as WORKFLOW_LIST
from astron_console.workflows.models import Workflow, WorkflowRun, WorkflowVersion
from astron_console.workflows.protocol import schema as workflow_schema

from . import api_access, services, super_release, tenant
from .current_versions import activate_approval, current_version_id
from .models import (
    App,
    Approval,
    BotType,
    ConversationStats,
    LegacyMarket,
    Publication,
    ShareRecord,
    WorkflowBot,
)

AGENT_TYPES = (1, SUPER_AGENT_VERSION)


def paginated(query, payload, serializer):
    current = number(payload.get("page", payload.get("current")), 1)
    size = number(payload.get("size", payload.get("pageSize")), 20, 100)
    total = query.count()
    records = [serializer(row) for row in query[(current - 1) * size : current * size]]
    return {
        "records": records,
        "pageData": records,
        "page": current,
        "current": current,
        "size": size,
        "total": total,
        "totalCount": total,
        "totalPages": (total + size - 1) // size,
        "pages": (total + size - 1) // size,
        "hasNext": current * size < total,
        "hasPrevious": current > 1,
    }


def projection(publication, uid=None):
    candidate = publication.candidate
    config = candidate.definition
    return {
        "botId": candidate.bot_id,
        "id": candidate.bot_id,
        "botName": config.get("botName", ""),
        "agentName": config.get("botName", ""),
        "botDesc": config.get("botDesc", ""),
        "agentDesc": config.get("botDesc", ""),
        "avatar": config.get("avatar", ""),
        "botType": (
            config.get("workflowCategory")
            if candidate.resource_kind == "workflow"
            else config.get("botType", 1)
        ),
        "version": {"agent": 1, super_release.SUPER_AGENT_KIND: SUPER_AGENT_VERSION}.get(
            candidate.resource_kind, 3
        ),
        "resourceKind": candidate.resource_kind,
        "versionId": candidate.version_id,
        "publicationId": publication.pk,
        "prologue": config.get("prologue", ""),
        "isFavorite": bool(
            uid and AgentFavorite.objects.filter(uid=uid, bot_id=candidate.bot_id).exists()
        ),
    }


def publication_data(row, *, details):
    config = row.candidate.definition
    result = {
        "id": row.pk,
        "channel": row.channel,
        "versionId": row.candidate.version_id,
        "targetId": row.target_id,
        "updatedTime": row.update_time,
        "hasFrozenDependencies": "executionSnapshots" in config or "memberAccess" in config,
    }
    if details and row.candidate.resource_kind == super_release.SUPER_AGENT_KIND:
        try:
            publisher = services.candidate_scope(row.candidate)
        except (PermissionDenied, Http404):
            result["memberStatus"] = [
                {
                    **reference,
                    "name": f"Agent {reference['agentId']}",
                    "available": False,
                    "unavailableReason": "发布者无权访问此空间",
                }
                for reference in config["members"]
            ]
        else:
            result["memberStatus"] = super_release.member_status(publisher, config)
    return result


def bot_data(bot, scope, *, details=False, draft_state=None):
    publications = list(
        Publication.objects.filter(bot_id=bot.pk, active=True)
        .exclude(channel="API", target_id__gt="")
        .select_related("candidate")
    )
    legacy = LegacyMarket.objects.filter(bot_id=bot.pk, is_delete=0).first()
    from .models import LegacyPublicationIssue

    issues = list(
        LegacyPublicationIssue.objects.filter(bot_id=bot.pk, resolved=False).values(
            "source", "reason"
        )
    )
    workflow = None
    if bot.version not in AGENT_TYPES:
        binding = WorkflowBot.objects.filter(bot_id=bot.pk).first()
        workflow = scope_queryset(
            Workflow.objects.filter(
                flow_id=binding.flow_id if binding else bot.maas_bot_id, deleted=False
            ),
            scope,
        ).first()
        if workflow is not None and not any(row.channel == "API" for row in publications):
            channel = (
                api_access.for_bot(api_access.channels(), bot).select_related("candidate").first()
            )
            if channel is not None:
                publications.append(channel)
    approvals = Approval.objects.filter(
        resource_id=str(bot.pk), space_id=bot.space_id, deleted=0, approval_status="PENDING"
    )
    if scope.space_id is None or services.requires_approval(scope):
        approvals = approvals.filter(requester_uid=scope.uid)
    resource_kind = {1: "agent", SUPER_AGENT_VERSION: super_release.SUPER_AGENT_KIND}.get(
        bot.version, "workflow"
    )
    result = {
        "legacyPublicationIssues": issues,
        "botId": bot.pk,
        "botName": workflow.name if workflow else bot.bot_name,
        "botDesc": workflow.description if workflow else bot.bot_desc,
        "resourceKind": resource_kind,
        "resourceId": workflow.flow_id if workflow else str(bot.pk),
        "workflowId": workflow.pk if workflow else None,
        "avatar": workflow.avatar_icon if workflow else bot.avatar,
        "version": bot.version,
        "botType": bot.bot_type,
        "botStatus": 1 if publications else 0,
        "currentVersionId": workflow.current_version_id if workflow else current_version_id(bot),
        "publishChannels": [row.channel for row in publications],
        "publications": [publication_data(row, details=details) for row in publications],
        "pendingApprovals": list(approvals.values("id", "publish_type", "target_id")),
        "legacyPublicationNeedsReview": bool(legacy and legacy.bot_status and not publications),
    }
    if bot.version == SUPER_AGENT_VERSION and details:
        config = draft_state.config if draft_state else {}
        result["revision"] = draft_state.revision if draft_state else 1
        result["members"] = [
            current_member(scope, reference) for reference in config.get("members", [])
        ]
    return result


@api_endpoint(["GET"])
def bots(request, bot_id=None):
    scope = resolve_scope(request)
    if bot_id is not None:
        bot = services.get_bot(scope, bot_id)
        draft_state = None
        if bot.version == SUPER_AGENT_VERSION:
            with transaction.atomic():
                bot = services.get_bot(scope, bot_id, lock=True)
                draft_state = AgentState.objects.filter(agent_id=bot.pk).first()
        return bot_data(bot, scope, details=True, draft_state=draft_state)
    can_list_agents = can_list_workflows = True
    if scope.space_id:
        can_list_agents = permits(require_space_permission, scope.uid, scope.space_id, AGENT_LIST)
        can_list_workflows = permits(
            require_space_permission, scope.uid, scope.space_id, WORKFLOW_LIST
        )
        if not (can_list_agents or can_list_workflows):
            raise PermissionDenied
    query = scope_queryset(Agent.objects.filter(is_delete=0), scope)
    if not can_list_agents:
        query = query.exclude(version__in=AGENT_TYPES)
    if not can_list_workflows:
        query = query.filter(version__in=AGENT_TYPES)
    search = request.GET.get("search") or request.GET.get("name")
    kind = request.GET.get("resourceKind")
    if request.GET.get("includeWorkflows") == "true":
        # Read-only union: opening the catalog must not create workflow bindings.
        agents = query.filter(version__in=AGENT_TYPES)
        workflows = scope_queryset(Workflow.objects.filter(deleted=False), scope)
        if search:
            agents = agents.filter(bot_name__icontains=search)
            workflows = workflows.filter(name__icontains=search)
        if kind in {"agent", super_release.SUPER_AGENT_KIND} or not can_list_workflows:
            workflows = workflows.none()
        if kind == "workflow":
            agents = agents.none()
        elif kind == "agent":
            agents = agents.filter(version=1)
        elif kind == super_release.SUPER_AGENT_KIND:
            agents = agents.filter(version=SUPER_AGENT_VERSION)
        identities = (
            agents.annotate(
                resource_kind=models.Case(
                    models.When(
                        version=SUPER_AGENT_VERSION,
                        then=models.Value(super_release.SUPER_AGENT_KIND),
                    ),
                    default=models.Value("agent"),
                )
            )
            .values_list("id", "create_time", "resource_kind")
            .union(
                workflows.annotate(resource_kind=models.Value("workflow")).values_list(
                    "id", "create_time", "resource_kind"
                )
            )
            .order_by("-create_time", "-id")
        )

        def resource_data(identity):
            key, _, resource_kind = identity
            if resource_kind in {"agent", super_release.SUPER_AGENT_KIND}:
                return bot_data(agents.get(pk=key), scope)
            workflow = workflows.get(pk=key)
            binding = WorkflowBot.objects.filter(flow_id=workflow.flow_id).first()
            bot = (
                query.filter(pk=binding.bot_id).exclude(version__in=AGENT_TYPES).first()
                if binding
                else None
            )
            if bot:
                return bot_data(bot, scope)
            return {
                "botId": None,
                "botName": workflow.name,
                "botDesc": workflow.description,
                "resourceKind": "workflow",
                "resourceId": workflow.flow_id,
                "workflowId": workflow.pk,
                "currentVersionId": workflow.current_version_id,
                "avatar": workflow.avatar_icon or "",
                "publications": [],
                "pendingApprovals": [],
            }

        return paginated(identities, request.GET, resource_data)
    if kind == "agent":
        query = query.filter(version=1)
    elif kind == super_release.SUPER_AGENT_KIND:
        query = query.filter(version=SUPER_AGENT_VERSION)
    elif kind == "workflow":
        query = query.exclude(version__in=AGENT_TYPES)
    if search:
        query = query.filter(bot_name__icontains=search)
    return paginated(query.order_by("-id"), request.GET, lambda bot: bot_data(bot, scope))


@api_endpoint(["POST"])
def publish(request, bot_id):
    scope = resolve_scope(request)
    data = request.payload
    channel = str(data.get("publishType", "")).upper()
    if channel == "BOT_API":
        channel = "API"
    options = data.get("publishData") or {}
    if not isinstance(options, dict):
        raise ValidationError("发布参数无效")
    if channel == "WECHAT":
        raise ValidationError("请先完成微信授权绑定")
    action = data.get("action", "PUBLISH")
    if action == "OFFLINE":
        return services.offline(scope, bot_id, channel, options.get("appId", ""))
    if action != "PUBLISH":
        raise ValidationError("发布操作无效")
    initial_app_id = text(options, "initialAppId", limit=255)
    if channel == "API" and options.get("appId"):
        if initial_app_id:
            raise ValidationError("请选择一个发布应用")
        return api_access.change(scope, bot_id, text(options, "appId", required=True), "GRANT")
    try:
        return services.submit(
            scope,
            bot_id,
            channel,
            target_id=options.get("appId", ""),
            version_id=None if channel in {"MARKET", "API"} else options.get("versionId"),
            reason=options.get("reason", ""),
            expected_revision=options.get("expectedRevision"),
            initial_app_id=initial_app_id,
        )
    except services.DraftRevisionConflict as exc:
        return error_response(exc.messages[0], 409)


@api_endpoint(["GET"])
def prepare(request, bot_id):
    scope = resolve_scope(request)
    bot = services.get_bot(scope, bot_id)
    channel = request.GET.get("type", "MARKET").upper()
    if channel not in {"MARKET", "API", "INTERNAL"}:
        raise ValidationError("该渠道需要独立授权或尚不支持")
    if bot.version == SUPER_AGENT_VERSION:
        versions = AgentVersion.objects.none()
        serializer = None
    elif bot.version == 1:
        versions = AgentVersion.objects.filter(agent_id=bot.pk).order_by("-id")
        serializer = lambda row: {  # noqa: E731
            "id": row.pk,
            "name": f"版本 {row.pk}",
            "createdTime": row.create_time,
        }
    else:
        workflow = services.workflow_for_bot(scope, bot)
        versions = WorkflowVersion.objects.filter(
            flow_id=workflow.flow_id, is_deleted=0, deleted=1
        ).order_by("-id")
        serializer = lambda row: {  # noqa: E731
            "id": row.pk,
            "name": row.name or row.version_num,
            "createdTime": row.created_time,
        }
    return {
        "type": channel,
        "botId": bot.pk,
        "botName": bot.bot_name,
        "requiresApproval": services.requires_approval(scope),
        "versions": paginated(versions, request.GET, serializer),
        "apps": [
            serialize(row, exclude=("app_key", "app_secret"))
            for row in App.objects.filter(uid=request.user.pk, is_delete=0)
        ]
        if channel == "API"
        else [],
    }


@api_endpoint(["POST"])
@upstream_errors
def create_app(request):
    row = tenant.create_app(
        str(request.user.pk),
        text(request.payload, "appName", required=True, limit=128),
        text(request.payload, "appDescribe", limit=512),
        request.payload.get("requestId"),
    )
    return {"appId": row.app_id, "appName": row.app_name}


@never_cache
@api_endpoint(["GET"])
def apps(request):
    # This dedicated owner-only key management endpoint intentionally exposes keys.
    return [
        serialize(row)
        for row in App.objects.filter(uid=request.user.pk, is_delete=0).order_by("-id")
    ]


@api_endpoint(["POST"])
def create_api(request):
    return api_access.change(
        resolve_scope(request),
        request.payload.get("botId"),
        text(request.payload, "appId", required=True, limit=255),
        "GRANT",
    )


@never_cache
@api_endpoint(["GET", "POST"])
def api_applications(request, bot_id):
    scope = resolve_scope(request)
    if request.method == "GET":
        return api_access.applications(scope, bot_id)
    return api_access.change(
        scope,
        bot_id,
        text(request.payload, "appId", required=True, limit=255),
        text(request.payload, "action", required=True, limit=16),
    )


def example_value(schema, file_type=False):
    if schema.get("enum"):
        return schema["enum"][0]
    kind = schema.get("type")
    if kind == "object":
        return {
            key: example_value(value)
            for key, value in schema.get("properties", {}).items()
            if key in schema.get("required", [])
        }
    if kind == "array":
        return [example_value(schema.get("items") or {}, file_type)]
    if file_type:
        return "https://example.com/file"
    return {"integer": 1, "number": 1.5, "boolean": True, "null": None}.get(kind, "你好")


def api_request_example(candidate):
    if candidate.resource_kind in {"agent", super_release.SUPER_AGENT_KIND}:
        example = {
            "bot_id": candidate.bot_id,
            "user": "your-user-id",
            "stream": True,
            "messages": [{"role": "user", "content": "你好"}],
        }
        if candidate.resource_kind == super_release.SUPER_AGENT_KIND:
            example["requestId"] = secrets.token_hex(16)
        return example, []
    start = next(
        (
            node
            for node in candidate.definition.get("graph", {}).get("nodes", [])
            if node["id"].startswith("node-start::")
        ),
        {},
    )
    parameters, fields = {}, []
    for output in start.get("data", {}).get("outputs", []):
        name = output["name"]
        schema = output.get("schema") or {}
        required = bool(output.get("required"))
        fields.append(
            {
                "name": name,
                "type": schema.get("type", "string"),
                "required": required,
                "description": output.get("description") or schema.get("description") or "",
            }
        )
        parameters[name] = example_value(workflow_schema(schema), bool(output.get("fileType")))
    return {
        "flow_id": candidate.resource_id,
        "uid": "your-user-id",
        "stream": True,
        "parameters": parameters,
    }, fields


@never_cache
@api_endpoint(["GET"])
def api_info(request):
    bot = services.get_bot(resolve_scope(request), request.GET.get("botId"))
    app_id = text(request.GET, "appId", required="appId" in request.GET, limit=255)
    metadata_only = request.GET.get("metadataOnly") == "true"
    publication = api_access.for_bot(api_access.channels(), bot).select_related("candidate").first()
    if publication is None:
        return None
    apps = App.objects.filter(uid=request.user.pk, is_delete=0)
    if app_id:
        apps = apps.filter(app_id=app_id)
    # Retained app rows and Console publications can use different MySQL collations.
    # Compare the publication targets with bound values instead of legacy columns.
    allowed_targets = list(apps.values_list("app_id", flat=True))
    target_id = (
        api_access.for_bot(api_access.grants(), bot)
        .filter(target_id__in=allowed_targets)
        .order_by("-id")
        .values_list("target_id", flat=True)
        .first()
    )
    app = apps.filter(app_id=target_id).first() if target_id else None
    if app is None and (app_id or not metadata_only):
        return None
    candidate = publication.candidate
    example, inputs = api_request_example(candidate)
    api_kind = "workflow" if candidate.resource_kind == "workflow" else "agent"
    return {
        "botId": bot.pk,
        "botName": candidate.definition.get("botName", bot.bot_name),
        **({"appName": app.app_name, "appId": app.app_id} if app else {}),
        **(
            {"appKey": app.app_key, "appSecret": app.app_secret}
            if app and not metadata_only
            else {}
        ),
        "serviceUrl": f"{public_origin(request)}/{api_kind}/v1/chat/completions",
        "resourceKind": candidate.resource_kind,
        "flowId": candidate.resource_id,
        "versionId": candidate.version_id,
        "requestExample": example,
        "inputs": inputs,
    }


def approval_data(row, scope):
    can_review = scope.space_id is not None and not services.requires_approval(scope)
    result = serialize(
        row, exclude=("publish_snapshot", "execution_result", "candidate", "target_hash")
    )
    result.update(
        {
            "candidateId": row.candidate_id,
            "initialAppId": services.approval_initial_app(row),
            "canReview": can_review
            and row.approval_status == "PENDING"
            and row.candidate_id is not None,
            "canCancel": row.requester_uid == scope.uid and row.approval_status == "PENDING",
            "requiresResubmission": row.candidate_id is None,
        }
    )
    if row.candidate_id and row.candidate.resource_kind == super_release.SUPER_AGENT_KIND:
        snapshot = row.candidate.definition
        result["resourceKind"] = super_release.SUPER_AGENT_KIND
        result["superAgentSnapshot"] = {
            "name": snapshot["botName"],
            "description": snapshot["botDesc"],
            "modelId": snapshot["modelId"],
            "members": [current_member(scope, reference) for reference in snapshot["members"]],
        }
    return result


@api_endpoint(["GET"])
def approvals(request, approval_id=None):
    scope = resolve_scope(request, require_space=True)
    query = Approval.objects.filter(space_id=scope.space_id, deleted=0).select_related("candidate")
    if services.requires_approval(scope):
        query = query.filter(requester_uid=scope.uid)
    if approval_id is not None:
        row = query.filter(pk=approval_id).first()
        if row is None:
            raise Http404
        return approval_data(row, scope)
    for key, field in {
        "approvalStatus": "approval_status",
        "publishType": "publish_type",
        "resourceId": "resource_id",
        "requesterUid": "requester_uid",
    }.items():
        if request.GET.get(key):
            query = query.filter(**{field: request.GET[key]})
    return paginated(query.order_by("-id"), request.GET, lambda row: approval_data(row, scope))


@api_endpoint(["POST"])
def decide(request, approval_id, action):
    scope = resolve_scope(request, require_space=True)
    comment = text(request.payload, "reviewComment", limit=512)
    row = Approval.objects.filter(pk=approval_id, space_id=scope.space_id, deleted=0).first()
    if row is None:
        raise Http404
    if row.approval_status != "PENDING":
        raise ValidationError("该申请已处理")
    if action == "approve":
        services.assert_direct_publish(scope)
        if row.candidate_id is None:
            raise ValidationError("旧审批缺少完整内容快照，请重新提交")
        services.validate_candidate_engine(row.candidate)
    return _decide(request, approval_id, action, row.candidate_id, comment)


@transaction.atomic
def _decide(request, approval_id, action, checked_candidate_id, comment):
    scope = resolve_scope(request, require_space=True)
    row = (
        Approval.objects.select_for_update()
        .filter(pk=approval_id, space_id=scope.space_id, deleted=0)
        .first()
    )
    if row is None:
        raise Http404
    if row.approval_status != "PENDING":
        raise ValidationError("该申请已处理")
    if action == "cancel":
        if row.requester_uid != scope.uid:
            raise PermissionDenied
        status = "CANCELED"
    else:
        services.assert_direct_publish(scope)
        if action not in {"approve", "reject"}:
            raise Http404
        status = "REJECTED"
        if action == "approve":
            if row.candidate_id is None:
                raise ValidationError("旧审批缺少完整内容快照，请重新提交")
            # Lock publication resource after the approval, so two decisions cannot race.
            if row.candidate_id != checked_candidate_id:
                raise ValidationError("审批内容已变化，请重新审核")
            activate_approval(row)
            status = "APPROVED"
            row.executed_time = timezone.now()
        row.reviewer_uid = scope.uid
        row.reviewed_time = timezone.now()
    row.approval_status = status
    row.review_comment = comment
    row.updated_time = timezone.now()
    row.save()
    return {"approvalRequired": False, "approvalId": row.pk, "status": status}


@api_endpoint(["GET"], authenticated=False)
def market_types(request):
    return [serialize(row) for row in BotType.objects.filter(is_act=1).order_by("order_num", "id")]


@api_endpoint(["GET", "POST"], authenticated=False)
def market(request):
    payload = request.GET if request.method == "GET" else request.payload
    query = Publication.objects.filter(
        channel="MARKET", active=True, bot_id__in=Agent.objects.filter(is_delete=0).values("id")
    ).select_related("candidate")
    search = payload.get("search") or payload.get("botName")
    if search:
        query = query.filter(candidate__definition__botName__icontains=search)
    if payload.get("resourceKind") in ("agent", "workflow", super_release.SUPER_AGENT_KIND):
        query = query.filter(candidate__resource_kind=payload["resourceKind"])
    category = payload.get("type")
    if category == "uncategorized":
        query = query.filter(
            models.Q(
                candidate__resource_kind__in=("agent", super_release.SUPER_AGENT_KIND),
                candidate__definition__botType=None,
            )
            | (
                models.Q(candidate__resource_kind="workflow")
                & (
                    models.Q(candidate__definition__workflowCategory=None)
                    | models.Q(candidate__definition__workflowCategory__isnull=True)
                )
            )
        )
    elif category:
        category = number(category)
        agent_category = models.Q(candidate__definition__botType=category)
        if category == 1:
            # Legacy Agent snapshots default to type 1 in the market projection.
            agent_category |= models.Q(candidate__definition__botType__isnull=True)
        query = query.filter(
            (
                models.Q(candidate__resource_kind__in=("agent", super_release.SUPER_AGENT_KIND))
                & agent_category
            )
            | models.Q(
                candidate__resource_kind="workflow",
                candidate__definition__workflowCategory=category,
            )
        )
    if str(payload.get("favorite", "")).lower() in {"true", "1"}:
        if request.user.is_authenticated:
            query = query.filter(
                bot_id__in=AgentFavorite.objects.filter(uid=request.user.pk).values("bot_id")
            )
        else:
            query = query.none()
    return paginated(
        query.order_by("-update_time"),
        payload,
        lambda row: projection(
            row, str(request.user.pk) if request.user.is_authenticated else None
        ),
    )


@api_endpoint(["GET"], authenticated=False)
def market_detail(request, bot_id):
    return projection(
        services.require_publication(bot_id),
        str(request.user.pk) if request.user.is_authenticated else None,
    )


@api_endpoint(["POST"])
def favorite(request, action):
    bot_id = number(request.payload.get("botId"))
    services.require_publication(bot_id)
    if action == "create":
        AgentFavorite.objects.get_or_create(uid=request.user.pk, bot_id=bot_id)
    elif action == "delete":
        AgentFavorite.objects.filter(uid=request.user.pk, bot_id=bot_id).delete()
    else:
        raise Http404
    return {"botId": bot_id, "favorite": action == "create"}


@api_endpoint(["POST"])
def favorite_list(request):
    ids = AgentFavorite.objects.filter(uid=request.user.pk).values_list("bot_id", flat=True)
    return paginated(
        Publication.objects.filter(bot_id__in=ids, channel="MARKET", active=True)
        .select_related("candidate")
        .order_by("-id"),
        request.payload,
        lambda row: projection(row, str(request.user.pk)),
    )


@api_endpoint(["POST"])
@transaction.atomic
def share_key(request):
    bot_id = number(request.payload.get("relateId", request.payload.get("botId")))
    services.get_bot(resolve_scope(request), bot_id)
    services.require_publication(bot_id)
    if request.payload.get("relateType", 0) not in (0, "0"):
        raise ValidationError("不支持此分享类型")
    Agent.objects.select_for_update().get(pk=bot_id)
    row = ShareRecord.objects.filter(
        uid=request.user.pk, base_id=bot_id, share_type=0, is_act=1
    ).first()
    if row is None:
        row = ShareRecord.objects.create(
            uid=request.user.pk, base_id=bot_id, share_key=secrets.token_urlsafe(32)
        )
    return {"shareAgentKey": row.share_key, "shareKey": row.share_key, "botId": bot_id}


@api_endpoint(["POST"])
def add_shared(request):
    key = text(request.payload, "shareAgentKey", required=True)
    publication = services.require_share(key)
    return {**projection(publication, str(request.user.pk)), "shareAgentKey": key}


@api_endpoint(["POST"])
def revoke_share(request):
    key = text(request.payload, "shareAgentKey", required=True)
    row = ShareRecord.objects.filter(uid=request.user.pk, share_key=key, is_act=1).first()
    if row is None:
        raise Http404
    ShareRecord.objects.filter(pk=row.pk).update(is_act=0, update_time=timezone.now())
    return {"revoked": True}


def run_records(bot):
    # Persisted runtime records, never fabricated counters or client-reported completion.
    rows = [
        {
            "id": str(row.pk),
            "uid": row.session.uid,
            "status": row.status,
            "createdTime": row.create_time,
            "versionId": row.version_id,
            "tokens": recorded_tokens(row.events),
        }
        for row in AgentRun.objects.filter(
            session__agent_id=bot.pk, session__kind__in=["chat", "published"]
        )
        .exclude(id__startswith="legacy-")
        .select_related("session")
    ]
    from .models import WorkflowBot

    binding = WorkflowBot.objects.filter(bot_id=bot.pk).first()
    if binding:
        from astron_console.workflows.models import Workflow

        flow = Workflow.objects.filter(flow_id=binding.flow_id).first()
        if flow:
            rows.extend(
                {
                    "id": row.pk,
                    "uid": row.uid,
                    "status": row.status,
                    "createdTime": row.create_time,
                    "versionId": row.version_id,
                    "tokens": recorded_tokens(row.events),
                }
                for row in WorkflowRun.objects.filter(workflow_id=flow.pk)
            )
    from .models import PublicRunGrant

    caller_by_run = dict(
        PublicRunGrant.objects.filter(run_id__in=[row["id"] for row in rows]).values_list(
            "run_id", "caller_uid"
        )
    )
    for row in rows:
        row["uid"] = caller_by_run.get(row["id"], row["uid"])
    return rows


def recorded_tokens(events):
    # Prefer run-wide usage; otherwise count the recorded node terminal usage once.
    total = None
    node_tokens = {}
    for event in events:
        usage = event.get("usage")
        if isinstance(usage, dict) and isinstance(usage.get("total_tokens"), int):
            total = usage["total_tokens"]
        debug = event.get("node_debug") or {}
        value = debug.get("token_cost") or {}
        if isinstance(value, dict) and isinstance(value.get("total_tokens"), int):
            key = debug.get("node_id") or debug.get("id") or len(node_tokens)
            node_tokens[str(key)] = value["total_tokens"]
    return total if total is not None else (sum(node_tokens.values()) if node_tokens else None)


@api_endpoint(["GET"])
def analytics(request, bot_id, kind):
    bot = services.get_bot(resolve_scope(request), bot_id)
    rows = run_records(bot)
    old = list(ConversationStats.objects.filter(bot_id=bot.pk, is_delete=0))
    if kind == "summary":
        return {
            "totalChats": len(rows) + len(old),
            "totalUsers": len({r["uid"] for r in rows} | {r.uid for r in old if r.uid}),
            "totalTokens": sum(r.token_consumed or 0 for r in old)
            + sum(r["tokens"] or 0 for r in rows),
            "usageComplete": all(r["tokens"] is not None for r in rows),
            "completedChats": sum(r["status"] == "completed" for r in rows),
            "failedChats": sum(r["status"] in {"failed", "interrupted"} for r in rows),
        }
    if kind == "timeseries":
        days = number(request.GET.get("days", request.GET.get("overviewDays")), 7, 366)
        start = timezone.now().date() - timedelta(days=days - 1)
        buckets = defaultdict(lambda: {"totalChats": 0, "users": set(), "totalTokens": 0})
        for row in rows:
            day = row["createdTime"].date()
            if day >= start:
                buckets[day]["totalChats"] += 1
                buckets[day]["users"].add(row["uid"])
                buckets[day]["totalTokens"] += row["tokens"] or 0
        for row in old:
            day = row.conversation_date or (row.create_time.date() if row.create_time else None)
            if day and day >= start:
                buckets[day]["totalChats"] += 1
                buckets[day]["users"].add(row.uid)
                buckets[day]["totalTokens"] += row.token_consumed or 0
        return {
            "data": [
                {
                    "date": day.isoformat(),
                    "totalChats": value["totalChats"],
                    "totalUsers": len(value["users"]),
                    "totalTokens": value["totalTokens"],
                }
                for day, value in sorted(buckets.items())
            ]
        }
    if kind == "trace":
        rows.sort(key=lambda r: r["createdTime"], reverse=True)
        current = number(request.GET.get("page"), 1)
        size = number(request.GET.get("size"), 20, 100)
        return {
            "records": [
                {k: v for k, v in row.items() if k not in {"uid", "tokens"}}
                for row in rows[(current - 1) * size : current * size]
            ],
            "total": len(rows),
            "page": current,
            "size": size,
        }
    if kind == "versions":
        from .models import PublicationCandidate

        return paginated(
            PublicationCandidate.objects.filter(bot_id=bot.pk).order_by("-id"),
            request.GET,
            lambda row: {
                "id": row.pk,
                "versionId": row.version_id,
                "name": str(row.version_id),
                "createdTime": row.create_time,
                "resourceKind": row.resource_kind,
            },
        )
    raise Http404


def bot_endpoint(request, bot_id):
    return publish(request, bot_id) if request.method == "POST" else bots(request, bot_id)


@api_endpoint(["POST"])
def workflow_publish(request):
    scope = resolve_scope(request)
    payload = request.payload
    bot = services.bind_workflow(scope, payload.get("flowId") or payload.get("workflowId"))
    channel = text(payload, "publishType").upper() or "MARKET"
    if channel == "API" and payload.get("appId"):
        return api_access.change(scope, bot.pk, text(payload, "appId", required=True), "GRANT")
    if channel == "WECHAT":
        raise ValidationError("请先完成微信授权绑定")
    return services.submit(scope, bot.pk, channel, reason=payload.get("reason", ""))


@api_endpoint(["POST"])
def workflow_binding(request):
    scope = resolve_scope(request)
    bot = services.bind_workflow(
        scope, request.payload.get("flowId") or request.payload.get("workflowId")
    )
    return bot_data(bot, scope)


@api_endpoint(["GET"])
def workflow_web(request):
    publication = services.require_publication(bot_id=request.GET.get("botId"))
    config = publication.candidate.definition
    return {
        "botId": publication.bot_id,
        "flowId": publication.candidate.resource_id,
        "advancedConfig": config.get("advancedConfig", {}),
        "config": [node["id"].split("::")[0] for node in config.get("graph", {}).get("nodes", [])],
        "talkAgentConfig": config.get("talkAgentConfig", {}),
    }


@api_endpoint(["GET", "POST"])
def workflow_channel_versions(request):
    payload = request.GET if request.method == "GET" else request.payload
    workflow = services.get_workflow(resolve_scope(request), payload.get("flowId"))
    from .models import WorkflowBot

    binding = WorkflowBot.objects.filter(flow_id=workflow.flow_id).first()
    if not binding:
        return {"records": [], "total": 0}
    return {
        "records": [
            {
                "id": row.candidate.version_id,
                "publishChannel": row.channel,
                "publishResult": "SUCCESS" if row.active else "OFFLINE",
                "version": row.candidate.version_id,
                "publicationId": row.pk,
            }
            for row in Publication.objects.filter(bot_id=binding.bot_id).select_related("candidate")
        ],
        "total": Publication.objects.filter(bot_id=binding.bot_id).count(),
    }


@api_endpoint(["GET"])
def workflow_io(request):
    app_id = request.GET.get("appId")
    if not App.objects.filter(uid=request.user.pk, app_id=app_id, is_delete=0).exists():
        raise PermissionDenied
    records = []
    visited = set()
    for publication in (
        api_access.callable_grants()
        .filter(target_id=app_id, candidate__resource_kind="workflow")
        .select_related("candidate")
        .order_by("-update_time", "-id")
    ):
        flow_id = publication.candidate.resource_id
        if flow_id in visited:
            continue
        visited.add(flow_id)
        graph = publication.candidate.definition["graph"]
        inputs, outputs = [], []
        for node in graph.get("nodes", []):
            if node["id"].startswith("node-start::"):
                inputs = node["data"].get("outputs", [])
            if node["id"].startswith("node-end::"):
                outputs = node["data"].get("inputs", [])
        records.append(
            {
                "flowId": flow_id,
                "botId": publication.bot_id,
                "inputs": inputs,
                "outputs": outputs,
            }
        )
    return records
