"""Console authority for the current version shared by all enabled channels."""

import hashlib
import json
import logging

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.db.models import Q
from django.http import Http404
from django.utils import timezone

from astron_console.agents.models import Agent, AgentState, AgentVersion
from astron_console.agents.super_definitions import SUPER_AGENT_VERSION
from astron_console.resources.common import number, parsed
from astron_console.spaces.models import Space
from astron_console.workflows.authorization import get_workflow
from astron_console.workflows.models import Workflow, WorkflowVersion

from . import services
from .models import Approval, Publication, PublicationCandidate, WorkflowBot

CURRENT = "CURRENT"
logger = logging.getLogger(__name__)


def resource_publications(bot_id, *, flow_id=None):
    if flow_id is not None:
        return Publication.objects.filter(
            candidate__resource_kind="workflow", candidate__resource_id=flow_id
        )
    return Publication.objects.filter(bot_id=bot_id)


def enabled_channels(bot_id, *, flow_id=None):
    return (
        resource_publications(bot_id, flow_id=flow_id)
        .filter(active=True)
        .exclude(channel="API", target_id__gt="")
    )


def lock_workflows(flow_ids):
    list(
        Workflow.objects.select_for_update()
        .filter(flow_id__in=flow_ids, deleted=False)
        .order_by("pk")
        .values_list("pk", flat=True)
    )


def lock_version_space(space_id):
    if (
        space_id is not None
        and not Space.objects.select_for_update().filter(pk=space_id, deleted=0).exists()
    ):
        raise Http404("空间不存在")


def candidate_for_bot(candidate, bot_id):
    if candidate.bot_id == bot_id:
        return candidate
    return PublicationCandidate.objects.create(
        bot_id=bot_id,
        resource_kind=candidate.resource_kind,
        resource_id=candidate.resource_id,
        version_id=candidate.version_id,
        definition=candidate.definition,
        owner_uid=candidate.owner_uid,
        space_id=candidate.space_id,
        created_by=candidate.created_by,
    )


def promote_candidate(candidate, *, now=None):
    """Call with the resource's Agent lock and any Workflow lock held."""
    flow_id = candidate.resource_id if candidate.resource_kind == "workflow" else None
    channels = enabled_channels(candidate.bot_id, flow_id=flow_id)
    if candidate.resource_kind == "workflow":
        if channels.filter(channel="WECHAT").exists():
            from .public_runtime import wechat_workflow_input

            wechat_workflow_input(candidate)
        changes = {"current_version_id": candidate.version_id}
        if channels.exists():
            changes.update(
                published_data=json.dumps(candidate.definition["graph"], ensure_ascii=False),
                status=1,
            )
        Workflow.objects.filter(flow_id=candidate.resource_id).update(**changes)
    else:
        changes = {"current_version_id": candidate.version_id}
        if channels.exists():
            changes["published_version_id"] = candidate.version_id
        AgentState.objects.update_or_create(agent_id=candidate.bot_id, defaults=changes)
    active = resource_publications(candidate.bot_id, flow_id=flow_id).filter(active=True)
    now = now or timezone.now()
    active.filter(bot_id=candidate.bot_id).exclude(candidate=candidate).update(
        candidate=candidate, update_time=now
    )
    if flow_id is not None:
        for alias_id in list(
            active.exclude(bot_id=candidate.bot_id).values_list("bot_id", flat=True).distinct()
        ):
            alias = candidate_for_bot(candidate, alias_id)
            active.filter(bot_id=alias_id).update(candidate=alias, update_time=now)
    logger.info(
        "Current version updated kind=%s resource_id=%s version_id=%s",
        candidate.resource_kind,
        candidate.resource_id,
        candidate.version_id,
    )


def includes_dependency(candidate, kind, resource_id):
    definition = candidate.definition
    if resource_id in definition.get("executionSnapshots", {}).get(kind, {}):
        return True
    for member_id, access in definition.get("memberAccess", {}).items():
        if kind == "agents" and member_id == resource_id:
            return True
        if resource_id in access.get("dependencies", {}).get(kind, {}):
            return True
    return False


def has_public_consumer(bot_id, scope, kind, resource_id):
    active = Publication.objects.filter(
        channel__in=("MARKET", "API", "WECHAT"), active=True
    ).exclude(channel="API", target_id__gt="")
    direct = (
        active.filter(candidate__resource_kind="workflow", candidate__resource_id=str(resource_id))
        if kind == "workflows"
        else active.filter(bot_id=bot_id)
    )
    if direct.exists():
        return True
    pending = Approval.objects.filter(
        space_id=scope.space_id,
        publish_type__in=("MARKET", "API", "WECHAT"),
        approval_status="PENDING",
        deleted=0,
    ).values("candidate_id")
    candidates = PublicationCandidate.objects.filter(
        Q(pk__in=active.values("candidate_id")) | Q(pk__in=pending),
        space_id=scope.space_id,
    )
    return any(
        includes_dependency(candidate, kind, str(resource_id))
        or legacy_includes_dependency(candidate, kind, str(resource_id))
        for candidate in candidates.iterator()
    )


def legacy_includes_dependency(candidate, kind, resource_id):
    if candidate.resource_kind not in {"agent", "workflow"}:
        return False
    if "executionSnapshots" in candidate.definition:
        return False
    from .public_runtime import current_dependencies

    try:
        scope = services.candidate_scope(candidate)
        workflow = (
            get_workflow(scope, candidate.resource_id)
            if candidate.resource_kind == "workflow"
            else None
        )
        dependencies = current_dependencies(scope, candidate.definition, workflow=workflow)
    except (PermissionDenied, Http404, ValidationError):
        # An unresolved legacy dependency graph cannot establish independence.
        return True
    return resource_id in dependencies[kind]


def version_result(version_id, approval=None):
    return {
        "approvalRequired": approval is not None,
        "approvalId": approval.pk if approval is not None else None,
        "currentVersionId": version_id,
    }


def current_version_id(bot):
    if bot.version in {1, SUPER_AGENT_VERSION}:
        return (
            AgentState.objects.filter(agent_id=bot.pk)
            .values_list("current_version_id", flat=True)
            .first()
        )
    return (
        Workflow.objects.filter(flow_id=services.workflow_flow_id(bot))
        .values_list("current_version_id", flat=True)
        .first()
    )


def select_current(scope, bot_id, version_id):
    bot = services.get_bot(scope, bot_id, services.WRITE)
    if bot.version != 1:
        raise Http404
    return change_current(scope, bot, version_id)


def workflow_version(workflow, version_id):
    version = WorkflowVersion.objects.filter(
        pk=number(version_id), flow_id=workflow.flow_id, deleted=1, is_deleted=0
    ).first()
    if version is None:
        raise Http404
    return version


def superseded_save(workflow, version):
    return WorkflowVersion.objects.filter(
        flow_id=workflow.flow_id, deleted=1, is_deleted=0, pk__gt=version.pk
    ).exists()


def select_workflow_current(scope, workflow, version_id, *, from_save=False):
    from astron_console.workflows.management_views import WRITE

    workflow = get_workflow(scope, workflow.flow_id, WRITE)
    with transaction.atomic():
        workflow = Workflow.objects.select_for_update().get(pk=workflow.pk)
        lock_version_space(scope.space_id)
        live_bots = Agent.objects.filter(is_delete=0).values("pk")
        bot_id = (
            WorkflowBot.objects.filter(flow_id=workflow.flow_id, bot_id__in=live_bots)
            .order_by("id")
            .values_list("bot_id", flat=True)
            .first()
        )
        if bot_id is None:
            bot_id = (
                enabled_channels(None, flow_id=workflow.flow_id)
                .filter(bot_id__in=live_bots)
                .order_by("id")
                .values_list("bot_id", flat=True)
                .first()
            )
        if bot_id is None and not (
            services.requires_approval(scope)
            and has_public_consumer(None, scope, "workflows", workflow.flow_id)
        ):
            version = workflow_version(workflow, version_id)
            if from_save and superseded_save(workflow, version):
                return version_result(workflow.current_version_id)
            workflow.current_version_id = version.pk
            workflow.save(update_fields=["current_version_id"])
            return version_result(version.pk)
    bot = (
        Agent.objects.filter(pk=bot_id, is_delete=0).first()
        if bot_id
        else services.bind_workflow(scope, workflow.pk)
    )
    if bot is None:
        raise Http404
    return change_current(scope, bot, version_id, workflow=workflow, from_save=from_save)


def change_current(scope, bot, version_id, *, workflow=None, from_save=False):
    with transaction.atomic():
        bot = Agent.objects.select_for_update().get(pk=bot.pk)
        if workflow is None:
            kind, resource_id = "agents", bot.pk
            version = AgentVersion.objects.filter(pk=number(version_id), agent_id=bot.pk).first()
            if version is None:
                raise Http404
            state, _ = AgentState.objects.get_or_create(agent_id=bot.pk)
            current = state.current_version_id
        else:
            workflow = Workflow.objects.select_for_update().get(pk=workflow.pk)
            kind, resource_id = "workflows", workflow.flow_id
            version = workflow_version(workflow, version_id)
            current = workflow.current_version_id
            if from_save and superseded_save(workflow, version):
                return version_result(current)
        active = enabled_channels(
            bot.pk, flow_id=workflow.flow_id if workflow is not None else None
        ).exists()
        lock_version_space(scope.space_id)
        if version.pk == current:
            return version_result(current)
        pending = services.requires_approval(scope) and has_public_consumer(
            bot.pk, scope, kind, resource_id
        )
        if not active and not pending:
            if workflow is None:
                state.current_version_id = version.pk
                state.save(update_fields=["current_version_id"])
            else:
                workflow.current_version_id = version.pk
                workflow.save(update_fields=["current_version_id"])
            return version_result(version.pk)
    candidate = services.create_candidate(scope, bot.pk, version.pk, workflow=workflow)
    return finish_change(scope, candidate, baseline=current)


@transaction.atomic
def finish_change(scope, candidate, *, baseline):
    bot = Agent.objects.select_for_update().get(pk=candidate.bot_id)
    if candidate.resource_kind == "workflow":
        lock_workflows([candidate.resource_id])
    lock_version_space(candidate.space_id)
    current = current_version_id(bot)
    if current != baseline:
        raise ValidationError("当前版本已变更，请刷新后重试")
    kind = "workflows" if candidate.resource_kind == "workflow" else "agents"
    if services.requires_approval(scope) and has_public_consumer(
        bot.pk, scope, kind, candidate.resource_id
    ):
        previous = (
            Approval.objects.filter(
                resource_id=str(bot.pk),
                space_id=scope.space_id,
                requester_uid=scope.uid,
                publish_type=CURRENT,
                approval_status="PENDING",
                deleted=0,
                candidate__version_id=candidate.version_id,
            )
            .order_by("-id")
            .first()
        )
        if previous and parsed(previous.publish_snapshot).get("baseVersionId") == baseline:
            return version_result(current, previous)
        approval = Approval.objects.create(
            space_id=scope.space_id,
            resource_id=str(bot.pk),
            resource_name=bot.bot_name,
            publish_type=CURRENT,
            target_hash=hashlib.sha256(f"{bot.pk}:{CURRENT}:{scope.uid}".encode()).hexdigest(),
            requester_uid=scope.uid,
            candidate=candidate,
            publish_snapshot=json.dumps({"baseVersionId": baseline}),
        )
        return version_result(current, approval)
    services.validate_activation_dependencies(candidate, services.validate_candidate(candidate))
    promote_candidate(candidate)
    return version_result(candidate.version_id)


def activate_approval(row):
    if row.publish_type != CURRENT:
        services._activate(
            row.candidate,
            row.publish_type,
            row.target_id,
            initial_app_id=services.approval_initial_app(row),
        )
        return
    bot = Agent.objects.select_for_update().get(pk=row.candidate.bot_id)
    if row.candidate.resource_kind == "workflow":
        lock_workflows([row.candidate.resource_id])
    lock_version_space(row.candidate.space_id)
    baseline = parsed(row.publish_snapshot).get("baseVersionId")
    if current_version_id(bot) != baseline:
        raise ValidationError("当前版本已变更，请重新提交版本切换申请")
    services.validate_activation_dependencies(
        row.candidate, services.validate_candidate(row.candidate)
    )
    promote_candidate(row.candidate)
