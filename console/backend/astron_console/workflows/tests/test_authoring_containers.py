from types import SimpleNamespace

from django.core.exceptions import ValidationError
from django.test import TestCase

from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.authoring_compiler import compile_plan, project_graph
from astron_console.workflows.protocol import starter_graph, to_protocol

from .test_authoring_compiler import bind, edge, op, plan


class ContainerAuthoringTests(TestCase):
    def setUp(self):
        self.graph = starter_graph()
        self.scope = ResourceScope("author", None, None)
        self.flow = SimpleNamespace(
            flow_id="container-test", app_id="app", name="示例", description="测试"
        )

    def iteration(self):
        return [
            op("addOutput", node="start", name="rows", type="array-string", required=True),
            op("addNode", key="batch", kind="iteration", label="逐项处理"),
            bind("batch", "input", "start", "rows"),
            op("addNode", key="decorate", kind="text-joiner", parent="batch", label="添加前缀"),
            op("setField", node="decorate", field="template", value="行：{{row}}"),
            bind("decorate", "row", "batch_start", "input"),
            bind("batch_end", "output", "decorate", "output"),
            edge("batch_start", "decorate"),
            edge("decorate", "batch_end"),
            edge("start", "batch"),
            edge("batch", "end"),
            bind("end", "output", "batch", "output"),
        ]

    def test_iteration_layout_ports_and_protocol_roundtrip(self):
        actions = self.iteration() + [op("setIteration", node="batch", concurrency=3)]
        graph = compile_plan(self.graph, plan(actions), {})
        nodes = {n["nodeType"]: n for n in graph["nodes"] if "nodeType" in n}
        batch = nodes["iteration"]
        body = nodes["iteration-node-start"]
        self.assertEqual(batch["data"]["nodeParam"]["IterationStartNodeId"], body["id"])
        self.assertEqual(body["data"]["parentId"], batch["id"])
        self.assertEqual(nodes["text-joiner"]["parentId"], batch["id"])
        self.assertIn("originPosition", body["data"])
        self.assertEqual(body["data"]["outputs"][0]["schema"]["type"], "string")
        self.assertTrue(batch["data"]["nodeParam"]["isParallel"])
        self.assertEqual(batch["data"]["outputs"][0]["schema"]["type"], "array-string")
        proto = to_protocol(graph, self.flow, self.scope)
        compiled = {n["id"]: n["data"] for n in proto["data"]["nodes"]}
        self.assertEqual(compiled[batch["id"]]["outputs"][0]["schema"]["items"], {"type": "string"})
        self.assertEqual(
            compiled[nodes["text-joiner"]["id"]]["inputs"][0]["schema"]["value"]["content"][
                "nodeId"
            ],
            body["id"],
        )
        self.assertIn(body["id"], {e["sourceNodeId"] for e in proto["data"]["edges"]})
        projected = project_graph(graph, [nodes["text-joiner"]["id"]])
        self.assertTrue(
            any(n.get("parent") == batch["id"] and n["editable"] for n in projected["nodes"])
        )
        revised = compile_plan(
            graph,
            plan(
                [
                    op(
                        "setField",
                        node=nodes["text-joiner"]["id"],
                        field="template",
                        value="编号 {{row}}",
                    )
                ]
            ),
            {},
        )
        self.assertEqual(graph["edges"], revised["edges"])

    def test_loop_state_break_and_counter(self):
        ops = [
            op("addNode", key="rounds", kind="loop", label="重复检查"),
            op(
                "setLoop",
                node="rounds",
                maxCount=3,
                variables=[{"name": "status", "from": ["start", "userInput"]}],
                until={"left": "status", "operator": "is", "value": "完成"},
            ),
            op("addNode", key="check", kind="if-else", parent="rounds", label="判断"),
            bind("check", "state", "rounds_start", "status"),
            op(
                "setBranches",
                node="check",
                branches=[
                    {
                        "key": "stop",
                        "logic": "and",
                        "conditions": [{"left": "state", "operator": "empty"}],
                    },
                    {"key": "more", "default": True},
                ],
            ),
            op("addNode", key="halt", kind="loop-exit", parent="rounds", label="提前退出"),
            bind("halt", "status", "rounds_start", "status"),
            edge("rounds_start", "check"),
            edge("check", "rounds_end", branch="more"),
            edge("check", "halt", branch="stop"),
            edge("start", "rounds"),
            edge("rounds", "end"),
            bind("end", "output", "rounds", "status"),
        ]
        graph = compile_plan(self.graph, plan(ops), {})
        proto = to_protocol(graph, self.flow, self.scope)
        nodes = {n["id"].split("::")[0]: n for n in proto["data"]["nodes"]}
        params = nodes["loop"]["data"]["nodeParam"]
        self.assertEqual(params["LoopStartNodeId"], nodes["loop-node-start"]["id"])
        self.assertEqual(params["loopVariables"][0]["value"]["content"]["name"], "AGENT_USER_INPUT")
        self.assertEqual(params["termination"]["conditions"][0]["rightValue"]["content"], "完成")
        self.assertEqual(nodes["loop-exit"]["data"]["inputs"][0]["name"], "status")
        self.assertEqual(params["maxLoopCount"], 3)
        no_loop = compile_plan(
            graph,
            plan(
                [
                    op("deleteNode", node=nodes["loop"]["id"]),
                    edge("start", "end"),
                    bind("end", "output", "start", "userInput"),
                ]
            ),
            {},
        )
        self.assertEqual(len(no_loop["nodes"]), 2)

    def test_unconditional_break_allows_only_the_unused_normal_boundary(self):
        actions = [
            op("addNode", key="rounds", kind="loop", label="限次处理"),
            op("setLoop", node="rounds", maxCount=5, variables=[{"name": "count", "literal": 0}]),
            op("addNode", key="stop", kind="loop-exit", label="立即退出", parent="rounds"),
            op("bindInput", node="stop", input="count", literal=1),
            edge("rounds_start", "stop"),
            edge("start", "rounds"),
            edge("rounds", "end"),
            bind("end", "output", "rounds", "count"),
        ]
        graph = compile_plan(self.graph, plan(actions), {})
        nodes = {n["id"].split("::")[0]: n for n in graph["nodes"]}
        target_ids = {e["target"] for e in graph["edges"]}
        self.assertNotIn(nodes["loop-node-end"]["id"], target_ids)
        self.assertIn(nodes["loop-exit"]["id"], target_ids)
        with self.assertRaises(ValidationError):
            compile_plan(
                self.graph,
                plan(
                    actions
                    + [op("addNode", key="stray", kind="message", label="游离", parent="rounds")]
                ),
                {},
            )

    def test_invalid_crossings_and_layout_fail_before_apply(self):
        actions = self.iteration()
        for operation in [
            edge("decorate", "end"),
            bind("end", "output", "decorate", "output"),
            op("addNode", key="nested", kind="iteration", parent="batch", label="嵌套"),
            op("addNode", key="halt", kind="loop-exit", parent="batch", label="退出"),
            op("deleteNode", node="batch_end"),
            op("disconnect", source="decorate", target="batch_end"),
            bind("batch", "input", "start", "userInput"),
        ]:
            with self.subTest(operation=operation), self.assertRaises(ValidationError):
                compile_plan(self.graph, plan(actions + [operation]), {})
