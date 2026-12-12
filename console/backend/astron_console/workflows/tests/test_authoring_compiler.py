import json
from unittest.mock import patch

from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TestCase

from astron_console.resources.models import ConfigInfo, Model
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.authoring_compiler import (
    catalog_for,
    check_resources,
    compile_plan,
    project_graph,
)
from astron_console.workflows.protocol import starter_graph


def op(action, **values):
    return {"op": action, **values}


def bind(node, name, source, output):
    return {"op": "bindInput", "node": node, "input": name, "from": [source, output]}


def edge(source, target, **extra):
    return op("connect", source=source, target=target, **extra)


def plan(operations):
    return {"schemaVersion": 1, "kind": "plan", "operations": operations}


class AuthoringCompilerTests(TestCase):
    def setUp(self):
        self.graph = starter_graph()
        self.scope = ResourceScope("author", None, None)
        self.minutes = [
            op("addNode", key="minutes", kind="spark-llm", label="会议纪要"),
            op("setField", node="minutes", field="instruction", value="整理决议与行动项。"),
            bind("minutes", "sourceText", "start", "userInput"),
            bind("end", "output", "minutes", "answer"),
            edge("start", "minutes"),
            edge("minutes", "end"),
        ]

    def test_minutes_round_trip_and_stable_ids(self):
        result = compile_plan(self.graph, plan(self.minutes), {})
        self.assertEqual(result, compile_plan(self.graph, plan(self.minutes), {}))
        self.assertEqual(len(self.graph["nodes"]), 2)
        node = result["nodes"][-1]
        self.assertEqual(node["data"]["nodeParam"]["template"], "{{input}}")
        self.assertEqual(check_resources(result, None, self.scope)[0]["nodeId"], node["id"])
        result["nodes"][0]["privateField"] = {"original": "preserved"}
        revised = compile_plan(
            result,
            plan([op("setField", node=node["id"], field="instruction", value="按责任团队分组。")]),
            {},
        )
        self.assertEqual(revised["nodes"][0], result["nodes"][0])
        self.assertEqual(revised["nodes"][1], result["nodes"][1])
        self.assertEqual(revised["edges"], result["edges"])
        self.assertEqual(revised["nodes"][-1]["position"], node["position"])

    def test_conditional_final_text_from_constant_or_tool(self):
        tool = {
            "kind": "plugin",
            "name": "工单查询",
            "pluginId": "T",
            "operationId": "findTicket",
            "version": "V2.0",
            "inputs": [{"name": "ticketId", "type": "string", "required": True}],
            "outputs": [{"name": "status", "type": "string", "required": False}],
            "businessInput": [],
        }
        ops = [
            op("addOutput", node="start", name="ticket", type="string", required=False),
            op("addNode", key="lookup", kind="plugin", label="查询工单"),
            op("bindResource", node="lookup", resource="tool-3"),
            bind("lookup", "ticketId", "start", "ticket"),
            op(
                "conditionalReply",
                input=["start", "ticket"],
                operator="empty",
                then={"text": "请补充工单号"},
                otherwise={"via": ["lookup"], "from": ["lookup", "status"]},
            ),
        ]
        base = compile_plan(self.graph, plan(ops), {"tool-3": tool})
        end = base["nodes"][1]
        self.assertEqual(end["data"]["nodeParam"]["template"], "{{matched}}{{otherwise}}")
        self.assertEqual(
            {n["id"] for n in base["nodes"] if n["id"].startswith("text-joiner::")},
            {p["schema"]["value"]["content"]["nodeId"] for p in end["data"]["inputs"]},
        )
        by_label = {n["data"]["label"]: n for n in base["nodes"]}
        route = by_label["判断返回分支"]
        condition, fallback = route["data"]["nodeParam"]["cases"]
        destinations = {
            e["sourceHandle"]: e["target"] for e in base["edges"] if e["source"] == route["id"]
        }
        self.assertEqual(destinations[condition["id"]], by_label["条件成立时返回"]["id"])
        self.assertEqual(destinations[fallback["id"]], by_label["查询工单"]["id"])
        with self.assertRaisesRegex(ValidationError, "分支返回"):
            compile_plan(base, plan([edge("start", by_label["条件成立时返回"]["id"])]), {})

    def test_follow_up_can_replace_complete_conditional_reply_with_direct_answer(self):
        first = compile_plan(
            self.graph,
            plan(
                [
                    op(
                        "conditionalReply",
                        input=["start", "userInput"],
                        operator="empty",
                        then={"text": "补充输入"},
                        otherwise={"from": ["start", "userInput"]},
                    )
                ]
            ),
            {},
        )
        end = first["nodes"][1]
        route = end["data"]["branchReturnRoute"]
        replies = [port["schema"]["value"]["content"]["nodeId"] for port in end["data"]["inputs"]]
        reset_inputs = [
            op("removeInput", node="end", input="matched"),
            op("removeInput", node="end", input="otherwise"),
            bind("end", "output", "start", "userInput"),
            op("setField", node="end", field="template", value="{{output}}"),
        ]
        revised = compile_plan(
            first,
            plan(
                [
                    *[op("deleteNode", node=n) for n in [route, *replies]],
                    edge("start", "end"),
                    *reset_inputs,
                ]
            ),
            {},
        )
        self.assertNotIn("branchReturnRoute", revised["nodes"][1]["data"])
        self.assertIn("branchReturnRoute", end["data"])
        self.assertEqual(len(revised["nodes"]), 2)
        self.assertEqual(revised["nodes"][1]["data"]["inputs"][0]["name"], "output")
        # Keep one old reply attached to the end. The graph is connected but the earlier
        # two-way return contract has only been partially dismantled.
        with self.assertRaisesRegex(ValidationError, "分支返回"):
            compile_plan(
                first,
                plan(
                    [
                        op("deleteNode", node=route),
                        op("deleteNode", node=replies[0]),
                        edge("start", replies[1]),
                        *reset_inputs,
                    ]
                ),
                {},
            )

    def test_conditional_reply_keeps_existing_work_on_conflicting_connections(self):
        base = compile_plan(self.graph, plan(self.minutes), {})
        with self.assertRaisesRegex(ValidationError, "明确要替换"):
            compile_plan(
                base,
                plan(
                    [
                        op(
                            "conditionalReply",
                            input=["start", "userInput"],
                            operator="empty",
                            then={"text": "empty"},
                            otherwise={"text": "filled"},
                        )
                    ]
                ),
                {},
            )
        self.assertEqual(len(base["nodes"]), 3)

    def test_branch_and_typed_tool(self):
        tool = {
            "kind": "plugin",
            "name": "查询订单",
            "pluginId": "tool-1",
            "operationId": "find",
            "version": "V1",
            "businessInput": [],
            "inputs": [{"name": "order", "type": "string", "required": True}],
            "outputs": [{"name": "status", "type": "string", "required": False}],
        }
        ops = [
            op("addNode", key=k, kind=t, label=k)
            for k, t in (
                ("route", "if-else"),
                ("ask", "message"),
                ("lookup", "plugin"),
                ("reply", "message"),
            )
        ]
        ops += [
            bind("route", "order", "start", "userInput"),
            op(
                "setBranches",
                node="route",
                branches=[
                    {
                        "key": "empty",
                        "logic": "and",
                        "conditions": [{"left": "order", "operator": "empty"}],
                    },
                    {"key": "otherwise", "default": True},
                ],
            ),
            op("bindResource", node="lookup", resource="tool-1"),
            bind("lookup", "order", "start", "userInput"),
            bind("reply", "status", "lookup", "status"),
            op("setField", node="ask", field="template", value="请补充订单号"),
            op("setField", node="reply", field="template", value="{{status}}"),
            op("setField", node="end", field="outputMode", value=0),
            op("removeInput", node="end", input="output"),
            edge("start", "route"),
            edge("route", "ask", branch="empty"),
            edge("route", "lookup", branch="otherwise"),
            edge("lookup", "reply"),
            edge("ask", "end"),
            edge("reply", "end"),
        ]
        catalog = {"tool-1": tool}
        result = compile_plan(self.graph, plan(ops), catalog)
        route = result["nodes"][2]
        cases = route["data"]["nodeParam"]["cases"]
        self.assertEqual(
            cases[0]["conditions"][0]["leftVarIndex"], route["data"]["inputs"][0]["id"]
        )
        self.assertEqual(
            {c["id"] for c in cases},
            {e["sourceHandle"] for e in result["edges"] if e["source"] == route["id"]},
        )
        for failure in (
            ops[:-1],
            ops + [bind("end", "output", "lookup", "status")],
            ops + [op("removeInput", node="route", input="order")],
        ):
            with self.assertRaises(ValidationError):
                compile_plan(self.graph, plan(failure), catalog)

    def test_bypassing_a_producer_invalidates_an_untouched_downstream_reference(self):
        # Initially both branch paths pass through P before merging at B. C consumes P after B.
        operations = [
            op("addNode", key="route", kind="if-else", label="route"),
            bind("route", "text", "start", "userInput"),
            op(
                "setBranches",
                node="route",
                branches=[
                    {
                        "key": "empty",
                        "logic": "and",
                        "conditions": [{"left": "text", "operator": "empty"}],
                    },
                    {"key": "otherwise", "default": True},
                ],
            ),
        ]
        for key in ("a", "p", "b", "c"):
            operations.extend(
                [
                    op("addNode", key=key, kind="text-joiner", label=key),
                    op(
                        "setField",
                        node=key,
                        field="template",
                        value="{{source}}" if key == "c" else key,
                    ),
                ]
            )
        operations += [
            edge("start", "route"),
            edge("route", "a", branch="empty"),
            edge("route", "a", branch="otherwise"),
            edge("a", "p"),
            edge("p", "b"),
            edge("b", "c"),
            edge("c", "end"),
            bind("c", "source", "p", "output"),
        ]
        base = compile_plan(self.graph, plan(operations), {})
        ids = {n["data"]["label"]: n["id"] for n in base["nodes"]}
        route = next(n for n in base["nodes"] if n["id"] == ids["route"])
        default = route["data"]["nodeParam"]["cases"][-1]["id"]
        bypass = [
            op("disconnect", source=ids["route"], target=ids["a"], branch=default),
            edge(ids["route"], ids["b"], branch=default),
        ]
        with self.assertRaisesRegex(ValidationError, "c 的输入 source.*上游"):
            compile_plan(base, plan(bypass), {})
        # An existing nested output path is opaque to the authoring adapters. Repair the affected
        # source only; the extra port remains valid on both paths and must survive unchanged.
        consumer = next(n for n in base["nodes"] if n["id"] == ids["c"])
        legacy = {
            "id": "legacy-slot",
            "name": "legacy",
            "schema": {
                "type": "string",
                "value": {
                    "type": "ref",
                    "content": {
                        "id": "nested-field",
                        "nodeId": base["nodes"][0]["id"],
                        "name": "object.name",
                    },
                },
            },
        }
        base["nodes"][0]["data"]["outputs"].append(
            {
                "id": "object-output",
                "name": "object",
                "schema": {
                    "type": "object",
                    "properties": [{"id": "nested-field", "name": "name", "type": "string"}],
                },
            }
        )
        consumer["data"]["inputs"].append(legacy)
        fixed = compile_plan(
            base, plan(bypass + [bind(ids["c"], "source", ids["b"], "output")]), {}
        )
        self.assertIn(
            legacy, next(n for n in fixed["nodes"] if n["id"] == ids["c"])["data"]["inputs"]
        )

    def test_adding_unrelated_output_preserves_nested_canvas_reference(self):
        start, end = self.graph["nodes"]
        start["data"]["outputs"].append(
            {
                "id": "order-output",
                "name": "order",
                "schema": {
                    "type": "object",
                    "properties": [{"id": "order-id", "name": "id", "type": "string"}],
                },
            }
        )
        value = {"id": "order-id", "nodeId": start["id"], "name": "order.id"}
        end["data"]["inputs"][0]["schema"]["value"]["content"] = value
        self.graph["edges"] = [{"source": start["id"], "target": end["id"]}]
        add_deadline = plan(
            [op("addOutput", node="start", name="deadline", type="string", required=False)]
        )
        updated = compile_plan(self.graph, add_deadline, {})
        self.assertEqual(updated["nodes"][1], end)
        self.assertEqual(updated["nodes"][0]["data"]["outputs"][-1]["name"], "deadline")
        value["id"] = "order-output"
        with self.assertRaisesRegex(ValidationError, "不存在的输出"):
            compile_plan(self.graph, add_deadline, {})

    def test_rebinding_tool_checks_removed_child_and_preserves_retained_child_identity(self):
        prop = {"name": "id", "type": "string", "required": True}
        output = {"name": "order", "type": "object", "required": True, "properties": [prop]}
        tool = {
            "kind": "plugin",
            "name": "查询",
            "pluginId": "P",
            "operationId": "query",
            "version": "1",
            "inputs": [],
            "outputs": [output],
            "businessInput": [],
        }
        base = compile_plan(
            self.graph,
            plan(
                [
                    op("addNode", key="query", kind="plugin", label="查询"),
                    op("bindResource", node="query", resource="tool"),
                    bind("end", "output", "query", "order.id"),
                    edge("start", "query"),
                    edge("query", "end"),
                ]
            ),
            {"tool": tool},
        )
        lookup = base["nodes"][-1]
        rebind = plan([op("bindResource", node=lookup["id"], resource="tool")])
        output["properties"].append({"name": "deadline", "type": "string", "required": False})
        updated = compile_plan(base, rebind, {"tool": tool})
        self.assertEqual(updated["nodes"][1], base["nodes"][1])
        leaf = updated["nodes"][-1]["data"]["outputs"][0]["schema"]["properties"][0]
        self.assertEqual(
            leaf["id"], base["nodes"][1]["data"]["inputs"][0]["schema"]["value"]["content"]["id"]
        )
        # Rebinding to a version with no output children must also clear the last old child.
        del output["properties"]
        with self.assertRaisesRegex(ValidationError, "不存在的输出"):
            compile_plan(base, rebind, {"tool": tool})

    def test_knowledge_model_and_catalog_separation(self):
        model = Model.objects.create(
            uid=self.scope.uid,
            name="执行模型",
            domain="stable",
            url="https://private.internal",
            api_key="test-private-token",
            provider="openai",
            enable=True,
        )
        Model.objects.create(
            uid="someone-else", name="other model", api_key="other", url="https://other.test"
        )
        catalog = catalog_for(self.scope)
        self.assertEqual(set(catalog), {f"model-{model.pk}"})
        rendered = json.dumps(catalog)
        self.assertNotIn(model.api_key, rendered)
        self.assertNotIn(model.url, rendered)
        catalog["repo-1"] = {
            "kind": "knowledge-base",
            "name": "售后库",
            "coreRepoId": "core-repo",
            "id": "1",
            "tag": "RAG",
        }
        ops = self.minutes[:-2] + [
            op("addNode", key="search", kind="knowledge-base", label="检索"),
            bind("search", "query", "start", "userInput"),
            op("bindResource", node="search", resource="repo-1"),
            op("bindResource", node="minutes", resource=f"model-{model.pk}"),
            bind("minutes", "results", "search", "results"),
            edge("start", "search"),
            edge("search", "minutes"),
            edge("minutes", "end"),
        ]
        result = compile_plan(self.graph, plan(ops), catalog)
        self.assertEqual(result["nodes"][2]["data"]["nodeParam"]["serviceId"], model.domain)
        self.assertEqual(result["nodes"][3]["data"]["nodeParam"]["repoId"], ["core-repo"])
        with patch(
            "astron_console.workflows.authoring_catalog.authorized_params",
            side_effect=PermissionDenied,
        ):
            with self.assertRaises(PermissionDenied):
                check_resources(result, None, self.scope)

    def test_split_text_and_preserve_opaque_nodes(self):
        ops = [
            op("addNode", key="split", kind="text-joiner", label="拆分"),
            op("setField", node="split", field="separator", value="\n"),
            bind("split", "input", "start", "userInput"),
            bind("end", "output", "split", "output"),
            edge("start", "split"),
            edge("split", "end"),
        ]
        result = compile_plan(self.graph, plan(ops), {})
        self.assertEqual(result["nodes"][1]["data"]["inputs"][0]["schema"]["type"], "array-string")
        before = result["nodes"][-1]
        identifier = before["id"]
        before["id"] = "legacy-extension::opaque"
        before["retained"] = {"field": 9}
        for edge_item in result["edges"]:
            for field in ("source", "target"):
                if edge_item[field] == identifier:
                    edge_item[field] = before["id"]
        result["nodes"][1]["data"]["inputs"][0]["schema"]["value"]["content"]["nodeId"] = before[
            "id"
        ]
        modified = compile_plan(
            result, plan([op("setField", node="start", field="label", value="开始处理")]), {}
        )
        self.assertEqual(modified["nodes"][-1], before)
        with self.assertRaises(ValidationError):
            compile_plan(
                result, plan([op("setField", node=before["id"], field="label", value="新标签")]), {}
            )

    def test_unsupported_and_disabled_nodes_and_bad_fields(self):
        ops = self.minutes
        broken = [
            ops + [op("setField", node="minutes", field="url", value="arbitrary")],
            ops + [op("bindResource", node="minutes", resource="unknown")],
            ops + [edge("end", "start")],
            ops + [op("addNode", key="custom", kind="unregistered", label="custom")],
        ]
        for operations in broken:
            with self.assertRaises(ValidationError):
                compile_plan(self.graph, plan(operations), {})
        result = compile_plan(self.graph, plan(ops), {})
        node = result["nodes"][-1]
        node["data"]["nodeParam"]["url"] = "https://hidden.internal"
        self.assertNotIn("hidden.internal", json.dumps(project_graph(result)))
        with self.assertRaises(ValidationError):
            compile_plan(result, plan([op("deleteNode", node=node["id"])]), {})
        ConfigInfo.objects.filter(
            category="WORKFLOW_NODE_TEMPLATE", value__contains='"spark-llm"'
        ).update(is_valid=0)
        with self.assertRaises(ValidationError):
            compile_plan(self.graph, plan(ops), {})
