import asyncio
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

    def dependent_plan(self, writer):
        return {
            "action": "dispatch",
            "message": "",
            "tasks": [
                {
                    "taskId": "write",
                    "agentId": writer.pk,
                    "task": "Write the supplied news",
                    "reason": "Files",
                    "dependsOn": ["search"],
                },
                {
                    "taskId": "search",
                    "agentId": self.worker.pk,
                    "task": "Search today's news",
                    "reason": "Research",
                    "dependsOn": [],
                },
            ],
        }

    def test_dependent_member_waits_for_answer_and_activity_survives_refresh(self):
        writer = Agent.objects.create(
            uid=self.user.pk, bot_name="Writer", model_id=self.worker.model_id
        )
        state = AgentState.objects.get(agent_id=self.manager.pk)
        state.config["members"].append({"agentId": writer.pk, "responsibility": "Files"})
        state.save(update_fields=["config"])
        child_calls = []

        async def upstream(payload, *, direct_completion=False):
            if direct_completion:
                async for event in self.completion(payload, direct_completion=True):
                    yield event
                return
            member = int(payload["meta_data"]["agent_id"])
            child_calls.append(member)
            if member == self.worker.pk:
                answer = "Verified headline and URL"
                delta = {
                    "reasoning_content": "private thought",
                    "tool_calls": [
                        {
                            "type": "plugin",
                            "function": {"name": "news_search", "arguments": "private input"},
                        }
                    ],
                }
                yield json.dumps({"choices": [{"delta": delta}]})
            else:
                data = json.loads(payload["messages"][0]["content"])
                self.assertEqual(data["task"], "Write the supplied news")
                self.assertEqual(
                    data["prerequisiteResults"],
                    [
                        {
                            "taskId": "search",
                            "name": "Research",
                            "answer": "Verified headline and URL",
                        }
                    ],
                )
                answer = "Written"
            yield json.dumps({"choices": [{"delta": {"content": answer}, "finish_reason": "stop"}]})
            yield "[DONE]"

        plan = self.dependent_plan(writer)
        with (
            patch.object(self, "plan", return_value=json.dumps(plan)),
            patch.object(conversations, "upstream", side_effect=upstream),
        ):
            stream = self.turn("dependencies")
        self.assertEqual(child_calls, [self.worker.pk, writer.pk])
        self.assertIn("event: memberActivity", stream)
        self.assertIn("news_search", stream)
        self.assertNotIn("private thought", stream)
        self.assertNotIn("private input", stream)
        run = self.session.agentrun_set.get()
        completed = [
            (event["data"]["taskId"], event["data"]["status"])
            for event in run.events
            if event["type"] == "dispatch"
        ]
        self.assertLess(
            completed.index(("search", "completed")), completed.index(("write", "running"))
        )
        history = self.client.get(
            f"/super-agents/{self.manager.pk}/sessions/{self.session.pk}/messages"
        ).json()["data"]
        self.assertIn("news_search", json.dumps(history))
        self.assertIn("Written", json.dumps(history))

    def test_failed_dependency_blocks_only_its_dependents(self):
        run = AgentRun.objects.create(session=self.session)
        writer = Agent.objects.create(uid=self.user.pk, bot_name="Writer")
        other = Agent.objects.create(uid=self.user.pk, bot_name="Independent")
        tasks = self.dependent_plan(writer)["tasks"]
        tasks.append({**tasks[1], "taskId": "independent", "agentId": other.pk})
        members = {agent.pk: {"name": agent.bot_name} for agent in (self.worker, writer, other)}
        _, checked = super_conversations.parse_plan(
            json.dumps({"action": "dispatch", "message": "", "tasks": tasks}), members
        )

        async def collect():
            independent_started = asyncio.Event()

            async def dispatch(_parent, _scope, _member, task, _inputs, _slots, _events):
                if task["taskId"] == "search":
                    await asyncio.wait_for(independent_started.wait(), timeout=1)
                    return "failed", ""
                self.assertEqual(task["taskId"], "independent")
                independent_started.set()
                return "completed", "Separate result"

            with patch.object(super_conversations, "dispatch", side_effect=dispatch):
                return await super_conversations.collect(
                    run, None, members, checked, asyncio.Queue()
                )

        self.assertEqual(
            [item["status"] for item in async_to_sync(collect)()],
            ["failed", "completed", "blocked"],
        )

    def test_multitask_plan_rejects_unknown_duplicate_and_cyclic_dependencies(self):
        writer = Agent.objects.create(uid=self.user.pk, bot_name="Writer")
        members = {agent.pk: {"name": agent.bot_name} for agent in (self.worker, writer)}
        for case, updates in (
            ("unknown", {"dependsOn": ["missing"]}),
            ("duplicate ID", {"taskId": "write"}),
            ("duplicate member", {"agentId": writer.pk}),
            ("cycle", {"dependsOn": ["write"]}),
            ("self", {"dependsOn": ["search"]}),
        ):
            with self.subTest(case=case):
                plan = self.dependent_plan(writer)
                plan["tasks"][1].update(updates)
                with self.assertRaises(ValueError):
                    super_conversations.parse_plan(json.dumps(plan), members)

    def test_terminal_turn_preserves_buffered_activity_and_resolves_member_status(self):
        writer = Agent.objects.create(uid=self.user.pk, bot_name="Writer")
        members = {
            agent.pk: {
                "agentId": agent.pk,
                "name": agent.bot_name,
                "responsibility": agent.bot_name,
                "available": True,
            }
            for agent in (self.worker, writer)
        }
        for reason, search_status, write_status, disconnect in (
            (super_conversations.TurnCancelled, "cancelled", "cancelled", False),
            (TimeoutError, "timeout", "blocked", False),
            (TimeoutError, "timeout", "blocked", True),
        ):
            with self.subTest(reason=reason.__name__, disconnect=disconnect):
                run = AgentRun.objects.create(session=self.session)

                async def monitor(work, parent, _deadline, queue, failure=reason):
                    if parent.events[-1]["data"]["stage"] == "routing":
                        yield False, await work
                        return
                    work.close()
                    _, tasks = super_conversations.parse_plan(
                        json.dumps(self.dependent_plan(writer)), members
                    )
                    await queue.put(("dispatch", {**tasks[0], "status": "running"}))
                    await queue.put(
                        (
                            "memberActivity",
                            {
                                "taskId": "search",
                                "kind": "tool",
                                "name": "search_news",
                            },
                        )
                    )
                    raise failure

                async def frames(parent=run, close_early=disconnect):
                    stream = super_conversations.stream_turn(parent, None, self.manager, {}, [])
                    try:
                        parts = []
                        async for part in stream:
                            parts.append(part)
                            if (
                                close_early
                                and part.startswith("event: dispatch")
                                and ('"status":"timeout"' in part or '"status": "timeout"' in part)
                            ):
                                break
                        return parts
                    finally:
                        await stream.aclose()

                with (
                    patch.object(super_conversations, "runtime_for", return_value=({}, members)),
                    patch.object(
                        super_conversations,
                        "no_tools",
                        return_value=json.dumps(self.dependent_plan(writer)),
                    ) as route,
                    patch.object(super_conversations, "monitor", side_effect=monitor),
                ):
                    stream = "".join(async_to_sync(frames)())
                route.assert_awaited_once()
                self.assertIn("search_news", stream)
                if disconnect:
                    self.assertNotIn("event: end", stream)
                run.refresh_from_db()
                self.assertTrue(any(item["type"] == "memberActivity" for item in run.events))
                states = {
                    item["data"]["taskId"]: item["data"]["status"]
                    for item in run.events
                    if item["type"] == "dispatch"
                }
                self.assertEqual(states, {"search": search_status, "write": write_status})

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
        self.assertNotIn("event: memberActivity", output)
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
