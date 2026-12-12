import json

from django.test import TestCase, override_settings
from django.urls import path

from astron_console.accounts.models import User, UserProfile
from astron_console.agents import super_definitions
from astron_console.agents.conversation_models import AgentRun, AgentSession
from astron_console.agents.definitions import definition
from astron_console.agents.models import Agent, AgentState, AgentVersion
from astron_console.knowledge.models import Document, Repo
from astron_console.publishing.models import Approval, Publication, PublicationCandidate
from astron_console.resources.models import McpConfig, Model, Tool

urlpatterns = [
    path("super-agents", super_definitions.collection),
    path("super-agents/candidates", super_definitions.candidates),
    path("super-agents/models", super_definitions.models),
    path("super-agents/<int:agent_id>", super_definitions.item),
]


@override_settings(ROOT_URLCONF=__name__)
class SuperDefinitionTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(id="owner", username="owner")
        self.other = User.objects.create_user(id="other", username="other")
        UserProfile.objects.create(uid=self.user.pk, username=self.user.username)
        self.client.force_login(self.user)
        self.model = Model.objects.create(
            uid=self.user.pk, name="test", url="https://test.example", api_key="test-secret"
        )
        self.member = Agent.objects.create(
            uid=self.user.pk, bot_name="知识助理", model_id=self.model.pk
        )
        self.save_member_version()
        response = self.write("post", "/super-agents", {"name": "总助理"})
        self.assertEqual(response.status_code, 200, response.content)
        self.super_agent = response.json()["data"]
        self.path = f"/super-agents/{self.super_agent['id']}"

    def save_member_version(self):
        version = AgentVersion.objects.create(
            agent_id=self.member.pk,
            definition=definition(self.member),
            created_by=self.user.pk,
        )
        AgentState.objects.update_or_create(
            agent_id=self.member.pk, defaults={"current_version_id": version.pk}
        )

    def write(self, method, path, data):
        return getattr(self.client, method)(path, data, content_type="application/json")

    def test_config_and_current_availability(self):
        self.assertFalse(self.super_agent["ready"])
        response = self.write(
            "put",
            self.path,
            {
                "revision": self.super_agent["revision"],
                "modelId": self.model.pk,
                "members": [{"agentId": self.member.pk, "responsibility": "知识查找"}],
            },
        )
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()["data"]
        self.assertTrue(data["ready"])
        self.assertEqual(data["members"][0]["responsibility"], "知识查找")
        self.assertEqual(
            self.write(
                "put", self.path, {"revision": self.super_agent["revision"], "name": "new"}
            ).status_code,
            409,
        )
        self.member.is_delete = 1
        self.member.save(update_fields=["is_delete"])
        data = self.client.get(self.path).json()["data"]
        self.assertFalse(data["ready"])
        self.assertFalse(data["members"][0]["available"])
        self.assertEqual(data["members"][0]["agentId"], self.member.pk)
        response = self.write(
            "put",
            self.path,
            {
                "revision": data["revision"],
                "name": "总助理更新",
                "members": [{"agentId": self.member.pk, "responsibility": "知识查找"}],
            },
        )
        self.assertEqual(response.status_code, 200, response.content)

    @override_settings(AGENT_TIMEOUT_SECONDS=420)
    def test_timeout_configuration_preserves_omitted_values_and_allows_reset(self):
        current = self.client.get(self.path).json()["data"]
        self.assertIsNone(current["timeoutSeconds"])
        self.assertEqual(current["timeoutDefaults"]["runSeconds"], 420)
        self.assertEqual(current["timeoutDefaults"]["memberSeconds"], 120)
        update = {
            "revision": self.super_agent["revision"],
            "timeoutSeconds": 7200,
            "members": [
                {"agentId": self.member.pk, "responsibility": "查找资料", "timeoutSeconds": 3600}
            ],
        }
        response = self.write("put", self.path, update)
        self.assertEqual(response.status_code, 200, response.content)
        saved = response.json()["data"]
        self.assertEqual(saved["timeoutSeconds"], 7200)
        self.assertEqual(saved["members"][0]["timeoutSeconds"], 3600)

        legacy_member = {"agentId": self.member.pk, "responsibility": "整理资料"}
        response = self.write(
            "put", self.path, {"revision": saved["revision"], "members": [legacy_member]}
        )
        saved = response.json()["data"]
        self.assertEqual(saved["timeoutSeconds"], 7200)
        self.assertEqual(saved["members"][0]["timeoutSeconds"], 3600)
        response = self.write(
            "put",
            self.path,
            {
                "revision": saved["revision"],
                "timeoutSeconds": None,
                "members": [{**legacy_member, "timeoutSeconds": None}],
            },
        )
        self.assertEqual(response.status_code, 200, response.content)
        saved = self.client.get(self.path).json()["data"]
        self.assertIsNone(saved["timeoutSeconds"])
        self.assertIsNone(saved["members"][0]["timeoutSeconds"])

    def test_timeout_configuration_rejects_invalid_values_without_saving(self):
        for value in (0, -1, True, 12.5, "60"):
            for field in ("run", "member"):
                with self.subTest(value=value, field=field):
                    if field == "run":
                        change = {"timeoutSeconds": value}
                    else:
                        change = {"members": [{"agentId": self.member.pk, "timeoutSeconds": value}]}
                    response = self.write(
                        "put", self.path, {"revision": self.super_agent["revision"], **change}
                    )
                    self.assertEqual(response.status_code, 400, response.content)
        self.assertEqual(self.client.get(self.path).json()["data"], self.super_agent)

    def test_candidate_and_model_queries_preserve_scope_and_types(self):
        Agent.objects.create(uid=self.other.pk, bot_name="其他人", model_id=self.model.pk)
        Agent.objects.create(uid=self.user.pk, bot_name="工作流", version=3)
        incomplete = Agent.objects.create(uid=self.user.pk, bot_name="待配置")
        rows = self.client.get("/super-agents/candidates").json()["data"]["records"]
        self.assertEqual({row["agentId"] for row in rows}, {self.member.pk, incomplete.pk})
        self.assertFalse(next(row for row in rows if row["agentId"] == incomplete.pk)["available"])
        models = self.client.get("/super-agents/models")
        self.assertEqual(models.json()["data"], [{"id": self.model.pk, "name": self.model.name}])
        self.assertNotIn(b"test-secret", models.content)
        listing = self.client.get("/super-agents", {"name": "助理"}).json()["data"]
        self.assertEqual([row["id"] for row in listing["records"]], [self.super_agent["id"]])
        self.assertTrue(listing["canCreate"])

    def test_rejects_cross_owner_invalid_types_and_duplicate_members(self):
        other = Agent.objects.create(uid=self.other.pk, bot_name="其他人", model_id=self.model.pk)
        workflow = Agent.objects.create(uid=self.user.pk, bot_name="工作流", version=3)
        for member_ids, expected in [
            ([other.pk], 403),
            ([workflow.pk], 400),
            ([self.super_agent["id"]], 400),
            ([self.member.pk, self.member.pk], 400),
        ]:
            with self.subTest(member_ids=member_ids):
                response = self.write(
                    "put",
                    self.path,
                    {
                        "revision": self.super_agent["revision"],
                        "members": [{"agentId": mid} for mid in member_ids],
                    },
                )
                self.assertEqual(response.status_code, expected, response.content)
        self.assertEqual(
            AgentState.objects.get(agent_id=self.super_agent["id"]).config, {"members": []}
        )

    def test_candidate_checks_deterministic_execution_prerequisites(self):
        tool = Tool.objects.create(user_id=self.user.pk)
        mcp = McpConfig.objects.create(uid=self.user.pk)
        repo = Repo.objects.create(user_id=self.user.pk, core_repo_id="search")
        Document.objects.create(repo_id=repo.pk, enabled=1, uuid="")
        state = AgentState.objects.get(agent_id=self.member.pk)

        for tools, config, expected_reason in [
            ([tool.pk], {}, "工具缺少已同步版本"),
            ([], {"mcpServerIds": [mcp.pk]}, "MCP尚未配置服务地址"),
            ([], {"repoIds": [repo.pk]}, "知识库没有可检索的已启用文档"),
        ]:
            with self.subTest(expected_reason=expected_reason):
                self.member.tools = json.dumps(tools)
                self.member.save(update_fields=["tools"])
                state.config = config
                state.save(update_fields=["config"])
                self.save_member_version()
                row = self.client.get("/super-agents/candidates").json()["data"]["records"][0]
                self.assertFalse(row["available"])
                self.assertEqual(row["unavailableReason"], expected_reason)

        Document.objects.create(repo_id=repo.pk, enabled=1, uuid="searchable")
        row = self.client.get("/super-agents/candidates").json()["data"]["records"][0]
        self.assertTrue(row["available"])

    def test_active_and_pending_release_blocks_delete(self):
        agent_id = self.super_agent["id"]
        candidate = PublicationCandidate.objects.create(
            bot_id=agent_id,
            resource_kind="super_agent",
            resource_id=str(agent_id),
            version_id=1,
            definition={},
            owner_uid=self.user.pk,
            created_by=self.user.pk,
        )
        publication = Publication.objects.create(
            bot_id=agent_id, channel="MARKET", candidate=candidate
        )
        self.assertEqual(self.client.delete(self.path).status_code, 400)
        Publication.objects.filter(pk=publication.pk).update(active=False)
        approval = Approval.objects.create(
            resource_id=str(agent_id),
            publish_type="MARKET",
            target_hash="pending",
            requester_uid=self.user.pk,
            candidate=candidate,
        )
        self.assertEqual(self.client.delete(self.path).status_code, 400)
        Approval.objects.filter(pk=approval.pk).update(approval_status="REJECTED")
        session = AgentSession.objects.create(agent_id=agent_id, uid=self.user.pk)
        run = AgentRun.objects.create(session=session, question="active")
        self.assertEqual(self.client.delete(self.path).status_code, 200)
        run.refresh_from_db()
        self.assertTrue(run.cancel_requested)
        self.assertEqual(self.client.get(self.path).status_code, 404)
