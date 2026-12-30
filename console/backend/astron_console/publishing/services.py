"""One publication boundary for immutable candidates, approvals and execution grants."""

import hashlib
import json
import logging
import secrets

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.http import Http404
from django.utils import timezone

from astron_console.agents.definitions import READ, WRITE, snapshot_definition, validate_resources
from astron_console.agents.media import config_capabilities
from astron_console.agents.models import Agent, AgentState, AgentVersion
from astron_console.agents.super_definitions import SUPER_AGENT_VERSION, model_unavailability
from astron_console.resources.common import number, parsed
from astron_console.spaces.permissions import identifier, require_resource_access, space_membership
from astron_console.workflows.authorization import EXECUTE, active_scope, get_workflow
from astron_console.workflows.execution_context import freeze_dependencies, freeze_graph
from astron_console.workflows.models import Workflow, WorkflowVersion
from astron_console.workflows.protocol import clean_config, to_protocol
from astron_console.workflows.validation import validate_graph

from . import super_release
from .models import (
    App,
    Approval,
    BotAPI,
    Publication,
    PublicationCandidate,
    ShareRecord,
    WorkflowBot,
)

logger = logging.getLogger(__name__)
CHANNELS = {"MARKET", "API", "INTERNAL", "WECHAT"}


class DraftRevisionConflict(ValidationError):
    def __init__(self):
        super().__init__("Super Agent 已被修改，请刷新并重新确认发布配置")


def publication_target(channel, target_id):
    channel = str(channel).upper()
    if channel not in CHANNELS:
        raise ValidationError("不支持此发布渠道")
    if not isinstance(target_id, str) or len(target_id) > 255:
        raise ValidationError("发布目标无效")
    if (channel == "WECHAT" or target_id) and not target_id.strip():
        raise ValidationError("请选择发布目标应用")
    if channel not in {"API", "WECHAT"} and target_id:
        raise ValidationError("此发布渠道不接受目标应用")
    return channel, target_id


def get_bot(scope, bot_id, permission=READ, *, lock=False):
    query = Agent.objects.select_for_update() if lock else Agent.objects
    bot = query.filter(pk=number(bot_id), is_delete=0).first()
    if bot is None:
        raise Http404
    require_resource_access(
        scope, owner_uid=bot.uid, space_id=bot.space_id, permission_key=permission
    )
    return bot


def candidate_scope(candidate):
    # The initiating publisher must remain an active member, even when the bot's owner differs.
    return active_scope(candidate.owner_uid, candidate.space_id)


def assert_direct_publish(scope):
    if scope.space_id is not None and space_membership(scope.uid, scope.space_id)[1].role not in (
        1,
        2,
    ):
        raise PermissionDenied("只有空间所有者或管理员可直接发布")


def requires_approval(scope):
    return scope.space_id is not None and space_membership(scope.uid, scope.space_id)[1].role == 3


def workflow_flow_id(bot):
    binding = WorkflowBot.objects.filter(bot_id=bot.pk).order_by("id").first()
    return binding.flow_id if binding else bot.maas_bot_id


def workflow_for_bot(scope, bot):
    key = workflow_flow_id(bot)
    if not key:
        raise ValidationError("该工作流助手没有有效的工作流绑定")
    return get_workflow(scope, key, EXECUTE)


def check_draft_revision(bot, expected_revision):
    if bot.version != SUPER_AGENT_VERSION or expected_revision is None:
        return
    expected = identifier(expected_revision, required=True)
    revision = AgentState.objects.filter(agent_id=bot.pk).values_list("revision", flat=True).first()
    if expected != (revision if revision is not None else 1):
        raise DraftRevisionConflict


@transaction.atomic
def _snapshot_candidate(scope, bot_id, version_id=None, *, expected_revision=None, workflow=None):
    if workflow is None:
        bot = get_bot(scope, bot_id, WRITE, lock=True)
    else:
        bot = Agent.objects.select_for_update().get(pk=bot_id, is_delete=0)
    check_draft_revision(bot, expected_revision)
    if bot.version == SUPER_AGENT_VERSION:
        if version_id is not None:
            raise ValidationError("Super Agent 发布使用当前已保存配置")
        config = super_release.snapshot(scope, bot)
        version = AgentVersion.objects.create(
            agent_id=bot.pk, definition=config, created_by=scope.uid
        )
        kind, resource_id = super_release.SUPER_AGENT_KIND, str(bot.pk)
    elif bot.version == 1:
        if version_id is None:
            config = snapshot_definition(bot, scope)
            validate_resources(scope, config)
            version = AgentVersion.objects.create(
                agent_id=bot.pk, definition=config, created_by=scope.uid
            )
        else:
            version = AgentVersion.objects.filter(pk=number(version_id), agent_id=bot.pk).first()
            if version is None:
                raise Http404
            config = version.definition
            validate_resources(scope, config)
        kind, resource_id = "agent", str(bot.pk)
    else:
        workflow = workflow if workflow is not None else workflow_for_bot(scope, bot)
        workflow = Workflow.objects.select_for_update().get(pk=workflow.pk)
        if version_id is None:
            graph = freeze_graph(scope, workflow.data)
            to_protocol(graph, workflow, scope)
            version = WorkflowVersion.objects.create(
                flow_id=workflow.flow_id,
                version_num="v" + secrets.token_hex(8),
                name="发布版本",
                data=json.dumps(graph, ensure_ascii=False),
                advanced_config=json.dumps(clean_config(parsed(workflow.advanced_config))),
                bot_id=str(bot.pk),
            )
        else:
            version = (
                WorkflowVersion.objects.filter(
                    pk=number(version_id), flow_id=workflow.flow_id, is_deleted=0
                )
                .exclude(deleted=2)
                .first()
            )
            if version is None:
                raise Http404
            graph = freeze_graph(scope, version.data, versioned=True)
            to_protocol(graph, workflow, scope)
        config = {
            "graph": graph,
            "advancedConfig": clean_config(parsed(version.advanced_config)),
            "botName": workflow.name or "",
            "botDesc": workflow.description or "",
            "avatar": workflow.avatar_icon or "",
            "botType": workflow.category,
            # A dedicated key distinguishes trusted workflow metadata from old
            # publication proxies whose default bot_type was unrelated to category.
            "workflowCategory": workflow.category,
            "prologue": bot.prologue or "",
        }
        from astron_console.channels.workflow_media import freeze_version, read_version

        if version_id is None:
            freeze_version(workflow, version)
        media = read_version(workflow.flow_id, version.version_num)
        if media:
            config["talkAgentConfig"] = clean_config(media)
        kind, resource_id = "workflow", str(workflow.flow_id)
    if kind != super_release.SUPER_AGENT_KIND:
        config = dict(config)
        config["executionSnapshots"] = (
            freeze_dependencies(scope, agent_config=config)
            if kind == "agent"
            else freeze_dependencies(scope, workflow=workflow, graph=graph)
        )
    return PublicationCandidate.objects.create(
        bot_id=bot.pk,
        resource_kind=kind,
        resource_id=resource_id,
        version_id=version.pk,
        definition=config,
        owner_uid=scope.uid,
        space_id=scope.space_id,
        created_by=scope.uid,
    )


def create_candidate(scope, bot_id, version_id=None, *, expected_revision=None, workflow=None):
    candidate = _snapshot_candidate(
        scope, bot_id, version_id, expected_revision=expected_revision, workflow=workflow
    )
    validate_candidate_engine(candidate)
    return candidate


def validate_candidate_engine(candidate, *, validation_timeout=60):
    # Remote validation is read-only and occurs before any publication/approval row lock.
    scope = validate_candidate(candidate)
    if candidate.resource_kind == "workflow":
        workflow = get_workflow(scope, candidate.resource_id, EXECUTE)
        validate_graph(candidate.definition["graph"], workflow, scope, timeout=validation_timeout)
    elif candidate.resource_kind == super_release.SUPER_AGENT_KIND:
        super_release.validate_members(scope, candidate.definition)


def validate_candidate(candidate, *, frozen_dependencies=True):
    scope = candidate_scope(candidate)
    bot = get_bot(scope, candidate.bot_id) if candidate.resource_kind != "workflow" else None
    if candidate.resource_kind == super_release.SUPER_AGENT_KIND:
        version = AgentVersion.objects.filter(pk=candidate.version_id, agent_id=bot.pk).first()
        if (
            bot.version != SUPER_AGENT_VERSION
            or candidate.resource_id != str(bot.pk)
            or version is None
            or version.definition != candidate.definition
        ):
            raise ValidationError("发布快照已失效")
        if reason := model_unavailability(scope, candidate.definition["modelId"]):
            raise ValidationError(f"路由模型不可用（{reason}）")
        return scope
    if candidate.resource_kind == "agent":
        version = AgentVersion.objects.filter(pk=candidate.version_id, agent_id=bot.pk).first()
        definition = {
            key: value for key, value in candidate.definition.items() if key != "executionSnapshots"
        }
        if version is None or version.definition != definition:
            raise ValidationError("发布快照已失效")
        validate_resources(scope, candidate.definition)
    else:
        workflow = get_workflow(scope, candidate.resource_id, EXECUTE)
        version = (
            WorkflowVersion.objects.filter(
                pk=candidate.version_id, flow_id=workflow.flow_id, is_deleted=0
            )
            .exclude(deleted=2)
            .first()
        )
        if version is None:
            raise ValidationError("发布工作流版本已失效")
        # Validate the published graph; frozen dependency versions are checked below.
        to_protocol(candidate.definition["graph"], workflow, scope)
    snapshots = candidate.definition.get("executionSnapshots")
    if snapshots is not None:
        # Retain the published dependency choices while rechecking current authority.
        if not isinstance(snapshots, dict) or not all(
            isinstance(snapshots.get(key), dict) for key in ("agents", "workflows")
        ):
            raise ValidationError("发布依赖快照无效")
        if not frozen_dependencies:
            return scope
        freeze_dependencies(
            scope,
            workflow=workflow if candidate.resource_kind == "workflow" else None,
            graph=candidate.definition.get("graph"),
            agent_config=candidate.definition if candidate.resource_kind == "agent" else None,
            previous=snapshots,
        )
        for flow_id, fixed in snapshots["workflows"].items():
            dependency = get_workflow(scope, flow_id, EXECUTE)
            to_protocol(fixed["graph"], dependency, scope)
    return scope


def validate_activation_dependencies(candidate, scope):
    approved = candidate.definition.get("executionSnapshots")
    if approved is None:
        return
    workflow = (
        get_workflow(scope, candidate.resource_id, EXECUTE)
        if candidate.resource_kind == "workflow"
        else None
    )
    live = freeze_dependencies(
        scope,
        workflow=workflow,
        graph=candidate.definition.get("graph") if workflow is not None else None,
        agent_config=candidate.definition if workflow is None else None,
    )
    if live != approved:
        raise ValidationError("发布申请的依赖版本已变更，请重新提交")


def activate(candidate, channel, target_id=""):
    validate_candidate_engine(candidate)
    return _activate(candidate, channel, target_id)


@transaction.atomic
def _activate(candidate, channel, target_id="", *, initial_app_id=""):
    from . import api_access
    from .current_versions import lock_version_space, lock_workflows, promote_candidate

    channel, target_id = publication_target(channel, target_id)
    bot = Agent.objects.select_for_update().get(pk=candidate.bot_id)
    if candidate.resource_kind == "workflow":
        lock_workflows([candidate.resource_id])
    lock_version_space(candidate.space_id)
    scope = validate_candidate(candidate)
    validate_activation_dependencies(candidate, scope)
    if candidate.resource_kind == super_release.SUPER_AGENT_KIND:
        super_release.validate_members(scope, candidate.definition, verify_versions=True)
    if channel == "API" and target_id:
        app = App.objects.filter(app_id=target_id, uid=candidate.created_by, is_delete=0).first()
        if app is None:
            raise PermissionDenied("发布应用不属于申请人")
    if initial_app_id:
        api_access.require_owned_app(candidate.created_by, initial_app_id)
    now = timezone.now()
    publication, _ = Publication.objects.update_or_create(
        bot_id=candidate.bot_id,
        channel=channel,
        target_id=target_id,
        defaults={"candidate": candidate, "active": True, "update_time": now},
    )
    if channel == "API" and target_id:
        Publication.objects.update_or_create(
            bot_id=candidate.bot_id,
            channel="API",
            target_id="",
            defaults={"candidate": candidate, "active": True, "update_time": now},
        )
    promote_candidate(candidate, now=now)
    if initial_app_id:
        api_access.grant_application(bot, publication, initial_app_id, now)
    if channel == "API" and target_id:
        BotAPI.objects.update_or_create(
            assistant_id=candidate.resource_id,
            app_id=target_id,
            defaults={
                "uid": candidate.created_by,
                "bot_id": candidate.bot_id,
                "app_id": target_id,
                "prompt": "",
                "plugin_id": "",
                "embedding_id": "",
                "assistant_id": candidate.resource_id,
                "api_key": app.app_key,
                "api_secret": app.app_secret,
                "api_path": "/workflow/v1/chat/completions"
                if candidate.resource_kind == "workflow"
                else "/agent/v1/chat/completions",
                "description": candidate.definition.get("botName", ""),
                "update_time": timezone.now(),
            },
        )
    logger.info(
        "Publication activated publication_id=%s candidate_id=%s channel=%s",
        publication.pk,
        candidate.pk,
        channel,
    )
    return publication


def submit(
    scope,
    bot_id,
    channel,
    *,
    target_id="",
    version_id=None,
    reason="",
    expected_revision=None,
    initial_app_id="",
):
    from . import api_access

    if initial_app_id:
        if channel != "API" or target_id:
            raise ValidationError("仅 API 发布可同时授权应用")
        api_access.require_owned_app(scope.uid, initial_app_id)
    channel, target_id = publication_target(channel, target_id)
    if not isinstance(reason, str) or len(reason) > 512:
        raise ValidationError("申请理由过长")
    bot = get_bot(scope, bot_id, WRITE)
    if (
        channel == "API"
        and target_id
        and not App.objects.filter(app_id=target_id, uid=scope.uid, is_delete=0).exists()
    ):
        raise PermissionDenied("发布应用不属于申请人")
    pending = requires_approval(scope)
    if pending and channel == "WECHAT":
        raise PermissionDenied
    if pending:
        with transaction.atomic():
            bot = get_bot(scope, bot.pk, WRITE, lock=True)
            check_draft_revision(bot, expected_revision)
            previous = find_pending_approval(scope, bot, channel, target_id)
            if previous:
                return pending_approval(bot, previous, initial_app_id)
    candidate = create_candidate(scope, bot.pk, version_id, expected_revision=expected_revision)
    return _submit_candidate(scope, candidate, channel, target_id, reason, initial_app_id)


@transaction.atomic
def _submit_candidate(scope, candidate, channel, target_id, reason, initial_app_id=""):
    bot = Agent.objects.select_for_update().get(pk=candidate.bot_id)
    get_bot(scope, bot.pk, WRITE)
    validate_candidate(candidate)
    pending = requires_approval(scope)
    if pending and channel == "WECHAT":
        raise PermissionDenied
    if (
        channel == "API"
        and target_id
        and not App.objects.filter(app_id=target_id, uid=scope.uid, is_delete=0).exists()
    ):
        raise PermissionDenied("发布应用不属于申请人")
    if pending:
        previous = find_pending_approval(scope, bot, channel, target_id)
        if previous:
            return pending_approval(bot, previous, initial_app_id)
        approval = Approval.objects.create(
            space_id=scope.space_id,
            resource_id=str(bot.pk),
            resource_name=bot.bot_name,
            publish_type=channel,
            target_id=target_id,
            target_hash=hashlib.sha256(
                f"{bot.pk}:{channel}:{target_id}:{scope.uid}".encode()
            ).hexdigest(),
            requester_uid=scope.uid,
            app_owner_uid=scope.uid if channel == "API" and (target_id or initial_app_id) else None,
            request_reason=reason,
            candidate=candidate,
            publish_snapshot=json.dumps(
                {
                    "schemaVersion": 2,
                    "candidateId": candidate.pk,
                    "initialAppId": initial_app_id,
                }
            ),
        )
        return {"approvalRequired": True, "approvalId": approval.pk, "status": "PENDING"}
    publication = _activate(candidate, channel, target_id, initial_app_id=initial_app_id)
    result = {
        "approvalRequired": False,
        "publicationId": publication.pk,
        "candidateId": candidate.pk,
        "versionId": candidate.version_id,
        "currentVersionId": candidate.version_id,
        "agentId": bot.pk,
        "status": "PUBLISHED",
    }
    if candidate.resource_kind == super_release.SUPER_AGENT_KIND:
        result["publishedChat"] = {
            "chatMediaCapabilities": config_capabilities(scope, candidate.definition),
            "currentGenerationOperations": list(candidate.definition.get("generationModels", {})),
        }
    return result


def find_pending_approval(scope, bot, channel, target_id):
    return Approval.objects.filter(
        resource_id=str(bot.pk),
        publish_type=channel,
        target_id=target_id,
        requester_uid=scope.uid,
        space_id=scope.space_id,
        deleted=0,
        approval_status="PENDING",
        candidate__isnull=False,
    ).first()


def approval_initial_app(row):
    try:
        snapshot = parsed(row.publish_snapshot)
    except ValidationError:
        return ""
    value = snapshot.get("initialAppId") if isinstance(snapshot, dict) else None
    return value if isinstance(value, str) else ""


def pending_approval(bot, previous, initial_app_id=""):
    if approval_initial_app(previous) != initial_app_id:
        raise ValidationError("已有 API 发布申请，请先撤回原申请再更换应用")
    if bot.version == SUPER_AGENT_VERSION and any(
        previous.candidate.definition.get(key) != value
        for key, value in super_release.draft(bot).items()
    ):
        raise ValidationError("Super Agent 配置已变更，请撤回原申请后重新提交")
    return {"approvalRequired": True, "approvalId": previous.pk, "status": "PENDING"}


@transaction.atomic
def offline(scope, bot_id, channel, target_id=""):
    from .current_versions import lock_workflows

    channel, target_id = publication_target(channel, target_id)
    bot = get_bot(scope, bot_id, WRITE)
    Agent.objects.select_for_update().get(pk=bot.pk)
    if bot.version not in {1, SUPER_AGENT_VERSION}:
        lock_workflows([workflow_flow_id(bot)])
    assert_direct_publish(scope)
    query = Publication.objects.filter(channel=channel, target_id=target_id, active=True)
    if channel == "API":
        from .api_access import for_bot

        query = for_bot(query, bot)
    else:
        query = query.filter(bot_id=bot.pk)
    if not query.exists():
        raise ValidationError("该渠道尚未发布")
    query.update(active=False, update_time=timezone.now())
    refresh_release_state(bot)
    logger.info("Publication offline bot_id=%s channel=%s target_id=%s", bot.pk, channel, target_id)
    return {"status": "OFFLINE"}


def refresh_release_state(bot):
    """Keep the legacy latest-release projection consistent with remaining channels."""
    from .current_versions import enabled_channels

    flow_id = workflow_flow_id(bot) if bot.version not in {1, SUPER_AGENT_VERSION} else None
    remaining = (
        enabled_channels(bot.pk, flow_id=flow_id)
        .select_related("candidate")
        .order_by("-update_time", "-id")
        .first()
    )
    if bot.version in {1, SUPER_AGENT_VERSION}:
        AgentState.objects.filter(agent_id=bot.pk).update(
            published_version_id=remaining.candidate.version_id if remaining else None
        )
    else:
        Workflow.objects.filter(flow_id=flow_id).update(
            status=1 if remaining else 0,
            published_data=(
                json.dumps(remaining.candidate.definition["graph"], ensure_ascii=False)
                if remaining
                else None
            ),
        )


def select_current(scope, bot_id, version_id):
    from .current_versions import select_current as change_version

    return change_version(scope, bot_id, version_id)


def select_workflow_current(scope, workflow, version_id, *, from_save=False):
    from .current_versions import select_workflow_current as change_version

    return change_version(scope, workflow, version_id, from_save=from_save)


def require_publication(
    bot_id=None,
    flow_id=None,
    channel="MARKET",
    app_id=None,
    *,
    publication_id=None,
    candidate_id=None,
):
    query = Publication.objects.select_related("candidate").filter(active=True)
    if publication_id is not None:
        query = query.filter(pk=publication_id)
    else:
        query = query.filter(channel=channel)
    if bot_id is not None:
        query = query.filter(bot_id=number(bot_id))
    if flow_id is not None:
        query = query.filter(
            candidate__resource_kind="workflow", candidate__resource_id=str(flow_id)
        )
    if app_id is not None:
        from .api_access import callable_grants

        query = query.filter(pk__in=callable_grants().filter(target_id=app_id).values("pk"))
    publication = query.order_by("-update_time", "-id").first()
    if publication is None:
        raise Http404("发布不可用")
    candidate = publication.candidate
    if candidate_id is not None:
        candidate = PublicationCandidate.objects.filter(
            pk=candidate_id, bot_id=publication.bot_id
        ).first()
        if candidate is None:
            raise PermissionDenied
        # Only a persisted run grant can authorize a superseded candidate.
        from .models import PublicRunGrant

        if (
            candidate.pk != publication.candidate_id
            and not PublicRunGrant.objects.filter(
                publication=publication, candidate=candidate
            ).exists()
        ):
            raise PermissionDenied
        publication.candidate = candidate
    validate_candidate(candidate, frozen_dependencies=False)
    return publication


def require_share(key):
    record = ShareRecord.objects.filter(share_key=str(key), share_type=0, is_act=1).first()
    if record is None:
        raise Http404("分享已失效")
    return require_publication(bot_id=record.base_id)


@transaction.atomic
def bind_workflow(scope, workflow_id):
    """04 workflows can acquire their product identity without copying or reassigning data."""
    from astron_console.workflows.management_views import WRITE as WORKFLOW_WRITE

    workflow = get_workflow(scope, workflow_id, WORKFLOW_WRITE)
    workflow = Workflow.objects.select_for_update().get(pk=workflow.pk)
    binding = WorkflowBot.objects.filter(flow_id=workflow.flow_id).order_by("id").first()
    if binding:
        # Existing identity lookup must not take an Agent write lock while holding
        # Workflow: candidate creation and activation lock Agent before Workflow.
        return get_bot(scope, binding.bot_id, WRITE)
    bot = Agent.objects.create(
        uid=workflow.uid,
        space_id=workflow.space_id,
        bot_name=workflow.name[:48],
        bot_desc=(workflow.description or "")[:255],
        avatar=workflow.avatar_icon or "",
        version=3,
        maas_bot_id=str(workflow.flow_id),
    )
    WorkflowBot.objects.create(
        bot_id=bot.pk,
        uid=workflow.uid,
        space_id=workflow.space_id,
        flow_id=workflow.flow_id,
        maas_id=workflow.pk,
        name=workflow.name,
        bot_name=bot.bot_name,
    )
    return bot
