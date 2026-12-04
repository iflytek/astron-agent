import json
import uuid
from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import TestCase

from astron_console.accounts.models import User, UserProfile
from astron_console.agents.models import Agent, AgentState, AgentVersion
from astron_console.knowledge.models import Database, DatabaseField, DatabaseTable
from astron_console.resources.models import McpConfig, RpaAssistant, RpaField
from astron_console.spaces.models import Space, SpaceMember, SpacePermission
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows import authoring
from astron_console.workflows.authoring import relevant_entries
from astron_console.workflows.authoring_compiler import compile_plan
from astron_console.workflows.authoring_resource_nodes import (
    recheck_resource_bindings,
    resource_entries,
)
from astron_console.workflows.models import Workflow, WorkflowVersion
from astron_console.workflows.protocol import starter_graph, to_protocol
from astron_console.workflows.tests.test_authoring_compiler import bind, edge, op, plan


class AuthoringResourceNodeTests(TestCase):
    def setUp(self):
        self.scope = ResourceScope("owner", None, None)
        self.graph = starter_graph()
        self.workflow = Workflow.objects.create(
            uid="owner", app_id="qa", flow_id="main", data=json.dumps(self.graph)
        )

    def candidate(self, key, entry, operations, output):
        return compile_plan(
            self.graph,
            plan(
                [
                    op("addNode", key="step", kind=entry["kind"], label="处理"),
                    op("bindResource", node="step", resource=key),
                    *operations,
                    bind("end", "output", "step", output),
                    op("setField", node="end", field="outputMode", value=0),
                    edge("start", "step"),
                    edge("step", "end"),
                ]
            ),
            {key: entry},
        )

    def test_agent_and_versioned_flow_use_published_io_and_scoped_choices(self):
        agent = Agent.objects.create(uid=self.scope.uid, bot_name="审稿助手")
        version = AgentVersion.objects.create(agent_id=agent.pk, created_by="owner", definition={})
        AgentState.objects.create(agent_id=agent.pk, current_version_id=version.pk)
        Agent.objects.create(uid="owner", bot_name="未保存版本")
        child = Workflow.objects.create(uid="owner", flow_id="child", name="格式化", data="{}")
        version = WorkflowVersion.objects.create(
            flow_id=child.flow_id, version_num="v1", data=json.dumps(self.graph)
        )
        child.current_version_id = version.pk
        child.save(update_fields=["current_version_id"])
        for kind, target, source, pk in [
            ("agent", "input", "output", agent.pk),
            ("flow", "AGENT_USER_INPUT", "content", child.pk),
        ]:
            with self.subTest(kind=kind):
                catalog = resource_entries(self.scope, kind)
                key = f"{kind}-{pk}"
                self.assertEqual(set(catalog), {key})
                self.assertEqual(
                    relevant_entries(catalog, f"选择 [{key}]", [], self.graph, []), catalog
                )
                candidate = self.candidate(
                    key, catalog[key], [bind("step", target, "start", "userInput")], source
                )
                recheck_resource_bindings(candidate, self.scope, self.workflow)
                self.assertEqual(resource_entries(ResourceScope("other", None, None), kind), {})
        child.current_version_id = None
        child.save(update_fields=["current_version_id"])
        with self.assertRaisesRegex(ValidationError, "不可用"):
            recheck_resource_bindings(candidate, self.scope, self.workflow)

    def test_external_discovery_projects_only_public_contracts_and_rechecks_selection(self):
        mcp = McpConfig.objects.create(
            uid="owner", name="工单服务", sort_link="https://internal/private-route"
        )
        assistant = RpaAssistant.objects.create(
            user_id="owner", assistant_name="报表助手", platform_id=1
        )
        RpaField.objects.create(
            assistant_id=assistant.pk, field_key="token", field_value="private-rpa-token"
        )
        op_schema = {
            "name": "查工单",
            "inputSchema": {
                "properties": {"ticket": {"type": "string", "default": "private-default"}},
                "required": ["ticket"],
            },
        }
        mcp_meta = {mcp.pk: {"tools": {"servers": [{"server_status": 0, "tools": [op_schema]}]}}}
        robot = {
            "project_id": "p1",
            "version": 1,
            "name": "生成报表",
            "parameters": [
                {"varDirection": 0, "varName": "ticket", "type": "string", "required": True},
                {"varDirection": 1, "varName": "report", "type": "string"},
            ],
        }
        with (
            patch("astron_console.resources.mcp.discover_many", return_value=mcp_meta),
            patch("astron_console.resources.rpa.robot_list", return_value={"records": [robot]}),
        ):
            for kind, output in [("mcp", "result"), ("rpa", "report")]:
                with self.subTest(kind=kind):
                    catalog = resource_entries(self.scope, kind)
                    key, entry = next(iter(catalog.items()))
                    self.assertNotIn("private", json.dumps(entry))
                    candidate = self.candidate(
                        key, entry, [bind("step", "ticket", "start", "userInput")], output
                    )
                    self.assertNotIn("private", json.dumps(candidate))
                    recheck_resource_bindings(candidate, self.scope, self.workflow)
            robot["version"] = 2
            with self.assertRaisesRegex(ValidationError, "已变化"):
                recheck_resource_bindings(candidate, self.scope, self.workflow)

    def test_database_structured_modes_compile_and_translate_filter_slot(self):
        db = Database.objects.create(uid="owner", name="业务数据库", db_id=302)
        table = DatabaseTable.objects.create(db_id=db.pk, name="tickets")
        field = DatabaseField.objects.create(
            tb_id=table.pk, name="title", type="String", is_required=1
        )
        key, entry = next(iter(resource_entries(self.scope, "database").items()))
        # A legacy external DB ID may collide with the chosen DB's local ID.
        Database.objects.create(uid="owner", name="其他数据库", db_id=db.pk)
        for action in ("select", "insert", "update", "delete"):
            with self.subTest(action=action):
                ops = []
                config = {"action": action}
                if action != "delete":
                    config["fields"] = ["title"]
                if action != "insert":
                    ops.append(bind("step", "searchValue", "start", "userInput"))
                    config["where"] = [{"field": "title", "operator": "=", "input": "searchValue"}]
                if action in {"insert", "update"}:
                    ops.append(op("bindInput", node="step", input="title", literal="修订"))
                ops.append({"op": "configureDatabase", "node": "step", **config})
                candidate = self.candidate(key, entry, ops, "isSuccess")
                recheck_resource_bindings(candidate, self.scope, self.workflow)
                protocol = to_protocol(candidate, self.workflow, self.scope)
                data = protocol["data"]["nodes"][-1]["data"]
                params = data["nodeParam"]
                self.assertEqual(params["dbId"], 302)
                self.assertIsNone(params["spaceId"])
                self.assertEqual(params["tableName"], "tickets")
                outputs = {p["name"]: p for p in data["outputs"]}
                if action == "delete":
                    self.assertNotIn("outputList", outputs)
                else:
                    projection = outputs["outputList"]["schema"]["items"]
                    self.assertEqual(projection["required"], ["title"])
                    self.assertEqual(projection["properties"]["title"]["type"], "string")
                if action != "insert":
                    self.assertEqual(params["cases"][0]["conditions"][0]["varIndex"], "searchValue")
                self.assertNotIn("sql", params)
        field.delete()
        with self.assertRaisesRegex(ValidationError, "字段不匹配"):
            recheck_resource_bindings(candidate, self.scope, self.workflow)
        with self.assertRaisesRegex(ValidationError, "筛选条件"):
            self.candidate(
                key,
                entry,
                [{"op": "configureDatabase", "node": "step", "action": "delete"}],
                "isSuccess",
            )

    def test_shared_table_executes_in_its_authorized_space(self):
        space = Space.objects.create(name="服务团队", uid="owner")
        SpaceMember.objects.create(space_id=space.pk, uid="member", role=3)
        SpacePermission.objects.update_or_create(
            permission_key="DataBaseController_getDatabaseInfo_GET", defaults={"member": True}
        )
        db = Database.objects.create(uid="owner", db_id=302, space_id=space.pk)
        DatabaseTable.objects.create(db_id=db.pk, name="tickets")
        scope = ResourceScope("member", space.pk, None)
        key, entry = next(iter(resource_entries(scope, "database").items()))
        graph = self.candidate(
            key,
            entry,
            [{"op": "configureDatabase", "node": "step", "action": "select"}],
            "outputList",
        )
        params = to_protocol(graph, self.workflow, scope)["data"]["nodes"][-1]["data"]["nodeParam"]
        self.assertEqual(params["spaceId"], str(space.pk))
        self.assertEqual(params["uid"], "member")

    def test_choose_table_preview_and_apply_through_turn_api(self):
        user = User.objects.create_user(id="owner", username="owner")
        UserProfile.objects.create(uid=user.pk, username=user.username)
        self.client.force_login(user)
        db = Database.objects.create(uid=user.pk, name="业务库", db_id=302)
        table = DatabaseTable.objects.create(db_id=db.pk, name="tickets")
        key = f"table-{table.pk}"
        root = f"/workflow/{self.workflow.pk}/authoring"
        initial = "读取数据表的前五条记录"
        find = {
            "kind": "find_resource",
            "resourceKind": "database",
            "query": "",
            "step": "读取数据表",
            "outline": ["读取数据表", "返回前五条记录"],
        }
        query = plan(
            [
                op("addNode", key="step", kind="database", label="读取记录"),
                op("bindResource", node="step", resource=key),
                {"op": "configureDatabase", "node": "step", "action": "select", "limit": 5},
                bind("end", "output", "step", "outputList"),
                op("setField", node="end", field="outputMode", value=0),
                edge("start", "step"),
                edge("step", "end"),
            ]
        )

        def send(path, payload):
            response = self.client.post(path, payload, content_type="application/json")
            self.assertEqual(response.status_code, 200, response.content)
            return response.json()["data"]

        def turn(instruction, **kwargs):
            return send(
                root + "/turns",
                {
                    "instruction": instruction,
                    "modelId": 1,
                    "requestId": str(uuid.uuid4()),
                    "baseRevision": 0,
                    **kwargs,
                },
            )

        with (
            patch.object(authoring, "resolve_resources", return_value={"model_config": {}}),
            patch.object(
                authoring, "completion", side_effect=[json.dumps(find), json.dumps(query)]
            ),
            patch.object(authoring, "validate_graph"),
        ):
            choice = turn(initial)
            self.assertEqual(choice["choices"], [{"label": "tickets", "value": key}])
            proposal = turn(f"选择 tickets [{key}]", parentTurnId=choice["turnId"])
            self.assertTrue(proposal["applyAllowed"], proposal)
            self.workflow.refresh_from_db()
            self.assertEqual(json.loads(self.workflow.data), self.graph)
            saved = send(f"{root}/proposals/{proposal['turnId']}/apply", {"expectedRevision": 0})
            self.assertEqual(saved["appliedRevision"], 1)
        self.workflow.refresh_from_db()
        read_node = json.loads(self.workflow.data)["nodes"][-1]
        self.assertEqual(read_node["data"]["nodeParam"]["limit"], 5)

    def test_new_resource_requirement_and_contract_input_names(self):
        with self.assertRaisesRegex(ValidationError, "选择可用资源"):
            compile_plan(
                self.graph, plan([op("addNode", key="step", kind="rpa", label="整理报表")]), {}
            )
        with self.assertRaisesRegex(ValidationError, "未在已绑定"):
            self.candidate(
                "agent-4",
                {"kind": "agent", "name": "示例", "agentId": 4, "inputs": [], "outputs": []},
                [bind("step", "invented", "start", "userInput")],
                "output",
            )
