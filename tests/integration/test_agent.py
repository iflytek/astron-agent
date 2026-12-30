"""Console sessions and Workflow Agent nodes share the real Agent and model SDK."""

import asyncio
import json
import threading

from asgiref.sync import async_to_sync
from astron_console.agents.definitions import definition
from astron_console.agents.models import Agent, AgentRun, AgentState, AgentVersion
from astron_console.resources.models import Model
from astron_console.workflows.models import ExecutionContext
from django.test import override_settings
from harness import IntegrationCase, JsonHandler, graph_with, http_server, read_events, service


class ModelHandler(JsonHandler):
    """OpenAI-compatible endpoint; only the external provider is simulated."""

    def do_POST(self):
        body = self.json_body()
        self.server.calls.append((self.path, self.headers.get("Authorization"), body))
        if self.server.mode == "error":
            return self.respond({"error": {"message": "private provider detail"}}, status=400)

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        # The platform offers tools during decision-making, but not during the final answer.
        parts = ["decision"] if body.get("tools") else ["model ", "answer"]
        for part in parts:
            self.chunk(body, {"content": part})
            if self.server.mode == "interrupt" and part == "model ":
                # Hold the answer open until the SDK closes its transport on cancellation.
                self.connection.settimeout(15)
                if self.connection.recv(1) == b"":
                    self.server.disconnected.set()
                return
        self.chunk(body, {}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")

    def chunk(self, body, delta, finish=None):
        data = {
            "id": "chatcmpl-test",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": body["model"],
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        }
        self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())


class AgentTests(IntegrationCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.provider = cls.enterClassContext(http_server(ModelHandler))
        agent_url = cls.enterClassContext(
            service(
                "agent",
                {
                    "CONSOLE_INTERNAL_BASE_URL": cls.live_server_url,
                    "WORKFLOW_INTERNAL_API_KEY": cls.key,
                },
            )
        )
        cls.enterClassContext(override_settings(AGENT_URL=agent_url))
        cls.start_workflow(AGENT_BASE_URL=agent_url)

    def setUp(self):
        super().setUp()
        self.provider.calls.clear()
        self.provider.mode = "success"
        self.provider.disconnected = threading.Event()
        model = Model.objects.create(
            uid=self.user.pk,
            name="Local test model",
            domain="test-model",
            provider="openai",
            url=f"{self.provider.url}/v1",
            api_key="synthetic-key",
        )
        self.agent = Agent.objects.create(
            uid=self.user.pk, bot_name="Agent", model_id=model.pk, prompt="draft-only"
        )
        self.version = AgentVersion.objects.create(
            agent_id=self.agent.pk,
            created_by=self.user.pk,
            definition={**definition(self.agent), "prompt": "fixed-version-prompt"},
        )
        AgentState.objects.create(agent_id=self.agent.pk, current_version_id=self.version.pk)

    def assert_calls(self, *turns):
        calls = self.provider.calls
        self.assertEqual(len(calls), 1 if self.provider.mode == "error" else 2)
        for path, auth, body in calls:
            self.assertEqual(path, "/v1/chat/completions")
            self.assertEqual(auth, "Bearer synthetic-key")
            self.assertEqual(body["model"], "test-model")
            self.assertIs(body["stream"], True)
            prompt = str(body["messages"][0]["content"])
            self.assertIn("fixed-version-prompt", prompt)
            self.assertNotIn("draft-only", prompt)
        decision = calls[0][2]
        self.assertTrue(decision["tools"])
        messages = [(m["role"], m["content"]) for m in decision["messages"][1:]]
        self.assertEqual(messages, list(turns))
        if len(calls) == 2:
            final = calls[1][2]
            self.assertFalse(final.get("tools"))
            self.assertEqual(final["messages"][-2]["content"], "decision")
        calls.clear()

    def new_session(self):
        url = f"/agents/{self.agent.pk}/sessions"
        response = self.client.post(url, {}, content_type="application/json")
        self.assertEqual(response.status_code, 200, response.content)
        self.session_id = response.json()["data"]["id"]
        self.session_url = f"{url}/{self.session_id}"

    def stream(self, question):
        response = self.client.post(
            f"{self.session_url}/stream", {"message": question}, content_type="application/json"
        )
        self.addCleanup(response.close)
        self.assertEqual(
            response.status_code, 200, None if response.streaming else response.content
        )
        self.assertTrue(response["Content-Type"].startswith("text/event-stream"))
        return response

    def assert_run(self, question, status, answer, error=""):
        run = AgentRun.objects.get(session_id=self.session_id, question=question)
        self.assertEqual((run.status, run.answer, run.error_code), (status, answer, error))
        self.assertEqual(run.version_id, self.version.pk)
        self.assertIsNone(run.session.active_run_id)
        self.assertEqual(ExecutionContext.objects.get(pk=run.pk).status, status)
        return run

    def test_session_stream_and_history(self):
        self.new_session()
        for question in ("first", "second"):
            events = async_to_sync(read_events)(self.stream(question))
            run = self.assert_run(question, "completed", "model answer")
            self.assertEqual(
                events[0],
                ("run", {"id": run.pk, "sessionId": self.session_id, "question": question}),
            )
            self.assertEqual(events[-1], ("end", {"id": run.pk, "status": "completed"}))
            self.assertEqual(run.reasoning, "decision")
            self.assertEqual(
                events[1:-1],
                [
                    ("delta", {"content": "", "reasoningContent": "decision"}),
                    ("delta", {"content": "model ", "reasoningContent": ""}),
                    ("delta", {"content": "answer", "reasoningContent": ""}),
                ],
            )
            history = (
                [] if question == "first" else [("user", "first"), ("assistant", "model answer")]
            )
            self.assert_calls(*history, ("user", question))

    def test_session_provider_error(self):
        self.new_session()
        self.provider.mode = "error"
        events = async_to_sync(read_events)(self.stream("fail"))
        self.assert_calls(("user", "fail"))
        run = self.assert_run("fail", "failed", "", "40029")
        self.assertEqual([kind for kind, _ in events], ["run", "error", "end"])
        self.assertEqual(events[1][1]["code"], 40029)
        self.assertEqual(events[-1][1], {"id": run.pk, "status": "failed"})
        self.assertEqual(run.events, [{"type": "error", "data": events[1][1]}])
        self.assertNotIn("private provider detail", str(events))

    def test_interrupted_answer_is_saved_but_not_replayed(self):
        self.new_session()
        self.provider.mode = "interrupt"
        response = self.stream("unfinished")

        async def disconnect():
            async with asyncio.timeout(30):
                async for frame in response.streaming_content:
                    if frame.startswith(b"event: delta\n") and b"model " in frame:
                        # Cancel the next pending read, as on a client disconnect.
                        asyncio.current_task().cancel()

        with self.assertRaises(asyncio.CancelledError):
            async_to_sync(disconnect)()
        self.assertTrue(self.provider.disconnected.wait(timeout=5))
        self.assert_calls(("user", "unfinished"))
        self.assert_run("unfinished", "interrupted", "model ", "client_disconnected")
        self.provider.mode = "success"
        async_to_sync(read_events)(self.stream("fresh"))
        self.assert_run("fresh", "completed", "model answer")
        self.assert_calls(("user", "fresh"))

    def run_agent_node(self):
        graph = graph_with(
            {
                "id": "agent::one",
                "data": {
                    "label": "Agent",
                    "nodeParam": {"agentId": self.agent.pk},
                    "inputs": [
                        {
                            "name": "query",
                            "schema": {
                                "type": "string",
                                "value": {
                                    "type": "ref",
                                    "content": {"nodeId": "START", "name": "AGENT_USER_INPUT"},
                                },
                            },
                        }
                    ],
                    "outputs": [{"name": "answer", "schema": {"type": "string"}}],
                },
            }
        )
        graph["nodes"][-1]["data"]["nodeParam"]["streamOutput"] = True
        run, frames = self.run_graph(graph, text="workflow question")
        self.assert_calls(("user", "workflow question"))
        # Only the authenticated agent-runtime callback spends this root's invocation budget.
        root = ExecutionContext.objects.get(pk=run.context_id)
        self.assertEqual(root.remaining_budget, ExecutionContext().remaining_budget - 1)
        self.assertEqual(
            run.resolved_agents["agent::one"],
            {"agentId": self.agent.pk, "versionId": self.version.pk},
        )
        return run, frames

    def test_workflow_agent_node(self):
        run, frames = self.run_agent_node()
        self.assertEqual((run.status, run.output), ("completed", "model answer"))
        for messages in (frames, run.events):
            parts = [
                choice["delta"]["content"]
                for frame in messages
                for choice in frame["choices"]
                if choice["delta"].get("content")
            ]
            self.assertEqual(parts, ["model ", "answer"])

    def test_workflow_agent_provider_error(self):
        self.provider.mode = "error"
        run, frames = self.run_agent_node()
        self.assertEqual((run.status, run.output), ("failed", ""))
        for messages in (frames, run.events):
            errors = [frame for frame in messages if frame["code"]]
            self.assertTrue(errors)
            self.assertEqual(errors[0]["workflow_step"]["node"]["id"], "agent::one")
            self.assertEqual(errors[0]["code"], 23700)
            self.assertNotIn("private provider detail", str(messages))
