from unittest.mock import patch

from django.http import Http404
from django.test import TestCase, override_settings

from astron_console.accounts.models import User, UserProfile
from astron_console.agents.definitions import READ, WRITE
from astron_console.agents.models import Agent, AgentVersion
from astron_console.publishing import services
from astron_console.publishing.models import App, Approval, BotAPI, Publication
from astron_console.resources.models import Model
from astron_console.spaces.models import Space, SpaceMember, SpacePermission
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.management_views import create_workflow


@override_settings(ROOT_URLCONF="astron_console.publishing.urls")
class ApiAccessTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user(id="owner", username="owner")
        self.admin = User.objects.create_user(id="admin", username="admin")
        self.member = User.objects.create_user(id="member", username="member")
        for user in (self.owner, self.admin, self.member):
            UserProfile.objects.create(uid=user.pk, username=user.username)
        self.space = Space.objects.create(name="team", uid=self.owner.pk)
        for user, role in ((self.owner, 1), (self.admin, 2), (self.member, 3)):
            SpaceMember.objects.create(space_id=self.space.pk, uid=user.pk, role=role)
        for key in (READ, WRITE):
            SpacePermission.objects.update_or_create(
                permission_key=key, defaults={"owner": True, "admin": True, "member": True}
            )
        self.model = Model.objects.create(
            uid=self.owner.pk,
            space_id=self.space.pk,
            name="model",
            provider="openai",
            domain="model",
        )
        self.scope = ResourceScope(self.owner.pk, self.space.pk, None)
        self.headers = {"HTTP_SPACE_ID": str(self.space.pk)}
        self.app = App.objects.create(
            uid=self.owner.pk,
            app_id="key-owner",
            app_name="owner integration",
            app_key="example-key",
            app_secret="example-secret",
        )
        self.other_app = App.objects.create(
            uid=self.admin.pk, app_id="key-admin", app_name="admin integration", app_secret="other"
        )
        self.client.force_login(self.owner)

    def agent(self, name):
        return Agent.objects.create(
            uid=self.owner.pk, bot_name=name, space_id=self.space.pk, model_id=self.model.pk
        )

    def change(self, bot, app, action="GRANT"):
        return self.client.post(
            f"/publish/bots/{bot.pk}/api-applications",
            {"appId": app.app_id, "action": action},
            content_type="application/json",
            **self.headers,
        )

    def get_info(self, bot, **params):
        return self.client.get(
            "/publish-api/get-bot-api-info", {"botId": bot.pk, **params}, **self.headers
        ).json()["data"]

    def grants(self, bot):
        return self.client.get(f"/publish/bots/{bot.pk}/api-applications", **self.headers)

    @patch("astron_console.publishing.services.validate_graph")
    def test_reuse_app_authorization_across_resources_with_independent_revocation(self, validate):
        first = self.agent("first")
        workflow = create_workflow(self.scope, {"name": "second"})
        second = services.bind_workflow(self.scope, workflow.pk)
        self.assertEqual(self.change(first, self.app).status_code, 400)
        for bot in (first, second):
            result = services.submit(self.scope, bot.pk, "API")
            self.assertFalse(
                Publication.objects.filter(bot_id=bot.pk, target_id=self.app.app_id).exists()
            )
            self.assertEqual(
                self.get_info(bot, metadataOnly="true")["versionId"], result["versionId"]
            )
            self.assertEqual(self.change(bot, self.app).status_code, 200)
            self.assertEqual(
                services.require_publication(
                    bot_id=bot.pk, channel="API", app_id=self.app.app_id
                ).candidate_id,
                result["candidateId"],
            )
        self.assertFalse(BotAPI.objects.filter(app_id=self.app.app_id).exists())
        self.assertEqual(self.change(first, self.app, "REVOKE").status_code, 200)
        with self.assertRaises(Http404):
            services.require_publication(bot_id=first.pk, channel="API", app_id=self.app.app_id)
        self.assertIsNone(self.get_info(first, appId=self.app.app_id))
        self.assertEqual(
            self.get_info(second, appId=self.app.app_id)["appSecret"], self.app.app_secret
        )
        self.assertEqual(
            services.require_publication(
                flow_id=workflow.flow_id, channel="API", app_id=self.app.app_id
            ).bot_id,
            second.pk,
        )

    def test_api_offline_preserves_app_grants_for_reenable(self):
        bot = self.agent("paused")
        services.submit(self.scope, bot.pk, "API")
        self.assertEqual(self.change(bot, self.app).status_code, 200)
        services.offline(self.scope, bot.pk, "API")
        state = self.grants(bot).json()["data"]
        self.assertFalse(state["enabled"])
        self.assertTrue(state["applications"][0]["authorized"])
        with self.assertRaises(Http404):
            services.require_publication(bot_id=bot.pk, channel="API", app_id=self.app.app_id)
        enabled = services.submit(self.scope, bot.pk, "API")
        self.assertEqual(
            self.get_info(bot, appId=self.app.app_id)["versionId"], enabled["versionId"]
        )

    def test_admin_republish_changes_app_version_and_preserves_owner_only_credentials(self):
        bot = self.agent("original")
        services.submit(self.scope, bot.pk, "API")
        self.assertEqual(self.change(bot, self.app).status_code, 200)
        self.assertEqual(self.change(bot, self.other_app).status_code, 403)
        self.client.force_login(self.member)
        self.assertFalse(self.grants(bot).json()["data"]["canManage"])
        self.assertEqual(self.change(bot, self.app, "REVOKE").status_code, 403)
        self.client.force_login(self.admin)
        admin_scope = ResourceScope(self.admin.pk, self.space.pk, None)
        bot.bot_name = "updated"
        bot.save(update_fields=["bot_name"])
        updated = services.submit(admin_scope, bot.pk, "MARKET")
        self.assertIsNone(self.get_info(bot, appId=self.app.app_id))
        self.assertEqual(self.get_info(bot, metadataOnly="true")["versionId"], updated["versionId"])
        self.assertNotIn("appSecret", self.grants(bot).content.decode())
        self.client.force_login(self.owner)
        self.assertEqual(
            self.get_info(bot, appId=self.app.app_id)["versionId"], updated["versionId"]
        )
        self.assertEqual(
            self.get_info(bot, appId=self.app.app_id)["appSecret"], self.app.app_secret
        )
        self.assertIn("no-store", self.client.get("/publish-api/app-list")["Cache-Control"])

        self.client.force_login(self.admin)
        self.assertEqual(self.change(bot, self.app, "REVOKE").status_code, 200)
        self.assertFalse(
            Publication.objects.get(bot_id=bot.pk, channel="API", target_id=self.app.app_id).active
        )

    def publish_with_app(self, bot, app):
        return self.client.post(
            f"/publish/bots/{bot.pk}",
            {"publishType": "API", "publishData": {"initialAppId": app.app_id}},
            content_type="application/json",
            **self.headers,
        )

    def test_publish_authorizes_selected_app_atomically(self):
        bot = self.agent("inline publish")
        self.assertEqual(self.publish_with_app(bot, self.other_app).status_code, 403)
        self.assertFalse(Publication.objects.filter(bot_id=bot.pk).exists())
        self.assertFalse(AgentVersion.objects.filter(agent_id=bot.pk).exists())
        with patch("astron_console.publishing.api_access.grant_application", side_effect=Http404):
            self.assertEqual(self.publish_with_app(bot, self.app).status_code, 404)
        self.assertFalse(Publication.objects.filter(bot_id=bot.pk).exists())

        response = self.publish_with_app(bot, self.app)
        self.assertEqual(response.status_code, 200, response.content)
        published = response.json()["data"]
        self.assertEqual(
            self.get_info(bot, appId=self.app.app_id)["appSecret"], self.app.app_secret
        )
        self.assertFalse(BotAPI.objects.filter(bot_id=bot.pk).exists())

        self.client.force_login(self.admin)
        self.assertIsNone(self.get_info(bot, appId=self.app.app_id))
        self.assertEqual(self.change(bot, self.other_app).status_code, 200)
        self.assertEqual(
            self.get_info(bot, appId=self.other_app.app_id)["versionId"], published["versionId"]
        )
        self.assertEqual(
            set(Publication.objects.filter(bot_id=bot.pk).values_list("candidate_id", flat=True)),
            {published["candidateId"]},
        )

    def test_member_app_grant_waits_for_publish_approval(self):
        bot = self.agent("approval")
        app = App.objects.create(uid=self.member.pk, app_id="member-app", app_name="member")
        self.client.force_login(self.member)
        response = self.publish_with_app(bot, app)
        self.assertEqual(response.status_code, 200, response.content)
        result = response.json()["data"]
        self.assertTrue(result["approvalRequired"])
        self.assertTrue(self.grants(bot).json()["data"]["pendingApproval"])
        self.assertFalse(Publication.objects.filter(bot_id=bot.pk).exists())
        self.assertEqual(
            self.publish_with_app(bot, app).json()["data"]["approvalId"], result["approvalId"]
        )

        self.client.force_login(self.admin)
        approval = Approval.objects.get(pk=result["approvalId"])
        detail = self.client.get(f"/publish/approvals/{approval.pk}", **self.headers)
        self.assertEqual(detail.json()["data"]["initialAppId"], app.app_id)
        response = self.client.post(
            f"/publish/approvals/{approval.pk}/approve",
            {},
            content_type="application/json",
            **self.headers,
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            services.require_publication(
                bot_id=bot.pk, channel="API", app_id=app.app_id
            ).candidate_id,
            approval.candidate_id,
        )

    def test_legacy_binding_endpoint_grants_access_without_publishing(self):
        bot = self.agent("legacy")
        values = {"botId": bot.pk, "appId": self.app.app_id, "versionId": 999999}

        def request():
            return self.client.post(
                "/publish-api/create-bot-api",
                values,
                content_type="application/json",
                **self.headers,
            )

        self.assertEqual(request().status_code, 400)
        current = services.submit(self.scope, bot.pk, "API")
        self.assertEqual(request().json()["data"]["versionId"], current["versionId"])
        with (
            patch("astron_console.publishing.tenant.authenticate", return_value=self.app),
            patch("astron_console.publishing.public_runtime.prepare_public") as prepare,
            patch("astron_console.publishing.public_runtime.response_for", return_value={}),
        ):
            response = self.client.post(
                "/agent/v1/chat/completions",
                {"bot_id": bot.pk, "message": "test"},
                content_type="application/json",
            )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(prepare.call_args.args[0].candidate_id, current["candidateId"])
        self.assertEqual(prepare.call_args.kwargs["app_id"], self.app.app_id)
