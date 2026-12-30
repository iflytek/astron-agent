"""Console -> Workflow PluginNode -> real Link -> loopback provider tests."""

from __future__ import annotations

import json
from urllib.parse import parse_qs, unquote, urlsplit

from astron_console.resources.models import Tool
from harness import IntegrationCase, JsonHandler, graph_with, http_server, service

TOOL_ID = "tool@echo01"
TOOL_VERSION = "2026.12"
APP_ID = "tool-app"


class ProviderHandler(JsonHandler):
    def do_POST(self):
        request = self.json_body()
        parsed = urlsplit(self.path)
        self.server.calls.append(
            {
                "path": unquote(parsed.path),
                "query": parse_qs(parsed.query, keep_blank_values=True),
                "headers": {key: value for key, value in self.headers.items()},
                "body": request,
            }
        )
        if self.server.mode == "error":
            self.respond({"error": "provider rejected request"}, status=503)
            return
        self.respond({"answer": f"收到:{request['message']}"})


class LinkIntegrationTests(IntegrationCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.provider = cls.enterClassContext(http_server(ProviderHandler))
        cls.provider.mode = "success"
        cls.link_url = cls.enterClassContext(
            service(
                "link",
                {
                    "PROVIDER_URL": cls.provider.url,
                    "TOOL_ID": TOOL_ID,
                    "TOOL_VERSION": TOOL_VERSION,
                    "APP_ID": APP_ID,
                    "IP_WHITE_LIST": "127.0.0.1/32",
                    "OTLP_ENABLE": "0",
                },
            )
        )
        cls.start_workflow(PLUGIN_BASE_URL=cls.link_url)

    def setUp(self):
        super().setUp()
        self.provider.calls = []
        self.provider.mode = "success"
        self.tool = Tool.objects.create(
            user_id=self.user.pk,
            tool_id=TOOL_ID,
            version=TOOL_VERSION,
            name="Loopback echo",
            app_id=APP_ID,
            operation_id="echo",
            method="POST",
            end_point=f"{self.provider.url}/echo/{{item}}",
            schema="{}",
            status=1,
            deleted=0,
        )

    @staticmethod
    def plugin_node():
        text = {
            "type": "ref",
            "content": {"nodeId": "START", "name": "AGENT_USER_INPUT"},
        }
        return {
            "id": "plugin::echo",
            "data": {
                "label": "Loopback echo",
                "nodeParam": {
                    "pluginId": TOOL_ID,
                    "version": TOOL_VERSION,
                    "operationId": "echo",
                    "appId": APP_ID,
                },
                "inputs": [
                    {"name": name, "schema": {"type": "string", "value": text}}
                    for name in ("item", "note", "X-Trace", "message")
                ],
                "outputs": [{"name": "answer", "schema": {"type": "string"}}],
            },
        }

    def test_success_preserves_path_query_header_body_and_unicode(self):
        value = "中文 !@^*()"
        run, frames = self.run_graph(graph_with(self.plugin_node()), text=value)

        self.assertEqual(run.status, "completed", json.dumps(run.events, ensure_ascii=False))
        self.assertEqual(run.output, f"收到:{value}")
        self.assertEqual(len(self.provider.calls), 1)
        call = self.provider.calls[0]
        self.assertEqual(call["path"], f"/echo/{value}")
        self.assertEqual(call["query"], {"note": [value]})
        self.assertEqual(call["headers"]["X-Trace"].encode("latin1").decode(), value)
        self.assertEqual(call["body"], {"message": value})
        self.assertEqual(frames[-1]["workflow_step"]["node"]["id"], "flow_obj")

    def test_provider_failure_fails_plugin_node_and_run(self):
        self.provider.mode = "error"
        run, frames = self.run_graph(graph_with(self.plugin_node()), text="item-7")

        self.assertEqual(run.status, "failed")
        self.assertEqual(run.output, "")
        for messages in (frames, run.events):
            errors = [frame for frame in messages if frame["code"] != 0]
            self.assertTrue(errors)
            self.assertEqual(errors[0]["workflow_step"]["node"]["id"], "plugin::echo")
            self.assertEqual(errors[0]["code"], 21812)
            self.assertIn("Request error code: 503", errors[0]["message"])
        self.assertEqual(len(self.provider.calls), 1)

    def test_unregistered_version_never_reaches_provider(self):
        self.tool.version = "2026.11"
        self.tool.save(update_fields=["version"])
        node = self.plugin_node()
        node["data"]["nodeParam"]["version"] = self.tool.version
        run, frames = self.run_graph(graph_with(node))
        self.assertEqual((run.status, run.output), ("failed", ""))
        self.assertEqual(frames[-1]["workflow_step"]["node"]["id"], "plugin::echo")
        self.assertEqual(frames[-1]["code"], 21808)
        self.assertEqual(self.provider.calls, [])
