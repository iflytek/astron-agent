from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.http import Http404
from django.test import TestCase, override_settings
from django.urls import include, path

from astron_console.accounts.models import User, UserProfile
from astron_console.agents.definitions import READ, WRITE, definition
from astron_console.agents.models import Agent, AgentState, AgentVersion
from astron_console.agents.super_definitions import SUPER_AGENT_VERSION
from astron_console.channels.models import WechatAuthorization
from astron_console.knowledge.models import Document, Repo
from astron_console.publishing import public_runtime, services, super_release
from astron_console.publishing.models import App, Approval, Publication
from astron_console.resources.models import Model
from astron_console.spaces.models import Space, SpaceMember, SpacePermission
from astron_console.spaces.permissions import ResourceScope

urlpatterns = [
    path("", include("astron_console.publishing.urls")),
    path("", include("astron_console.channels.urls")),
]


@override_settings(ROOT_URLCONF=__name__, CONSOLE_PUBLIC_ORIGIN="https://console.example")
class SuperReleaseTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user(id="owner", username="owner")
        UserProfile.objects.create(uid=self.owner.pk, username=self.owner.username)
        self.client.force_login(self.owner)
        self.scope = ResourceScope(self.owner.pk, None, None)
        self.model = self.create_model()
        self.member = Agent.objects.create(
            uid=self.owner.pk, bot_name="Researcher", model_id=self.model.pk, prompt="first"
        )
        self.save_member_version()
        self.bot = Agent.objects.create(
            uid=self.owner.pk,
            bot_name="Research router",
            version=SUPER_AGENT_VERSION,
            model_id=self.model.pk,
        )
        AgentState.objects.create(
            agent_id=self.bot.pk,
            config={"members": [{"agentId": self.member.pk, "responsibility": "Research"}]},
        )

    def save_member_version(self):
        version = AgentVersion.objects.create(
            agent_id=self.member.pk,
            definition=definition(self.member),
            created_by=self.owner.pk,
        )
        AgentState.objects.update_or_create(
            agent_id=self.member.pk, defaults={"current_version_id": version.pk}
        )

    def test_cannot_publish_with_unsaved_member(self):
        AgentState.objects.filter(agent_id=self.member.pk).update(current_version_id=None)
        with self.assertRaisesMessage(ValidationError, "尚无当前版本"):
            services.submit(self.scope, self.bot.pk, "MARKET")

    def create_model(self, name="Test model"):
        return Model.objects.create(
            uid=self.owner.pk, name=name, url="https://example.com", api_key="credential"
        )

    def test_publication_uses_saved_timeout_snapshot(self):
        state = AgentState.objects.get(agent_id=self.bot.pk)
        state.config["timeoutSeconds"] = 1200
        state.config["members"][0]["timeoutSeconds"] = 750
        state.save(update_fields=["config"])
        candidate = services.create_candidate(self.scope, self.bot.pk)
        state.config.pop("timeoutSeconds")
        state.config["members"][0].pop("timeoutSeconds")
        state.save(update_fields=["config"])
        candidate.refresh_from_db()
        self.assertEqual(candidate.definition["timeoutSeconds"], 1200)
        self.assertEqual(candidate.definition["members"][0]["timeoutSeconds"], 750)
        self.assertIsNone(super_release.snapshot(self.scope, self.bot)["timeoutSeconds"])

    def test_publish_response_uses_the_activated_versions_chat_capabilities(self):
        image = self.create_model("Image generator")
        Model.objects.filter(pk=image.pk).update(operation="image")
        Model.objects.filter(pk=self.model.pk).update(
            capability_evidence={"imageInput": "supported", "audioInput": "unsupported"}
        )
        state = AgentState.objects.get(agent_id=self.bot.pk)
        state.config["generationModels"] = {"image": image.pk}
        state.save(update_fields=["config"])
        candidate = services.create_candidate(self.scope, self.bot.pk)

        # Another save can land between freezing the candidate and activating it.
        state.config["generationModels"] = {}
        state.save(update_fields=["config"])
        draft_router = self.create_model("New router")
        Model.objects.filter(pk=draft_router.pk).update(
            capability_evidence={"audioInput": "supported"}
        )
        Agent.objects.filter(pk=self.bot.pk).update(model_id=draft_router.pk)
        with patch.object(services, "create_candidate", return_value=candidate):
            response = self.client.post(
                f"/publish/bots/{self.bot.pk}",
                {"publishType": "MARKET"},
                content_type="application/json",
            )
        self.assertEqual(response.status_code, 200, response.content)
        result = response.json()["data"]
        state.refresh_from_db()
        self.assertEqual(result["versionId"], state.current_version_id)
        self.assertEqual(
            result["publishedChat"],
            {
                "chatMediaCapabilities": {"imageInput": "supported", "audioInput": "unsupported"},
                "currentGenerationOperations": ["image"],
            },
        )

    def test_browser_and_wechat_release_reject_stale_draft_revision(self):
        url = f"/publish/bots/{self.bot.pk}"
        details = self.client.get(url).json()["data"]
        expected_revision = details["revision"]
        self.assertEqual(details["members"][0]["agentId"], self.member.pk)
        AgentState.objects.filter(agent_id=self.bot.pk).update(revision=expected_revision + 1)
        response = self.client.post(
            url,
            {"publishType": "MARKET", "publishData": {"expectedRevision": expected_revision}},
            content_type="application/json",
        )
        self.assertEqual(response.status_code, 409, response.content)
        self.assertFalse(AgentVersion.objects.filter(agent_id=self.bot.pk).exists())
        with (
            patch("astron_console.channels.wechat.clients.configuration"),
            patch("astron_console.channels.wechat.clients.pre_auth_code") as pre_auth,
        ):
            response = self.client.post(
                "/api/wx/auth-url",
                {
                    "appid": "public-account",
                    "botId": self.bot.pk,
                    "expectedRevision": expected_revision,
                },
                content_type="application/json",
            )
        self.assertEqual(response.status_code, 409, response.content)
        self.assertFalse(WechatAuthorization.objects.exists())
        pre_auth.assert_not_called()
        response = self.client.post(
            url,
            {"publishType": "MARKET", "publishData": {"expectedRevision": expected_revision + 1}},
            content_type="application/json",
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertTrue(Publication.objects.filter(bot_id=self.bot.pk, channel="MARKET").exists())

    def test_market_and_api_projections_use_super_agent_kind(self):
        App.objects.bulk_create(
            [
                App(
                    uid=self.owner.pk,
                    app_id=app_id,
                    app_key=app_id,
                    app_secret="secret",
                    app_name=app_id,
                )
                for app_id in ("one", "two")
            ]
        )
        services.submit(self.scope, self.bot.pk, "MARKET")
        services.submit(self.scope, self.bot.pk, "API", target_id="one")
        services.submit(self.scope, self.bot.pk, "API", target_id="two")
        self.assertEqual(AgentVersion.objects.filter(agent_id=self.member.pk).count(), 1)
        market = self.client.get("/bot/page", {"resourceKind": "super-agent"}).json()["data"]
        self.assertEqual(
            [(row["resourceKind"], row["version"]) for row in market["records"]],
            [("super-agent", SUPER_AGENT_VERSION)],
        )
        self.assertNotIn("memberAccess", market["records"][0])
        self.assertNotIn("members", market["records"][0])
        catalog = self.client.get(
            "/publish/bots", {"includeWorkflows": "true", "resourceKind": "super-agent"}
        ).json()["data"]
        self.assertEqual([row["botId"] for row in catalog["records"]], [self.bot.pk])
        info = self.client.get(
            "/publish-api/get-bot-api-info", {"botId": self.bot.pk, "appId": "one"}
        ).json()["data"]
        self.assertTrue(info["serviceUrl"].endswith("/agent/v1/chat/completions"))
        self.assertEqual(info["requestExample"]["bot_id"], self.bot.pk)
        services.offline(self.scope, self.bot.pk, "API", "one")
        with self.assertRaises(Http404):
            services.require_publication(bot_id=self.bot.pk, channel="API", app_id="one")
        self.assertTrue(
            services.require_publication(bot_id=self.bot.pk, channel="API", app_id="two").active
        )

    def test_member_edits_are_live_within_approved_resources(self):
        published = services.submit(self.scope, self.bot.pk, "MARKET")
        publication = Publication.objects.get(pk=published["publicationId"])
        allowed = publication.candidate.definition["memberAccess"][str(self.member.pk)]
        self.member.prompt = "latest ordinary agent prompt"
        self.member.save(update_fields=["prompt"])
        self.assertEqual(
            super_release.member_definition(self.scope, self.member.pk)["prompt"], "first"
        )
        self.save_member_version()
        frozen = super_release.member_definition(self.scope, self.member.pk)
        self.assertEqual(frozen["prompt"], self.member.prompt)
        self.assertEqual(
            super_release.authorized_member(self.scope, frozen, allowed),
            {"agents": {}, "workflows": {}},
        )
        self.member.model_id = self.create_model("unapproved").pk
        self.member.save(update_fields=["model_id"])
        self.save_member_version()
        frozen = super_release.member_definition(self.scope, self.member.pk)
        with self.assertRaises(PermissionDenied):
            super_release.authorized_member(self.scope, frozen, allowed)
        self.assertTrue(services.require_publication(bot_id=self.bot.pk).active)
        detail = self.client.get(f"/publish/bots/{self.bot.pk}").json()["data"]
        self.assertFalse(detail["publications"][0]["memberStatus"][0]["available"])
        self.assertNotIn("memberAccess", detail["publications"][0])

    def test_public_run_pins_its_member_version_before_streaming(self):
        services.submit(self.scope, self.bot.pk, "MARKET")
        market = services.require_publication(bot_id=self.bot.pk)
        run, _, _ = public_runtime.prepare_public(market, self.owner.pk, {"message": "run"})
        first = run.definition["memberSnapshots"][str(self.member.pk)]
        self.member.prompt = "another saved version"
        self.member.save(update_fields=["prompt"])
        self.save_member_version()
        latest, _, _ = public_runtime.prepare_public(market, self.owner.pk, {"message": "run"})
        second = latest.definition["memberSnapshots"][str(self.member.pk)]
        self.assertEqual(first["definition"]["prompt"], "first")
        self.assertEqual(second["definition"]["prompt"], self.member.prompt)
        self.assertNotEqual(first["versionId"], second["versionId"])

    def test_publication_checks_members_searchable_knowledge(self):
        repo = Repo.objects.create(user_id=self.owner.pk, core_repo_id="knowledge")
        AgentState.objects.filter(agent_id=self.member.pk).update(config={"repoIds": [repo.pk]})
        self.save_member_version()
        with self.assertRaisesMessage(ValidationError, "知识库没有可检索的已启用文档"):
            services.submit(self.scope, self.bot.pk, "MARKET")
        self.assertFalse(Publication.objects.exists())

        doc = Document.objects.create(repo_id=repo.pk, uuid="entry", enabled=1)
        result = services.submit(self.scope, self.bot.pk, "MARKET")
        doc.enabled = 0
        doc.save(update_fields=["enabled"])
        detail = self.client.get(f"/publish/bots/{self.bot.pk}").json()["data"]
        self.assertEqual(detail["publications"][0]["id"], result["publicationId"])
        member = detail["publications"][0]["memberStatus"][0]
        self.assertFalse(member["available"])
        self.assertEqual(member["unavailableReason"], "知识库没有可检索的已启用文档")

    def test_approval_uses_super_agent_snapshot_and_revalidates_member_resources(self):
        member = User.objects.create_user(id="editor", username="editor")
        UserProfile.objects.create(uid=member.pk, username=member.username)
        space = Space.objects.create(name="team", uid=self.owner.pk)
        SpaceMember.objects.create(space_id=space.pk, uid=self.owner.pk, role=1)
        SpaceMember.objects.create(space_id=space.pk, uid=member.pk, role=3)
        for key in [READ, WRITE, "ModelController_list_POST"]:
            SpacePermission.objects.update_or_create(
                permission_key=key, defaults={"owner": True, "member": True}
            )
        Agent.objects.filter(pk__in=[self.member.pk, self.bot.pk]).update(space_id=space.pk)
        Model.objects.filter(pk=self.model.pk).update(space_id=space.pk)
        scope = ResourceScope(member.pk, space.pk, None)
        result = services.submit(scope, self.bot.pk, "MARKET")
        approval = Approval.objects.get(pk=result["approvalId"])
        self.assertFalse(Publication.objects.exists())
        self.assertEqual(services.submit(scope, self.bot.pk, "MARKET"), result)
        self.bot.bot_name = "unsent change"
        self.bot.save(update_fields=["bot_name"])
        with self.assertRaisesMessage(ValidationError, "请撤回原申请后重新提交"):
            services.submit(scope, self.bot.pk, "MARKET")
        original_version = AgentState.objects.get(agent_id=self.member.pk).current_version_id
        other_model = self.create_model("not approved")
        Model.objects.filter(pk=other_model.pk).update(space_id=space.pk)
        self.member.model_id = other_model.pk
        self.member.save(update_fields=["model_id"])
        version = AgentVersion.objects.create(
            agent_id=self.member.pk, definition=definition(self.member), created_by=member.pk
        )
        requested = services.select_current(scope, self.member.pk, version.pk)
        self.assertTrue(requested["approvalRequired"])
        self.assertEqual(requested["currentVersionId"], original_version)
        # Simulate a version promoted by another authorized operation before review.
        AgentState.objects.filter(agent_id=self.member.pk).update(current_version_id=version.pk)
        url = f"/publish/approvals/{approval.pk}/approve"
        headers = {"HTTP_SPACE_ID": str(space.pk)}
        response = self.client.post(url, {}, content_type="application/json", **headers)
        self.assertEqual(response.status_code, 400, response.content)
        self.assertFalse(Publication.objects.exists())
        self.member.model_id = self.model.pk
        self.member.save(update_fields=["model_id"])
        AgentState.objects.filter(agent_id=self.member.pk).update(
            current_version_id=original_version
        )
        response = self.client.post(url, {}, content_type="application/json", **headers)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            Publication.objects.get().candidate.definition["botName"], "Research router"
        )
        self.assertTrue(services.require_publication(bot_id=self.bot.pk).active)
