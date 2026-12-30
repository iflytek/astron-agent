"""Controlled Link HTTP boundary for deterministic failure and scheduling tests."""

import base64
import json
import subprocess
import threading
from urllib.parse import parse_qs, urlsplit

from astron_console.resources.models import Tool
from harness import CORE, HERE, IntegrationCase, JsonHandler, graph_with, http_server

TOOL_ID = "tool@echo01"
VERSION = "V2.1"
TOOL_APP = "tool-app"


def echo_node(name="echo", source="START", retries=0, timeout=10, version=VERSION):
    return {
        "id": "plugin::" + name,
        "data": {
            "label": name,
            "nodeParam": {"pluginId": TOOL_ID, "version": version, "operationId": "echo"},
            "retryConfig": {
                "shouldRetry": True,
                "maxRetries": retries,
                "timeout": timeout,
                "errorStrategy": 0,
            },
            "inputs": [
                {
                    "name": "message",
                    "schema": {
                        "type": "string",
                        "value": {
                            "type": "ref",
                            "content": {
                                "nodeId": source,
                                "name": "AGENT_USER_INPUT" if source == "START" else "answer",
                            },
                        },
                    },
                }
            ],
            "outputs": [{"name": "answer", "schema": {"type": "string"}}],
        },
    }


def query_of(call):
    return json.loads(base64.b64decode(call["payload"]["message"]["query"], validate=True))


class LinkHandler(JsonHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        if url.path != "/api/v1/tools/versions":
            return self.send_error(404)
        query = parse_qs(url.query)
        self.server.queries.append(query)
        tools = [tool for tool in self.server.tools if tool["version"] in query["versions"]]
        self.respond({"code": 0, "data": {"tools": tools}})

    def do_POST(self):
        if self.path != "/api/v1/tools/http_run":
            return self.send_error(404)
        call = self.json_body()
        self.server.calls.append(call)
        mode = self.server.mode
        if mode == "disconnect":
            return
        if mode == "error" or (mode == "retry" and len(self.server.calls) == 1):
            return self.respond({"header": {"code": 30403, "message": "controlled failure"}})
        if mode == "malformed":
            return self.respond({"header": {"code": 0, "message": "ok"}, "payload": {}})
        value = query_of(call)["message"]
        if value == "hold":
            self.server.arrived.set()
            if not self.server.release.wait(timeout=15):
                return
        output = {"answer": "echo:" + value} if mode != "empty" else {"answer": ""}
        try:
            self.respond(
                {
                    "header": {"code": 0, "message": "ok"},
                    "payload": {"text": {"text": json.dumps(output)}},
                }
            )
        except (BrokenPipeError, ConnectionResetError):
            if value != "hold":
                raise
        finally:
            if value == "hold":
                self.server.finished.set()


class ConsoleWorkflowCase(IntegrationCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.link = cls.enterClassContext(http_server(LinkHandler))
        cls.start_workflow(PLUGIN_BASE_URL=cls.link.url)

    def setUp(self):
        super().setUp()
        self.link.calls = []
        self.link.queries = []
        self.link.mode = "success"
        self.link.arrived = threading.Event()
        self.link.release = threading.Event()
        self.link.finished = threading.Event()
        self.addCleanup(self.release_request)
        self.link.tools = []
        self.install_tool(VERSION)

    def install_tool(self, version):
        operation = {
            "operationId": "echo",
            "parameters": [
                {"name": "message", "in": "query", "required": True, "schema": {"type": "string"}}
            ],
            "responses": {"200": {"description": "Echo result"}},
        }
        schema = {
            "openapi": "3.0.3",
            "info": {"title": "Echo", "version": "1"},
            "servers": [{"url": self.link.url}],
            "paths": {"/echo": {"get": operation}},
        }
        tool = Tool.objects.create(
            user_id=self.user.pk,
            name="echo",
            app_id=TOOL_APP,
            tool_id=TOOL_ID,
            version=version,
            operation_id="echo",
            method="GET",
            end_point="/echo",
            schema=json.dumps(schema),
        )
        self.link.tools.append({"id": tool.tool_id, "version": tool.version, "schema": tool.schema})

    def release_request(self):
        self.link.release.set()
        if self.link.arrived.is_set():
            self.assertTrue(self.link.finished.wait(3), "Held Link request did not finish")

    def check_requests(self, *messages, versions=None):
        versions = versions or [VERSION] * max(1, len(messages))
        self.assertEqual(
            self.link.queries,
            [
                {"app_id": [TOOL_APP], "tool_ids": [TOOL_ID], "versions": [version]}
                for version in versions
            ],
        )
        self.assertEqual(len(self.link.calls), len(messages))
        for index, (call, text) in enumerate(zip(self.link.calls, messages, strict=True)):
            self.assertEqual(call["header"]["app_id"], TOOL_APP)
            self.assertEqual(
                call["parameter"],
                {"tool_id": TOOL_ID, "operation_id": "echo", "version": versions[index]},
            )
            self.assertEqual(query_of(call), {"message": text})
        # Use Workflow's locked jsonschema dependency to check Link's actual schema.
        subprocess.run(
            [
                HERE / ".venv/workflow/bin/python",
                "-I",
                "-c",
                "import json, jsonschema, sys\n"
                "schema = json.load(open(sys.argv[1]))\n"
                "for call in json.load(sys.stdin): jsonschema.validate(call, schema)",
                CORE / "plugin/link/utils/json_schemas/schema_files/http_run_schema.json",
            ],
            input=json.dumps(self.link.calls),
            text=True,
            check=True,
            timeout=10,
        )

    def execute(self, mode="success", *, text="item-7", retries=0, timeout=10):
        self.link.mode = mode
        return self.run_graph(graph_with(echo_node(retries=retries, timeout=timeout)), text)
