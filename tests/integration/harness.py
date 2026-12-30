"""Shared loopback services and assertions for cross-service integration tests."""

import asyncio
import json
import secrets
import socket
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
from asgiref.sync import async_to_sync
from astron_console.accounts.models import User, UserProfile
from astron_console.workflows.models import ExecutionContext, Workflow, WorkflowRun
from astron_console.workflows.protocol import starter_graph
from django.test import LiveServerTestCase, override_settings

HERE = Path(__file__).resolve().parent
CORE = HERE.parents[1] / "core"


@contextmanager
def service(name, env):
    """Pass an already bound socket so concurrent suites cannot claim the same port."""
    with socket.socket() as sock, tempfile.TemporaryDirectory() as directory:
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        python_path = str(CORE) if name != "database" else f"{CORE}:{CORE / 'memory'}"
        process = subprocess.Popen(
            [HERE / ".venv" / name / "bin/python", HERE / f"{name}_server.py", str(sock.fileno())],
            cwd=directory,
            pass_fds=(sock.fileno(),),
            env={"PYTHONPATH": python_path, "LOGURU_LEVEL": "CRITICAL", **env},
        )
        try:
            deadline = time.monotonic() + 60
            with httpx.Client(timeout=1, trust_env=False) as client:
                while process.poll() is None:
                    try:
                        if client.get(f"{url}/openapi.json").is_success:
                            break
                    except httpx.TransportError:
                        pass
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"{name} startup timed out")
                    time.sleep(0.1)
                else:
                    raise RuntimeError(f"{name} exited during startup: {process.returncode}")
            yield url
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


class JsonHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def json_body(self):
        return json.loads(self.rfile.read(int(self.headers["Content-Length"])))

    def respond(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def http_server(handler):
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        server.url = f"http://127.0.0.1:{server.server_port}"
        server.calls = []
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def graph_with(node, output="answer", output_type="string"):
    """Insert a node or linear sequence, resolving START references to the generated ID."""
    graph = starter_graph()
    start, end = graph["nodes"]
    nodes = deepcopy(node if isinstance(node, list) else [node])
    for item in nodes:
        for field in item["data"].get("inputs", []):
            value = field["schema"].get("value", {})
            if value.get("type") == "ref" and value["content"]["nodeId"] == "START":
                value["content"]["nodeId"] = start["id"]
    end_input = end["data"]["inputs"][0]["schema"]
    end_input["type"] = output_type
    end_input["value"]["content"] = {"nodeId": nodes[-1]["id"], "name": output}
    graph["nodes"] = [start, *nodes, end]
    graph["edges"] = [
        {"source": a["id"], "target": b["id"]}
        for a, b in zip(graph["nodes"], graph["nodes"][1:], strict=False)
    ]
    return graph


async def read_events(response):
    async with asyncio.timeout(30):
        content = b"".join([part async for part in response.streaming_content]).decode()
    events = []
    for frame in content.split("\n\n"):
        fields = dict(line.split(": ", 1) for line in frame.splitlines() if ": " in line)
        if "data" in fields:
            events.append((fields.get("event", "message"), json.loads(fields["data"])))
    return events


@override_settings(STATIC_URL="/static/", MEDIA_URL="/media/")
class IntegrationCase(LiveServerTestCase):
    host = "127.0.0.1"

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.key = secrets.token_urlsafe(36)
        cls.enterClassContext(override_settings(WORKFLOW_INTERNAL_API_KEY=cls.key))

    @classmethod
    def start_workflow(cls, **env):
        url = cls.enterClassContext(
            service(
                "workflow",
                {
                    "CONSOLE_INTERNAL_BASE_URL": cls.live_server_url,
                    "WORKFLOW_INTERNAL_API_KEY": cls.key,
                    **env,
                },
            )
        )
        cls.enterClassContext(override_settings(WORKFLOW_URL=url))

    def setUp(self):
        self.user = User.objects.create_user(id="integration-user", username="owner")
        UserProfile.objects.create(uid=self.user.pk, username=self.user.username)
        self.client.force_login(self.user)

    def open_graph(self, graph, text="item-7", *, app_id="workflow-app", flow_id=None):
        workflow = Workflow.objects.create(
            uid=self.user.pk,
            app_id=app_id,
            flow_id=flow_id or secrets.token_hex(8),
            name="integration",
            data=json.dumps(graph),
        )
        response = self.client.post(
            "/workflow/chat",
            {"flowId": workflow.flow_id, "inputs": {"AGENT_USER_INPUT": text}, "debug": True},
            content_type="application/json",
        )
        self.addCleanup(response.close)
        self.assertEqual(
            response.status_code, 200, None if response.streaming else response.content
        )
        self.assertTrue(response["Content-Type"].startswith("text/event-stream"))
        return response

    def run_graph(self, graph, text="item-7", **kwargs):
        response = self.open_graph(graph, text, **kwargs)
        return self.check_events(async_to_sync(read_events)(response))

    def check_events(self, events):
        self.assertEqual(events[0][0], "run")
        self.assertEqual(events[-1][0], "run-end")
        self.assertEqual([kind for kind, _ in events if kind != "message"], ["run", "run-end"])
        run = WorkflowRun.objects.get(pk=events[0][1]["runId"])
        terminal = events[-1][1]
        self.assertEqual(terminal["runId"], run.pk)
        self.assertEqual(terminal["status"], run.status)
        self.assertEqual(terminal["error"], run.error)
        self.assertEqual(ExecutionContext.objects.get(pk=run.context_id).status, run.status)
        frames = [data for kind, data in events if kind == "message"]
        if run.status == "completed":
            for messages in (frames, run.events):
                self.assertTrue(all(frame["code"] == 0 for frame in messages))
                content = "".join(
                    choice["delta"].get("content") or ""
                    for frame in messages
                    for choice in frame["choices"]
                )
                self.assertEqual(content, run.output)
                self.assertEqual(messages[-1]["workflow_step"]["node"]["id"], "flow_obj")
                self.assertEqual(messages[-1]["choices"][0]["finish_reason"], "stop")
        return run, frames
