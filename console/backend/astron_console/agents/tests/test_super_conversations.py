import asyncio
import json
from unittest.mock import patch

from asgiref.sync import async_to_sync
from django.test import TransactionTestCase, override_settings
from django.utils import timezone

from astron_console.accounts.models import User, UserProfile
from astron_console.agents import conversations, super_conversations
from astron_console.agents.conversation_models import AgentFile, AgentRun, AgentSession
from astron_console.agents.definitions import definition
from astron_console.agents.models import Agent, AgentState, AgentVersion
from astron_console.agents.super_definitions import SUPER_AGENT_VERSION
from astron_console.publishing import public_runtime, services
from astron_console.publishing.models import Publication
from astron_console.resources.models import Model
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.runtime_models import ExecutionContext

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
        self.save_member_version(self.worker)
        self.session = AgentSession.objects.create(
            agent_id=self.manager.pk, uid=self.user.pk, kind="debug"
        )
        self.upstream_calls = []

    def save_member_version(self, member):
        version = AgentVersion.objects.create(
            agent_id=member.pk,
            definition=definition(member),
            created_by=self.user.pk,
        )
        AgentState.objects.update_or_create(
            agent_id=member.pk, defaults={"current_version_id": version.pk}
        )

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

    def assignment(self, agent_id, task_id="research", *, inputs=()):
        return {
            "taskId": task_id,
            "agentId": agent_id,
            "task": "Search precedent",
            "reason": "Research",
            "dependsOn": list(inputs),
        }

    def plan(self, agent_id):
        return self.decision("dispatch", self.assignment(agent_id))

    @staticmethod
    def decision(action, *tasks, message=""):
        return json.dumps({"action": action, "message": message, "tasks": tasks})

    @staticmethod
    async def output(content):
        yield json.dumps(
            {
                "code": 0,
                "choices": [{"delta": {"content": content}, "finish_reason": None}],
            }
        )
        yield json.dumps({"code": 0, "choices": [{"delta": {}, "finish_reason": "stop"}]})
        yield "[DONE]"

    async def completion(self, payload, *, direct_completion=False, read_timeout=120):
        self.upstream_calls.append((payload, direct_completion))
        if not direct_completion:
            result = payload["instruction"]["answer"]
        else:
            results = json.loads(payload["messages"][1]["content"])["results"]
            result = (
                self.decision("finish", message=results[0]["answer"])
                if results
                else self.plan(self.worker.pk)
            )
        async for chunk in self.output(result):
            yield chunk

    def add_member(self, name):
        member = Agent.objects.create(
            uid=self.user.pk,
            bot_name=name,
            model_id=self.worker.model_id,
            prompt=name,
        )
        state = AgentState.objects.get(agent_id=self.manager.pk)
        state.config["members"].append({"agentId": member.pk, "responsibility": name})
        state.save(update_fields=["config"])
        self.save_member_version(member)
        return member

    def test_router_generates_with_its_own_frozen_model_and_no_member(self):
        image = Model.objects.create(
            uid=self.user.pk, operation="image", auth_mode="none", url="https://model.invalid/v1"
        )
        state = AgentState.objects.get(agent_id=self.manager.pk)
        state.config = {"generationModels": {"image": image.pk}, "members": []}
        state.save()
        scope = ResourceScope(self.user.pk, None, None)
        services.submit(scope, self.manager.pk, "MARKET")
        self.session.kind = "chat"
        self.session.save()
        state.config = {"members": []}
        state.save(update_fields=["config"])

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            self.assertTrue(direct_completion)
            request = json.loads(payload["messages"][1]["content"])
            self.assertEqual(request["members"][0]["generationOperations"], ["image"])
            if request["results"]:
                self.assertEqual(request["results"][0]["answer"], "已生成文件 image.png")
                decision = self.decision("finish", message="插图已生成")
            else:
                task = {
                    **self.assignment(self.manager.pk),
                    "task": "山间小屋",
                    "generation": {"operation": "image"},
                }
                decision = self.decision("dispatch", task)
            async for frame in self.output(decision):
                yield frame

        with (
            patch.object(conversations, "upstream", side_effect=upstream),
            patch(
                "astron_console.resources.generation.invoke", return_value=(b"img", "image/png")
            ) as invoke,
            patch("astron_console.resources.generation.write_media"),
        ):
            result = self.turn("draw")
            self.assertIn("插图已生成", result)
            self.turn("draw")
            invoke.assert_called_once_with(image, {"input": "山间小屋", "operation": "image"})
        row = AgentRun.objects.get(session=self.session)
        self.assertEqual(AgentFile.objects.get(run_id=row.pk, direction="output").name, "image.png")

    def test_member_receives_only_routed_attachments_and_request_id_binds_file_order(self):
        files = [
            AgentFile.objects.create(
                agent_id=self.manager.pk,
                uid=self.user.pk,
                name=f"{label}.png",
                object_key=label,
                size=1,
                content_type="image/png",
            )
            for label in ("red", "blue")
        ]
        file_ids = [row.pk for row in files]
        captured = []

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            if direct_completion:
                request = json.loads(payload["messages"][1]["content"])
                self.assertEqual([item["id"] for item in request["attachments"]], file_ids)
                result = (
                    self.decision("finish", message="seen")
                    if request["results"]
                    else self.decision(
                        "dispatch", {**self.assignment(self.worker.pk), "fileIds": [file_ids[1]]}
                    )
                )
            else:
                captured.append(payload["messages"][0]["content"])
                result = "seen"
            async for frame in self.output(result):
                yield frame

        values = {"requestId": "with-media", "message": "describe blue", "files": file_ids}
        with (
            patch.object(conversations, "upstream", side_effect=upstream),
            patch("astron_console.agents.media.storage.read", return_value=b"B") as read,
        ):
            response = self.client.post(self.endpoint(), values, content_type="application/json")

            async def collect():
                return b"".join([part async for part in response.streaming_content])

            self.assertIn(b"seen", async_to_sync(collect)())
            self.assertEqual(
                captured[0][1], {"type": "image", "mime_type": "image/png", "base64": "Qg=="}
            )
            read.assert_called_once_with("blue", "", limit=1)
        values["files"] = list(reversed(file_ids))
        self.assertEqual(
            self.client.post(self.endpoint(), values, content_type="application/json").status_code,
            400,
        )

    def test_latest_configuration_no_router_tools_and_duplicate_request(self):
        with patch.object(conversations, "upstream", side_effect=self.completion) as upstream:
            first = self.turn("first")
            self.assertIn("Initial instruction", first)
            self.worker.prompt = "Latest saved instruction"
            self.worker.save(update_fields=["prompt"])
            self.save_member_version(self.worker)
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

    @override_settings(AGENT_TIMEOUT_SECONDS=5)
    def test_configured_budget_reaches_member_stream_and_execution_context(self):
        state = AgentState.objects.get(agent_id=self.manager.pk)
        state.config["timeoutSeconds"] = 3600
        state.config["members"][0]["timeoutSeconds"] = 7200
        state.save(update_fields=["config"])

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            if not direct_completion:
                self.assertGreater(read_timeout, 3590)
                self.assertLessEqual(read_timeout, 3600)
                root = await ExecutionContext.objects.aget(pk=payload["meta_data"]["run_id"])
                remaining = (root.deadline - timezone.now()).total_seconds()
                self.assertGreater(remaining, 3590)
                self.assertLessEqual(remaining, 3600)
            async for chunk in self.completion(payload, direct_completion=direct_completion):
                yield chunk

        with patch.object(conversations, "upstream", side_effect=upstream):
            self.assertIn("Initial instruction", self.turn("long-budget"))

    def test_member_timeout_goes_back_to_router(self):
        state = AgentState.objects.get(agent_id=self.manager.pk)
        state.config["timeoutSeconds"] = 10
        state.config["members"][0]["timeoutSeconds"] = 1
        state.save(update_fields=["config"])
        timed_out = []

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            if not direct_completion:
                await asyncio.Event().wait()
            request = json.loads(payload["messages"][1]["content"])
            if not request["results"]:
                value = self.plan(self.worker.pk)
            else:
                timed_out.extend(result["status"] for result in request["results"])
                value = self.decision("finish", message="The member timed out.")
            async for chunk in self.output(value):
                yield chunk

        with patch.object(conversations, "upstream", side_effect=upstream):
            self.assertIn("The member timed out.", self.turn("member-timeout"))
        self.assertEqual(timed_out, ["timeout"])

    def test_very_large_timeouts_do_not_overflow_execution_deadlines(self):
        state = AgentState.objects.get(agent_id=self.manager.pk)
        state.config["timeoutSeconds"] = 10**400
        state.config["members"][0]["timeoutSeconds"] = 10**400
        state.save(update_fields=["config"])

        with patch.object(conversations, "upstream", side_effect=self.completion) as upstream:
            self.assertIn("Initial instruction", self.turn("large-timeout"))
        root = ExecutionContext.objects.get(agent_id=self.worker.pk)
        self.assertEqual(root.deadline.year, 9999)
        self.assertGreater(upstream.call_args_list[1].kwargs["read_timeout"], 86400)

    def test_unknown_route_member_starts_no_child(self):
        with (
            patch.object(self, "plan", return_value=self.plan(self.manager.pk)),
            patch.object(conversations, "upstream", side_effect=self.completion),
        ):
            events = self.turn("invalid")
        self.assertIn("routing_failed", events)
        self.assertFalse(AgentSession.objects.filter(kind="dispatch").exists())

    def test_router_validates_references_against_its_result_snapshot(self):
        writer = self.add_member("Writer")
        members = {
            agent.pk: {"name": agent.bot_name, "available": True} for agent in (self.worker, writer)
        }
        search = self.assignment(self.worker.pk)
        write = self.assignment(writer.pk, "write", inputs=["research"])
        with self.assertRaisesRegex(ValueError, "finished results"):
            super_conversations.parse_decision(
                self.decision("dispatch", search, write),
                members,
                {},
                set(),
                set(),
                {},
            )
        with self.assertRaisesRegex(ValueError, "no active task"):
            super_conversations.parse_decision(
                self.plan(self.worker.pk).replace("research", "second"),
                members,
                {"research": search},
                {"research"},
                set(),
                {},
            )
        decision = super_conversations.parse_decision(
            self.decision("dispatch", write).replace('"task":', '"text":'),
            members,
            {"research": search},
            set(),
            set(),
            {"research": {"answer": "source"}},
        )
        self.assertEqual(decision.tasks[0]["dependsOn"], ["research"])

    def test_sequential_work_is_replanned_and_passes_the_saved_result(self):
        writer = self.add_member("Writer")
        actions = []

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            if direct_completion:
                request = json.loads(payload["messages"][1]["content"])
                ids = request["newResultIds"]
                actions.append(("route", ids))
                if not ids:
                    answer = self.plan(self.worker.pk)
                elif ids == ["research"]:
                    self.assertEqual(request["results"][0]["answer"], "Verified headline and URL")
                    task = self.assignment(writer.pk, "write", inputs=ids)
                    task["task"] = "Save the verified headline and its URL verbatim"
                    answer = self.decision("dispatch", task)
                else:
                    answer = self.decision("finish", message="File written")
            elif int(payload["meta_data"]["agent_id"]) == self.worker.pk:
                actions.append(("run", "research"))
                answer = "Verified headline and URL"
                yield json.dumps(
                    {
                        "choices": [
                            {
                                "delta": {
                                    "reasoning_content": "private thought",
                                    "tool_calls": [
                                        {
                                            "type": "plugin",
                                            "function": {
                                                "name": "news_search",
                                                "arguments": "private input",
                                            },
                                        }
                                    ],
                                }
                            }
                        ]
                    }
                )
            else:
                actions.append(("run", "write"))
                data = json.loads(payload["messages"][0]["content"])
                self.assertEqual(data["task"], "Save the verified headline and its URL verbatim")
                self.assertEqual(
                    data["prerequisiteResults"],
                    [
                        {
                            "taskId": "research",
                            "name": "Research",
                            "status": "completed",
                            "answer": "Verified headline and URL",
                        }
                    ],
                )
                answer = "Saved"
            async for chunk in self.output(answer):
                yield chunk

        with patch.object(conversations, "upstream", side_effect=upstream):
            stream = self.turn("serial")
        self.assertEqual(
            actions,
            [
                ("route", []),
                ("run", "research"),
                ("route", ["research"]),
                ("run", "write"),
                ("route", ["write"]),
            ],
        )
        self.assertIn("news_search", stream)
        self.assertNotIn("private thought", stream)
        self.assertNotIn("private input", stream)
        self.assertIn("File written", stream)
        self.assertEqual(self.session.agentrun_set.get().status, "completed")

    def test_failed_result_can_trigger_another_task_for_the_same_member(self):
        writer = self.add_member("Writer")
        routed_results = []

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            if direct_completion:
                request = json.loads(payload["messages"][1]["content"])
                routed_results.append([row["status"] for row in request["results"]])
                if not request["results"]:
                    answer = self.plan(self.worker.pk)
                elif len(request["results"]) == 1:
                    answer = self.decision("dispatch", self.assignment(self.worker.pk, "retry"))
                else:
                    answer = self.decision("clarify", message="Which source should I use?")
            else:
                run_id = payload["meta_data"]["run_id"]
                task_id = await AgentRun.objects.values_list(
                    "definition__superTaskId", flat=True
                ).aget(pk=run_id)
                if task_id == "research":
                    # A positive ready acknowledgement proves no tool was started.
                    await AgentRun.objects.filter(pk=run_id).aupdate(steering={"toolCalls": []})
                    yield json.dumps({"code": "failed"})
                    yield "[DONE]"
                    return
                answer = "Source inaccessible"
            async for chunk in self.output(answer):
                yield chunk

        with patch.object(conversations, "upstream", side_effect=upstream):
            output = self.turn("failed-prerequisite")
        self.assertEqual(routed_results, [[], ["failed"], ["failed", "completed"]])
        self.assertIn("Which source", output)
        self.assertFalse(AgentSession.objects.filter(kind="dispatch", agent_id=writer.pk).exists())

    def test_transport_failure_before_ready_blocks_retry(self):
        import httpx

        for failure in (httpx.ReadError("interrupted"), TimeoutError()):
            calls = []

            async def upstream(
                payload, *, direct_completion=False, read_timeout=120, calls=calls, failure=failure
            ):
                if not direct_completion:
                    calls.append(payload["meta_data"]["run_id"])
                    raise failure
                request = json.loads(payload["messages"][1]["content"])
                key = "retry" if request["results"] else "first"
                answer = self.decision("dispatch", self.assignment(self.worker.pk, key))
                async for chunk in self.output(answer):
                    yield chunk

            with patch.object(conversations, "upstream", side_effect=upstream):
                output = self.turn(type(failure).__name__)
            self.assertEqual(len(calls), 1)
            self.assertIn("outcome_unknown", output)
            self.assertEqual(AgentRun.objects.get(pk=calls[0]).status, "failed")

    def test_router_cannot_retry_unknown_tool_under_new_task_id(self):
        calls = []

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            if not direct_completion:
                run_id = payload["meta_data"]["run_id"]
                calls.append(run_id)
                await AgentRun.objects.filter(pk=run_id).aupdate(
                    steering={"toolCalls": [{"status": "unknown", "id": "external"}]}
                )
                yield json.dumps({"code": "failed"})
                yield "[DONE]"
                return
            request = json.loads(payload["messages"][1]["content"])
            answer = (
                self.decision("dispatch", self.assignment(self.worker.pk, "retry"))
                if request["results"]
                else self.plan(self.worker.pk)
            )
            async for chunk in self.output(answer):
                yield chunk

        with patch.object(conversations, "upstream", side_effect=upstream):
            output = self.turn("unknown-effect")
        self.assertIn("outcome_unknown", output)
        self.assertEqual(len(calls), 1)
        self.assertNotIn("retry", self.session.agentrun_set.get().definition["routingTasks"])

    def test_first_parallel_result_wakes_router_and_sends_progress_before_slow_result(self):
        slow = self.add_member("Slow")

        async def scenario(response, release):
            async for chunk in response.streaming_content:
                frame = chunk.decode()
                if frame.startswith("event: routingMessage"):
                    self.assertIn("Research ready", frame)
                    run = await AgentRun.objects.aget(session_id=self.session.pk)
                    self.assertTrue(any(item["type"] == "routingMessage" for item in run.events))
                    self.assertNotIn("slow", run.definition.get("taskResults", {}))
                    release.set()
                yield frame

        release = asyncio.Event()
        slow_started = asyncio.Event()

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            if direct_completion:
                request = json.loads(payload["messages"][1]["content"])
                ids = request["newResultIds"]
                if not ids:
                    answer = self.decision(
                        "dispatch",
                        self.assignment(self.worker.pk),
                        self.assignment(slow.pk, "slow"),
                    )
                elif ids == ["research"]:
                    self.assertEqual(request["activeTasks"][0]["taskId"], "slow")
                    answer = self.decision("wait", message="Research ready")
                else:
                    self.assertEqual(ids, ["slow"])
                    self.assertEqual(request["priorProgressAnswers"], ["Research ready"])
                    answer = self.decision("finish", message="Both done")
            elif int(payload["meta_data"]["agent_id"]) == slow.pk:
                slow_started.set()
                await asyncio.wait_for(release.wait(), 10)
                answer = "Slow result"
            else:
                await asyncio.wait_for(slow_started.wait(), 10)
                answer = "Fast result"
            async for chunk in self.output(answer):
                yield chunk

        response = self.client.post(
            self.endpoint(),
            {"message": "Work independently", "requestId": "parallel"},
            content_type="application/json",
        )

        async def frames():
            return "".join([frame async for frame in scenario(response, release)])

        with patch.object(conversations, "upstream", side_effect=upstream):
            output = async_to_sync(frames)()
            replay = self.client.post(
                self.endpoint(),
                {"message": "Work independently", "requestId": "parallel"},
                content_type="application/json",
            )

            async def replay_frames():
                return b"".join([item async for item in replay.streaming_content]).decode()

            self.assertEqual(async_to_sync(replay_frames)().count("event: routingMessage"), 1)
        self.assertLess(output.index("Research ready"), output.index("Slow result"))
        self.assertIn("Both done", output)
        history = self.client.get(
            f"/super-agents/{self.manager.pk}/sessions/{self.session.pk}/messages"
        ).json()["data"]
        self.assertEqual(
            [event["data"] for event in history[0]["events"] if event["type"] == "routingMessage"],
            [{"id": "2", "content": "Research ready"}],
        )

    def test_published_runtime_hides_dispatch_and_uses_latest_member(self):
        scope = ResourceScope(self.user.pk, None, None)
        result = services.submit(scope, self.manager.pk, "MARKET")
        publication = Publication.objects.get(pk=result["publicationId"])
        self.worker.prompt = "Latest channel reply"
        self.worker.save(update_fields=["prompt"])
        self.save_member_version(self.worker)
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

    def test_published_replay_returns_progress_answers_only_on_browser_stream(self):
        scope = ResourceScope(self.user.pk, None, None)
        result = services.submit(scope, self.manager.pk, "MARKET")
        publication = Publication.objects.get(pk=result["publicationId"])
        run, grant, _ = public_runtime.prepare_public(
            publication, self.user.pk, {"message": "Research"}
        )
        run.status = "completed"
        run.answer = "Final output"
        run.events = [
            {
                "type": "memberActivity",
                "data": {"taskId": "research", "kind": "result", "content": "private trace"},
            },
            {"type": "routingMessage", "data": {"id": "2", "content": "Progress output"}},
        ]
        run.save(update_fields=["status", "answer", "events"])
        prepared = (run, grant, None)

        async def frames(source):
            return "".join([item async for item in source(prepared)])

        browser = async_to_sync(frames)(public_runtime.source_for)
        api = async_to_sync(frames)(public_runtime.api_source)
        self.assertIn("Progress output", browser)
        self.assertNotIn("private trace", browser)
        self.assertNotIn("Progress output", api)
        self.assertIn("Final output", api)

    def test_replanning_can_withdraw_queued_work_while_workers_finish(self):
        second, third, queued = (self.add_member(name) for name in ("Second", "Third", "Queued"))
        second_released = asyncio.Event()
        second_finished = asyncio.Event()
        third_released = asyncio.Event()
        started = []

        async def member(_run, _scope, _member, task, _inputs, _events, *, turn_deadline):
            task_id = task["taskId"]
            started.append(task_id)
            if task_id == "second":
                await second_released.wait()
                second_finished.set()
            if task_id == "third":
                await third_released.wait()
            return "completed", task_id

        async def route(_model, _scope, _run, _prompt, request, *, max_length):
            ids = request["newResultIds"]
            if not ids:
                return self.decision(
                    "dispatch",
                    self.assignment(self.worker.pk),
                    self.assignment(second.pk, "second"),
                    self.assignment(third.pk, "third"),
                    self.assignment(queued.pk, "queued"),
                )
            active = {task["taskId"]: task["status"] for task in request["activeTasks"]}
            if active.get("queued") == "queued":
                second_released.set()
                await second_finished.wait()
                self.assertNotIn("queued", started)
                return json.dumps(
                    {"action": "wait", "message": "", "tasks": [], "cancelTaskIds": ["queued"]}
                )
            third_released.set()
            return self.decision("wait") if active else self.decision("finish", message="Result")

        with (
            patch.object(super_conversations, "dispatch", side_effect=member),
            patch.object(super_conversations, "no_tools", side_effect=route),
        ):
            self.turn("cancel-queued")
        self.assertCountEqual(started, ["research", "second", "third"])
        self.assertEqual(
            self.session.agentrun_set.get().definition["taskResults"]["queued"]["status"],
            "cancelled",
        )

    @override_settings(AGENT_TIMEOUT_SECONDS=1)
    def test_whole_turn_timeout_returns_and_saves_partial_result(self):
        slow = self.add_member("Slow")

        async def member(_run, _scope, _member, task, _inputs, _events, *, turn_deadline):
            if task["taskId"] == "slow":
                await asyncio.Event().wait()
            return "completed", "Saved fast result"

        async def route(_model, _scope, _run, _prompt, request, *, max_length):
            if request["results"]:
                return self.decision("wait")
            return self.decision(
                "dispatch", self.assignment(self.worker.pk), self.assignment(slow.pk, "slow")
            )

        with (
            patch.object(super_conversations, "dispatch", side_effect=member),
            patch.object(super_conversations, "no_tools", side_effect=route),
        ):
            output = self.turn("timeout-with-partial")
        self.assertIn("Saved fast result", output)
        run = self.session.agentrun_set.get()
        self.assertEqual((run.status, run.error_code), ("partial", "summary_failed"))
        self.assertEqual(len(run.definition["results"]), 2)
        self.assertIn("Saved fast result", run.answer)

    def test_stop_during_replanning_never_dispatches_the_next_member(self):
        writer = self.add_member("Writer")
        cancel = asyncio.Event()
        model_stopped = asyncio.Event()

        async def upstream(payload, *, direct_completion=False, read_timeout=120):
            if not direct_completion:
                answer = "Research complete"
            elif json.loads(payload["messages"][1]["content"])["results"]:
                run_id = payload["meta_data"]["run_id"]
                await AgentRun.objects.filter(pk=run_id).aupdate(cancel_requested=True)
                cancel.set()
                try:
                    await model_stopped.wait()
                finally:
                    model_stopped.set()
                answer = self.decision("dispatch", self.assignment(writer.pk, "write"))
            else:
                answer = self.plan(self.worker.pk)
            async for chunk in self.output(answer):
                yield chunk

        with patch.object(conversations, "upstream", side_effect=upstream):
            output = self.turn("stop-during-replanning")
        self.assertTrue(cancel.is_set())
        self.assertTrue(model_stopped.is_set())
        self.assertIn("cancelled", output)
        self.assertEqual(self.session.agentrun_set.get().status, "cancelled")
        self.assertFalse(AgentSession.objects.filter(kind="dispatch", agent_id=writer.pk).exists())

    def test_member_lock_does_not_join_sessions_or_include_unrelated_runs(self):
        from django.db import transaction

        parent = AgentRun.objects.create(session=self.session, question="router")
        member_session = AgentSession.objects.create(
            agent_id=self.worker.pk, uid=self.user.pk, kind="dispatch"
        )
        member = AgentRun.objects.create(
            session=member_session, question="work", definition={"superRunId": parent.pk}
        )
        unrelated = AgentRun.objects.create(
            session=member_session, question="other", definition={"superRunId": "other"}
        )
        with transaction.atomic():
            parent = AgentRun.objects.select_for_update().get(pk=parent.pk)
            for mapping in ({}, {"one": member.pk, "two": unrelated.pk}):
                parent.definition["memberRuns"] = mapping
                locked = super_conversations.locked_members(parent)
                self.assertNotIn(" JOIN ", str(locked.query))
                self.assertEqual(list(locked), [member])

    def test_stop_and_delete_close_legacy_member_and_workflow_immediately(self):
        from datetime import timedelta

        from astron_console.workflows.runtime_models import WorkflowRun

        for action in ("stop", "delete"):
            parent = AgentRun.objects.create(session=self.session, question="run")
            self.session.active_run_id = parent.pk
            self.session.save()
            member_session = AgentSession.objects.create(
                agent_id=self.worker.pk, uid=self.user.pk, kind="dispatch"
            )
            child = AgentRun.objects.create(
                session=member_session,
                question="work",
                definition={"superRunId": parent.pk, "superTaskId": "one"},
            )
            root = ExecutionContext.objects.create(
                pk=child.pk,
                agent_run_id=child.pk,
                uid=self.user.pk,
                deadline=timezone.now() + timedelta(minutes=3),
            )
            workflow = WorkflowRun.objects.create(
                context_id=child.pk, workflow_id=1, uid=self.user.pk, status="running"
            )
            if action == "stop":
                response = self.client.post(
                    f"/super-agents/{self.manager.pk}/runs/{parent.pk}/stop"
                )
            else:
                response = self.client.delete(
                    f"/super-agents/{self.manager.pk}/sessions/{self.session.pk}"
                )
            self.assertEqual(response.status_code, 200)
            for row in (parent, child, root, workflow):
                row.refresh_from_db()
                self.assertTrue(row.cancel_requested)

    def test_member_committed_before_router_crash_can_be_summarized_without_dispatch(self):
        from datetime import timedelta

        task = {**self.assignment(self.worker.pk), "name": "Research"}
        child_session = AgentSession.objects.create(
            agent_id=self.worker.pk, uid=self.user.pk, kind="dispatch"
        )
        parent = AgentRun.objects.create(
            session=self.session,
            question="research",
            update_time=timezone.now() - timedelta(minutes=2),
        )
        AgentRun.objects.create(
            session=child_session,
            status="completed",
            question="work",
            answer="receipt-1",
            definition={"superRunId": parent.pk, "superTaskId": "research"},
        )
        parent.definition = {
            "modelId": self.manager.model_id,
            "routingTasks": {"research": task},
        }
        parent.save(update_fields=["definition"])
        self.session.active_run_id = parent.pk
        self.session.save()
        conversations.recover_interrupted(self.session)
        parent.refresh_from_db()
        history = super_conversations.history_item(parent)
        self.assertIn("receipt-1", history["answer"])
        self.assertIn("summary_failed", str(history["events"]))
        self.assertEqual(parent.status, "interrupted")
        url = f"/super-agents/{self.manager.pk}/runs/{parent.pk}/summarize"

        async def collect(response):
            return b"".join([part async for part in response.streaming_content]).decode()

        with patch.object(super_conversations, "no_tools", return_value="final answer") as summary:
            for _ in range(2):
                self.assertIn("final answer", async_to_sync(collect)(self.client.post(url)))
            summary.assert_awaited_once()
            self.assertEqual(summary.await_args.args[4]["results"][0]["answer"], "receipt-1")
        self.assertEqual(AgentRun.objects.filter(session__kind="dispatch").count(), 1)
        self.assertEqual(self.session.agentrun_set.count(), 2)
        summary_run = self.session.agentrun_set.last()
        self.assertEqual(
            set(summary_run.definition), {"modelId", "timeoutSeconds", "results", "note"}
        )
        summary_run.status = "cancelled"
        summary_run.events = []
        self.assertIsNotNone(super_conversations.saved_summary(summary_run))
        self.assertEqual(list(super_conversations.finish_dispatches(summary_run, "cancelled")), [])
        events, _ = super_conversations.history_projection(summary_run)
        self.assertFalse(any(e["type"] in {"dispatch", "memberActivity"} for e in events))

    def test_wechat_execute_accepts_super_agent_frozen_publication(self):
        scope = ResourceScope(self.user.pk, None, None)
        candidate = services.create_candidate(scope, self.manager.pk)
        publication = services.activate(candidate, "WECHAT", target_id="account")
        with patch.object(conversations, "upstream", side_effect=self.completion):
            answer = async_to_sync(public_runtime.execute_channel)(
                publication.pk, "openid", "Research", "conversation", candidate_id=candidate.pk
            )
        self.assertEqual(answer, "Initial instruction")
