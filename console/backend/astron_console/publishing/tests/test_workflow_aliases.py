import importlib
import json
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import patch

from django.apps import apps
from django.core.exceptions import PermissionDenied
from django.db import connection, transaction
from django.http import Http404
from django.test import TestCase
from django.utils import timezone

from astron_console.accounts.models import User, UserProfile
from astron_console.agents.definitions import READ, WRITE
from astron_console.agents.models import Agent
from astron_console.publishing import api_access, services
from astron_console.publishing.current_versions import activate_approval
from astron_console.publishing.models import (
    App,
    Approval,
    Publication,
    PublicationCandidate,
    PublicRunGrant,
)
from astron_console.publishing.runtime_authorization import check_grant
from astron_console.spaces.models import Space, SpaceMember, SpacePermission
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.authorization import EXECUTE
from astron_console.workflows.management_views import WRITE as WORKFLOW_WRITE
from astron_console.workflows.models import Workflow, WorkflowVersion
from astron_console.workflows.protocol import starter_graph


class WorkflowAliasesTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user(id="alias-owner", username="alias-owner")
        UserProfile.objects.create(uid=self.owner.pk, username=self.owner.username)
        self.scope = ResourceScope(self.owner.pk, None, None)
        graph = starter_graph()
        self.workflow = Workflow.objects.create(
            uid=self.owner.pk,
            app_id="workflow-app",
            flow_id="workflow",
            name="Workflow",
            data=json.dumps(graph),
        )
        self.bot = services.bind_workflow(self.scope, self.workflow.pk)
        # Some legacy workflow proxies lack a WorkflowBot join row.
        self.alias = Agent.objects.create(
            uid=self.owner.pk,
            bot_name="Legacy alias",
            version=3,
            maas_bot_id=self.workflow.flow_id,
        )

    def candidate(self, bot, name, scope=None):
        scope = scope or self.scope
        graph = json.loads(self.workflow.data)
        graph["nodes"][0]["data"]["label"] = name
        version = WorkflowVersion.objects.create(
            flow_id=self.workflow.flow_id, version_num=name, data=json.dumps(graph)
        )
        return PublicationCandidate.objects.create(
            bot_id=bot.pk,
            resource_kind="workflow",
            resource_id=self.workflow.flow_id,
            version_id=version.pk,
            definition={"graph": graph, "botName": name},
            owner_uid=scope.uid,
            space_id=scope.space_id,
            created_by=scope.uid,
        )

    def test_migration_unifies_alias_versions_and_preserves_historic_run(self):
        former = self.candidate(self.alias, "former")
        selected = self.candidate(self.bot, "selected")
        alias_pub = Publication.objects.create(
            bot_id=self.alias.pk,
            channel="API",
            target_id="client-app",
            candidate=former,
            update_time=timezone.now() - timedelta(minutes=1),
        )
        publication = Publication.objects.create(
            bot_id=self.bot.pk,
            channel="MARKET",
            candidate=selected,
        )
        grant = PublicRunGrant.objects.create(
            publication=alias_pub,
            candidate=former,
            run_id="legacy-run",
            caller_uid=self.owner.pk,
        )
        migration = importlib.import_module(
            "astron_console.publishing.migrations.0006_shared_current_version"
        )
        migration.populate_current_versions(apps, SimpleNamespace(connection=connection))

        self.workflow.refresh_from_db()
        self.assertEqual(self.workflow.current_version_id, selected.version_id)
        for row in [alias_pub, publication]:
            row.refresh_from_db()
            self.assertEqual(row.candidate.version_id, selected.version_id)
            self.assertEqual(row.candidate.definition, selected.definition)
            self.assertEqual(row.candidate.bot_id, row.bot_id)
        channel = Publication.objects.get(bot_id=self.alias.pk, channel="API", target_id="")
        self.assertEqual(channel.candidate_id, alias_pub.candidate_id)
        self.assertEqual(
            services.require_publication(
                publication_id=grant.publication_id, candidate_id=grant.candidate_id
            ).candidate_id,
            former.pk,
        )

    @patch("astron_console.publishing.services.validate_graph")
    def test_current_selection_requires_approval_for_a_public_alias(self, _validate_graph):
        space = Space.objects.create(name="Alias space", uid=self.owner.pk)
        member = User.objects.create_user(id="alias-member", username="alias-member")
        UserProfile.objects.create(uid=member.pk, username=member.username)
        SpaceMember.objects.create(space_id=space.pk, uid=self.owner.pk, role=1)
        SpaceMember.objects.create(space_id=space.pk, uid=member.pk, role=3)
        for key in (READ, WRITE, WORKFLOW_WRITE, EXECUTE):
            SpacePermission.objects.update_or_create(
                permission_key=key, defaults={"owner": True, "admin": True, "member": True}
            )
        self.workflow.space_id = space.pk
        self.workflow.save(update_fields=["space_id"])
        Agent.objects.filter(pk__in=[self.bot.pk, self.alias.pk]).update(space_id=space.pk)
        former = self.candidate(self.alias, "former", ResourceScope(self.owner.pk, space.pk, None))
        publication = services._activate(former, "MARKET")
        member_scope = ResourceScope(member.pk, space.pk, None)
        selected = self.candidate(self.bot, "selected", member_scope)
        result = services.select_workflow_current(member_scope, self.workflow, selected.version_id)
        self.assertTrue(result["approvalRequired"])
        self.assertEqual(result["currentVersionId"], former.version_id)
        publication.refresh_from_db()
        self.assertEqual(publication.candidate_id, former.pk)
        with transaction.atomic():
            activate_approval(Approval.objects.get(pk=result["approvalId"]))
        publication.refresh_from_db()
        self.assertEqual(publication.candidate.version_id, selected.version_id)
        self.assertEqual(publication.candidate.bot_id, self.alias.pk)

    def test_activation_and_offline_share_workflow_projection(self):
        former = self.candidate(self.alias, "former")
        alias_pub = services._activate(former, "MARKET")
        selected = self.candidate(self.bot, "selected")
        services._activate(selected, "API")

        alias_pub.refresh_from_db()
        self.assertEqual(alias_pub.candidate.bot_id, self.alias.pk)
        self.assertEqual(alias_pub.candidate.version_id, selected.version_id)
        services.offline(self.scope, self.bot.pk, "API")
        self.workflow.refresh_from_db()
        self.assertEqual(self.workflow.status, 1)
        self.assertEqual(self.workflow.current_version_id, selected.version_id)
        self.assertEqual(json.loads(self.workflow.published_data), selected.definition["graph"])

    def test_api_authorization_and_channel_state_follow_the_workflow(self):
        app = App.objects.create(uid=self.owner.pk, app_id="shared", app_name="Shared")
        first = self.candidate(self.bot, "first")
        first_grant = services._activate(first, "API", app.app_id)
        second = self.candidate(self.alias, "second")
        # Retained data can contain more than one grant for the same OAuth application and flow.
        services._activate(second, "API")
        alias_grant = Publication.objects.create(
            bot_id=self.alias.pk, channel="API", target_id=app.app_id, candidate=second
        )
        old_run = PublicRunGrant.objects.create(
            publication=alias_grant,
            candidate=second,
            run_id="old-api-run",
            caller_uid="api-caller",
            identity_kind="api",
            app_id=app.app_id,
        )
        self.assertTrue(
            api_access.applications(self.scope, self.bot.pk)["applications"][0]["authorized"]
        )
        api_access.change(self.scope, self.bot.pk, app.app_id, "REVOKE")
        with self.assertRaises(Http404):
            services.require_publication(
                flow_id=self.workflow.flow_id, channel="API", app_id=app.app_id
            )
        first_grant.refresh_from_db()
        alias_grant.refresh_from_db()
        self.assertFalse(first_grant.active)
        self.assertFalse(alias_grant.active)
        api_access.change(self.scope, self.alias.pk, app.app_id, "GRANT")
        self.assertEqual(check_grant(old_run).pk, alias_grant.pk)

        services.offline(self.scope, self.bot.pk, "API")
        self.assertFalse(api_access.applications(self.scope, self.alias.pk)["enabled"])
        with self.assertRaises(Http404):
            services.require_publication(
                flow_id=self.workflow.flow_id, channel="API", app_id=app.app_id
            )
        with self.assertRaises(PermissionDenied):
            check_grant(old_run)

        reenabled = self.candidate(self.bot, "reenabled")
        services._activate(reenabled, "API")
        self.assertTrue(api_access.applications(self.scope, self.alias.pk)["enabled"])
        selected = services.require_publication(
            flow_id=self.workflow.flow_id, channel="API", app_id=app.app_id
        )
        self.assertEqual(selected.candidate.version_id, reenabled.version_id)
        self.assertEqual(check_grant(old_run).candidate_id, second.pk)
