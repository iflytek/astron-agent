import json
from unittest.mock import patch

from asgiref.sync import async_to_sync
from django.test import TransactionTestCase, override_settings

from astron_console.accounts.models import User, UserProfile
from astron_console.agents import conversations, super_conversations
from astron_console.agents.conversation_models import AgentRun, AgentSession
from astron_console.agents.models import Agent, AgentState
from astron_console.agents.super_definitions import SUPER_AGENT_VERSION
from astron_console.publishing import public_runtime, services
from astron_console.publishing.models import Publication
from astron_console.resources.models import Model
from astron_console.spaces.permissions import ResourceScope

from .test_conversations import urlpatterns as agent_urls

urlpatterns = agent_urls


@override_settings(ROOT_URLCONF=__name__)
class SuperConversationTests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(id="super-owner", username="super-owner")
        UserProfile.objects.create(uid=self.user.pk, username=self.user.username)
        self.client.force_login(self.user)
        model = Model.objects.create(
            uid=self.user.pk,
            name="model",
            provider="openai",
            url="https://model.invalid/v1",
            api_key="secret",
            enable=True,
        )
        self.manager = Agent.objects.create(
            uid=self.user.pk, bot_name="Router", version=SUPER_AGENT_VERSION, model_id=model.pk
        )
        self.worker = Agent.objects.create(
            uid=self.user.pk, bot_name="Research", model_id=model.pk, prompt="Initial instruction"
        )
        AgentState.objects.create(
            agent_id=self.manager.pk,
            config={"members": [{"agentId": self.worker.pk, "responsibility": "Research"}]},
        )
        self.session = AgentSession.objects.create(agent_id=self.manager.pk, uid=self.user.pk)
        self.upstream_calls = []

    def endpoint(self):
        return f"/super-agents/{self.manager.pk}/sessions/{self.session.pk}/stream"

    def turn(self, request_id):
        response = self.client.post(
            self.endpoint(),
            {"requestId": request_id, "message": "Research precedent"},
            content_type="application/json",
        )
        self.assertEqual(
            response.status_code, 200, response.content if not response.streaming else ""
        )

        async def collect():
            return b"".join([part async for part in response.streaming_content]).decode()

        return async_to_sync(collect)()

    def plan(self, agent_id):
        return json.dumps(
            {
                "action": "dispatch",
                "message": "",
                "tasks": [{"agentId": agent_id, "task": "Search precedent", "reason": "Research"}],
            }
        )

    async def completion(self, payload, *, direct_completion=False):
        self.upstream_calls.append((payload, direct_completion))
        if not direct_completion:
            result = payload["instruction"]["answer"]
        elif "route tasks" in payload["messages"][0]["content"]:
            result = self.plan(self.worker.pk)
        else:
            result = json.loads(payload["messages"][1]["content"])["results"][0]["answer"]
        yield json.dumps(
            {
                "code": 0,
                "choices": [{"delta": {"content": result}, "finish_reason": None}],
            }
        )
        yield json.dumps({"code": 0, "choices": [{"delta": {}, "finish_reason": "stop"}]})
        yield "[DONE]"

    def test_latest_configuration_no_router_tools_and_duplicate_request(self):
        with patch.object(conversations, "upstream", side_effect=self.completion) as upstream:
            first = self.turn("first")
            self.assertIn("Initial instruction", first)
            self.worker.prompt = "Latest saved instruction"
            self.worker.save(update_fields=["prompt"])
            self.assertIn("Latest saved instruction", self.turn("second"))
            self.assertIn("Initial instruction", self.turn("first"))
            self.assertEqual(upstream.call_count, 6)
        for payload, direct in self.upstream_calls:
            if direct:
                self.assertNotIn("plugin", payload)
                self.assertNotIn("sandbox", payload)
        self.assertEqual(
            AgentRun.objects.filter(session=self.session, status="completed").count(), 2
        )
        child_session = AgentSession.objects.filter(
            agent_id=self.worker.pk, kind="dispatch"
        ).first()
        self.assertEqual(
            self.client.get(f"/agents/{self.worker.pk}/sessions/{child_session.pk}").status_code,
            404,
        )
        self.assertNotIn("secret", json.dumps(self.session.agentrun_set.first().definition))

    def test_unknown_route_member_starts_no_child(self):
        with (
            patch.object(self, "plan", return_value=self.plan(self.manager.pk)),
            patch.object(conversations, "upstream", side_effect=self.completion),
        ):
            events = self.turn("invalid")
        self.assertIn("routing_failed", events)
        self.assertFalse(AgentSession.objects.filter(kind="dispatch").exists())

    def test_routing_accepts_model_task_text_alias(self):
        plan = self.plan(self.worker.pk).replace('"task":', '"text":')
        note, tasks = super_conversations.parse_plan(
            plan, {self.worker.pk: {"name": self.worker.bot_name}}
        )
        self.assertEqual(note, "")
        self.assertEqual(tasks[0]["task"], "Search precedent")
        with self.assertRaises(ValueError):
            super_conversations.parse_plan(plan, {self.manager.pk: {"name": "Other"}})

    def test_published_runtime_hides_dispatch_and_uses_latest_member(self):
        scope = ResourceScope(self.user.pk, None, None)
        result = services.submit(scope, self.manager.pk, "MARKET")
        publication = Publication.objects.get(pk=result["publicationId"])
        self.worker.prompt = "Latest channel reply"
        self.worker.save(update_fields=["prompt"])
        prepared = public_runtime.prepare_public(publication, self.user.pk, {"message": "Research"})

        async def events():
            return "".join([event async for event in public_runtime.source_for(prepared)])

        with patch.object(conversations, "upstream", side_effect=self.completion):
            output = async_to_sync(events)()
        self.assertIn("Latest channel reply", output)
        self.assertIn("event: progress", output)
        self.assertNotIn("event: dispatch", output)
        self.assertNotIn("Search precedent", output)
        self.assertNotIn("memberAccess", output)
        self.assertEqual(AgentRun.objects.get(pk=prepared[0].pk).status, "completed")

    def test_wechat_execute_accepts_super_agent_frozen_publication(self):
        scope = ResourceScope(self.user.pk, None, None)
        candidate = services.create_candidate(scope, self.manager.pk)
        publication = services.activate(candidate, "WECHAT", target_id="account")
        with patch.object(conversations, "upstream", side_effect=self.completion):
            answer = async_to_sync(public_runtime.execute_channel)(
                publication.pk, "openid", "Research", "conversation", candidate_id=candidate.pk
            )
        self.assertEqual(answer, "Initial instruction")
