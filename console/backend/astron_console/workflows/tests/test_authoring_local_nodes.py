from types import SimpleNamespace

from django.core.exceptions import ValidationError
from django.test import TestCase

from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.authoring_compiler import check_resources, compile_plan, project_graph
from astron_console.workflows.protocol import starter_graph, to_protocol
from astron_console.workflows.tests.test_authoring_compiler import bind, edge, op, plan


def add(key, kind):
    return op("addNode", key=key, kind=kind, label=key)


def field(node, name, value):
    return op("setField", node=node, field=name, value=value)


class LocalNodeTests(TestCase):
    def compile(self, ops, graph=None):
        return compile_plan(graph or starter_graph(), plan(ops), {})

    def test_decision_and_aggregation_on_distinct_branches(self):
        ops = [
            add("route", "decision-making"),
            bind("route", "Query", "start", "userInput"),
            field(
                "route",
                "intents",
                [
                    {"key": "sales", "name": "销售", "description": "购买"},
                    {"key": "fallback", "default": True},
                ],
            ),
            add("salesReply", "text-joiner"),
            field("salesReply", "template", "销售"),
            add("otherReply", "text-joiner"),
            field("otherReply", "template", "其他"),
            add("merge", "variable-aggregation"),
            field("merge", "candidates", [["salesReply", "output"], ["otherReply", "output"]]),
            bind("end", "output", "merge", "output"),
            edge("start", "route"),
            edge("route", "salesReply", branch="sales"),
            edge("route", "otherReply", branch="fallback"),
            edge("salesReply", "merge"),
            edge("otherReply", "merge"),
            edge("merge", "end"),
        ]
        graph = self.compile(ops)
        route = graph["nodes"][2]
        ids = [row["id"] for row in route["data"]["nodeParam"]["intentChains"]]
        self.assertEqual(
            ids, [e["sourceHandle"] for e in graph["edges"] if e["source"] == route["id"]]
        )
        self.assertEqual(
            [issue["nodeId"] for issue in check_resources(graph, None, None)], [route["id"]]
        )
        self.assertEqual(
            project_graph(graph)["nodes"][2]["fields"]["intentChains"][0]["name"], "销售"
        )
        with self.assertRaises(ValidationError):
            self.compile([*ops, edge("route", "end")])

    def test_optional_aggregation_candidates_retain_ports_on_existing_draft(self):
        graph = self.compile(
            [
                op("addOutput", node="start", name="alternative", type="string", required=False),
                add("merge", "variable-aggregation"),
                field("merge", "candidates", [["start", "userInput"], ["start", "alternative"]]),
                bind("end", "output", "merge", "output"),
                edge("start", "merge"),
                edge("merge", "end"),
            ]
        )
        updated = self.compile(
            [op("setStartRequired", node="start", name="userInput", required=False)], graph
        )
        primary = graph["nodes"][0]["data"]["outputs"][0]
        self.assertEqual(updated["nodes"][0]["data"]["outputs"][0], {**primary, "required": False})
        self.assertEqual(updated["nodes"][1:], graph["nodes"][1:])
        self.assertEqual(updated["edges"], graph["edges"])
        projected = project_graph(updated)["nodes"][0]["outputs"]
        self.assertEqual([port["required"] for port in projected], [False, False])
        flow = SimpleNamespace(flow_id="aggregation", name="聚合", description="", app_id="app")
        dsl = to_protocol(updated, flow, ResourceScope("author", None, None))
        self.assertEqual(
            [
                (port["name"], port["required"])
                for port in dsl["data"]["nodes"][0]["data"]["outputs"]
            ],
            [("AGENT_USER_INPUT", False), ("alternative", False)],
        )
        for target, name in (("end", "output"), ("start", "unknown")):
            with self.assertRaises(ValidationError):
                self.compile(
                    [op("setStartRequired", node=target, name=name, required=False)], graph
                )

    def test_extractor_output_contract(self):
        spec = [{"name": "fruit", "type": "string", "description": "水果名称", "required": True}]
        graph = self.compile(
            [
                add("extract", "extractor-parameter"),
                bind("extract", "input", "start", "userInput"),
                field("extract", "extractedFields", spec),
                bind("end", "output", "extract", "fruit"),
                edge("start", "extract"),
                edge("extract", "end"),
            ]
        )
        self.assertEqual(project_graph(graph)["nodes"][-1]["fields"]["extractedFields"], spec)
        with self.assertRaises(ValidationError):
            self.compile(
                [
                    field(
                        graph["nodes"][-1]["id"],
                        "extractedFields",
                        [dict(spec[0], name="newFruit")],
                    )
                ],
                graph,
            )

    def test_direct_interview_and_choice_branch_handles(self):
        ops = [
            add("ask", "question-answer"),
            field("ask", "question", "你偏好哪种水果？"),
            bind("end", "output", "ask", "content"),
            edge("start", "ask"),
        ]
        direct = self.compile([*ops, edge("ask", "end")])
        self.assertFalse(check_resources(direct, None, None))
        options = [
            {"key": "a", "text": "苹果"},
            {"key": "b", "text": "梨"},
            {"key": "otherwise", "default": True},
        ]
        graph = self.compile(
            [
                *ops,
                field("ask", "options", options),
                *[edge("ask", "end", branch=k["key"]) for k in options],
            ]
        )
        self.assertEqual(
            ["query", "id", "content"], [x["name"] for x in graph["nodes"][-1]["data"]["outputs"]]
        )
        self.assertEqual(
            {"A", "B", "default"},
            {o["name"] for o in graph["nodes"][-1]["data"]["nodeParam"]["optionAnswer"]},
        )
        with self.assertRaisesRegex(ValidationError, "分支"):
            self.compile([*ops, field("ask", "options", options), edge("ask", "end", branch="a")])

    def test_store_read_and_disallow_orphaned_getter(self):
        graph = self.compile(
            [
                add("save", "node-variable"),
                bind("save", "flavor", "start", "userInput"),
                add("load", "node-variable"),
                field("load", "storedVariables", [["save", "flavor"]]),
                bind("end", "output", "load", "flavor"),
                edge("start", "save"),
                edge("save", "load"),
                edge("load", "end"),
            ]
        )
        setter, getter = graph["nodes"][-2:]
        self.assertEqual(getter["data"]["outputs"][0]["refId"], setter["data"]["inputs"][0]["id"])
        with self.assertRaisesRegex(ValidationError, "重新选择"):
            self.compile([op("deleteNode", node=setter["id"]), edge("start", getter["id"])], graph)
