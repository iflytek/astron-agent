"""Exercise Console → Workflow → RPA → Xiaowu task polling."""

import secrets
from urllib.parse import urlsplit

from astron_console.resources.models import RpaAssistant, RpaField
from harness import IntegrationCase, JsonHandler, graph_with, http_server, service


class RobotHandler(JsonHandler):
    """Small Xiaowu-compatible endpoint controlled by each test scenario."""

    def do_POST(self):
        if urlsplit(self.path).path != "/create":
            return self.send_error(404)
        body = self.json_body()
        self.server.calls.append(
            {
                "method": "POST",
                "path": self.path,
                "body": body,
                "authorization": self.headers.get("Authorization"),
            }
        )
        self.respond({"code": "0000", "msg": "created", "data": {"executionId": "task-7"}})

    def do_GET(self):
        if urlsplit(self.path).path != "/status/task-7":
            return self.send_error(404)
        scenario = getattr(self.server, "scenario", "success")
        calls = [call for call in self.server.calls if call["method"] == "GET"]
        if scenario == "success":
            status = "PENDING" if not calls else "COMPLETED"
            execution = {"status": status}
            if status == "COMPLETED":
                execution["result"] = {
                    "code": "0000",
                    "msg": "done",
                    "data": {"answer": "report:item-7"},
                }
        elif scenario == "failure":
            status = "FAILED"
            execution = {
                "status": status,
                "error": "robot rejected item-7",
                "result": {"code": "RPA-FAIL", "msg": "robot rejected", "data": {}},
            }
        else:
            status = "PENDING"
            execution = {"status": status}
        self.server.calls.append(
            {
                "method": "GET",
                "path": self.path,
                "status": status,
                "authorization": self.headers.get("Authorization"),
            }
        )
        self.respond({"code": "0000", "msg": "ok", "data": {"execution": execution}})


class RpaIntegrationTests(IntegrationCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.provider = cls.enterClassContext(http_server(RobotHandler))
        url = cls.enterClassContext(
            service(
                "rpa",
                {
                    "XIAOWU_RPA_TASK_CREATE_URL": cls.provider.url + "/create",
                    "XIAOWU_RPA_TASK_QUERY_URL": cls.provider.url + "/status",
                    "XIAOWU_RPA_TASK_QUERY_INTERVAL": "1",
                    "XIAOWU_RPA_TIMEOUT": "3",
                    "XIAOWU_RPA_PING_INTERVAL": "1",
                },
            )
        )
        cls.start_workflow(RPA_BASE_URL=url)

    def setUp(self):
        super().setUp()
        self.provider.calls.clear()
        self.provider.scenario = "success"
        self.api_key = secrets.token_urlsafe(24)
        assistant = RpaAssistant.objects.create(
            user_id=str(self.user.pk),
            platform_id=1,
            assistant_name="integration-rpa",
            status=1,
        )
        RpaField.objects.create(
            assistant_id=assistant.pk,
            field_key="apiKey",
            field_value=self.api_key,
        )
        self.assistant = assistant

    def graph(self):
        return graph_with(
            {
                "id": "rpa::integration",
                "type": "custom",
                "data": {
                    "label": "RPA",
                    "nodeMeta": {"nodeType": "工具"},
                    "nodeParam": {
                        "assistantId": self.assistant.pk,
                        "projectId": "project-7",
                        "source": "xiaowu",
                        "rpaParams": {"execPosition": "EXECUTOR"},
                    },
                    "inputs": [
                        {
                            "name": "item",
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
            },
            output="answer",
            output_type="string",
        )

    def execute(self, scenario):
        self.provider.scenario = scenario
        run, frames = self.run_graph(self.graph(), text="item-7")
        calls = list(self.provider.calls)
        creates = [call for call in calls if call["method"] == "POST"]
        polls = [call for call in calls if call["method"] == "GET"]
        self.assertEqual(len(creates), 1)
        self.assertTrue(polls)
        create = creates[0]
        self.assertEqual(create["authorization"], f"Bearer {self.api_key}")
        self.assertEqual(
            create["body"],
            {
                "project_id": "project-7",
                "exec_position": "EXECUTOR",
                "params": {"item": "item-7"},
            },
        )
        for poll in polls:
            self.assertEqual(poll["authorization"], f"Bearer {self.api_key}")
        statuses = [poll["status"] for poll in polls]
        if scenario == "success":
            self.assertEqual(statuses, ["PENDING", "COMPLETED"])
        elif scenario == "failure":
            self.assertEqual(statuses, ["FAILED"])
        else:
            self.assertGreaterEqual(len(statuses), 2)
            self.assertTrue(all(status == "PENDING" for status in statuses))
        return run, frames

    def test_success(self):
        run, frames = self.execute("success")
        self.assertEqual(run.status, "completed")
        self.assertEqual(run.output, "report:item-7")
        self.assertTrue(frames)
        self.assertTrue(any(frame["workflow_step"]["node"]["id"] == "flow_obj" for frame in frames))

    def test_failure(self):
        run, frames = self.execute("failure")
        self.assertEqual(run.status, "failed")
        self.assertEqual(run.output, "")
        self.assertTrue(frames)
        self.assertIn("Task exec failed", frames[-1]["message"])

    def test_timeout(self):
        run, frames = self.execute("timeout")
        self.assertEqual(run.status, "failed")
        self.assertEqual(run.output, "")
        self.assertTrue(frames)
        self.assertIn("Timeout error", frames[-1]["message"])
