"""Application authorization for resources with a published API."""

import logging

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.db.models import Exists, OuterRef, Q
from django.utils import timezone

from astron_console.agents.super_definitions import SUPER_AGENT_VERSION

from . import services
from .models import App, Publication

logger = logging.getLogger(__name__)


def channels():
    return Publication.objects.filter(channel="API", target_id="", active=True)


def grants():
    return Publication.objects.filter(channel="API", active=True).exclude(target_id="")


def callable_grants():
    workflow_channels = channels().filter(
        candidate__resource_kind="workflow",
        candidate__resource_id=OuterRef("candidate__resource_id"),
    )
    agent_channels = channels().filter(bot_id=OuterRef("bot_id"))
    return grants().filter(
        Q(Exists(workflow_channels), candidate__resource_kind="workflow")
        | (~Q(candidate__resource_kind="workflow") & Exists(agent_channels))
    )


def for_bot(query, bot):
    if bot.version not in {1, SUPER_AGENT_VERSION}:
        flow_id = services.workflow_flow_id(bot)
        if flow_id:
            return query.filter(candidate__resource_kind="workflow", candidate__resource_id=flow_id)
    return query.filter(bot_id=bot.pk)


def assert_manage(scope, bot_id, *, lock=False):
    bot = services.get_bot(scope, bot_id, services.WRITE, lock=lock)
    services.assert_direct_publish(scope)
    return bot


def applications(scope, bot_id):
    bot = services.get_bot(scope, bot_id)
    authorized_ids = set(for_bot(grants(), bot).values_list("target_id", flat=True))
    try:
        assert_manage(scope, bot.pk)
    except PermissionDenied:
        can_manage = False
    else:
        can_manage = True
    visible_apps = Q(uid=scope.uid)
    if can_manage:
        # Compare native columns against values because retained and Console collations may differ.
        visible_apps |= Q(app_id__in=authorized_ids)
    requires_approval = services.requires_approval(scope)
    return {
        "enabled": for_bot(channels(), bot).exists(),
        "requiresApproval": requires_approval,
        "pendingApproval": bool(
            requires_approval and services.find_pending_approval(scope, bot, "API", "")
        ),
        "canManage": can_manage,
        "applications": [
            {
                "appId": app.app_id,
                "appName": app.app_name,
                "authorized": app.app_id in authorized_ids,
                "owned": app.uid == scope.uid,
            }
            for app in App.objects.filter(visible_apps, is_delete=0).order_by("app_name", "app_id")
        ],
    }


def require_owned_app(uid, app_id):
    if not App.objects.filter(uid=uid, app_id=app_id, is_delete=0).exists():
        raise PermissionDenied("应用不属于当前发布人")


def grant_application(bot, publication, app_id, now):
    """Grant access to the current version under the existing release locks."""
    from .current_versions import candidate_for_bot

    rows = list(for_bot(Publication.objects.filter(channel="API", target_id=app_id), bot))
    if not rows:
        Publication.objects.create(
            bot_id=publication.bot_id,
            channel="API",
            target_id=app_id,
            candidate=publication.candidate,
            active=True,
            update_time=now,
        )
    for grant in rows:
        if not grant.active:
            grant.candidate = candidate_for_bot(publication.candidate, grant.bot_id)
            grant.active = True
            grant.update_time = now
            grant.save(update_fields=["candidate", "active", "update_time"])


@transaction.atomic
def change(scope, bot_id, app_id, action):
    from .current_versions import lock_workflows

    if action not in {"GRANT", "REVOKE"}:
        raise ValidationError("不支持的应用授权操作")
    bot = assert_manage(scope, bot_id, lock=True)
    if bot.version not in {1, SUPER_AGENT_VERSION}:
        lock_workflows([services.workflow_flow_id(bot)])
    publication = (
        for_bot(channels(), bot).select_related("candidate").order_by("-update_time", "-id").first()
    )
    app_grants = for_bot(Publication.objects.filter(channel="API", target_id=app_id), bot)
    now = timezone.now()
    if action == "GRANT":
        require_owned_app(scope.uid, app_id)
        if publication is None:
            raise ValidationError("请先启用 API 发布渠道")
        grant_application(bot, publication, app_id, now)
    else:
        app_grants.filter(active=True).update(active=False, update_time=now)
    logger.info(
        "API application authorization changed bot_id=%s app_id=%s action=%s uid=%s",
        bot.pk,
        app_id,
        action,
        scope.uid,
    )
    return {
        "appId": app_id,
        "authorized": action == "GRANT",
        "versionId": publication.candidate.version_id if publication else None,
    }
