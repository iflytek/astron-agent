from django.core.exceptions import ValidationError
from django.test import TestCase

from astron_console.workflows.authoring_code import signature
from astron_console.workflows.authoring_compiler import compile_plan, project_graph
from astron_console.workflows.protocol import starter_graph

from .test_authoring_compiler import bind, edge, op, plan

MONTH = """from datetime import datetime, timedelta, timezone

def main():
    return {"month": datetime.now(timezone(timedelta(hours=8))).month}
"""


class CodeProposalTests(TestCase):
    def setUp(self):
        self.ops = [
            op("addNode", key="clock", kind="ifly-code", label="获取当前月份"),
            op("setCode", node="clock", code=MONTH, outputs=[{"name": "month", "type": "integer"}]),
            op("addNode", key="fruit", kind="spark-llm", label="推荐应季水果"),
            op("setField", node="fruit", field="instruction", value="按月份推荐三种应季水果"),
            bind("fruit", "month", "clock", "month"),
            bind("end", "output", "fruit", "answer"),
            edge("start", "clock"),
            edge("clock", "fruit"),
            edge("fruit", "end"),
        ]

    def test_code_returns_named_month_for_downstream(self):
        graph = compile_plan(starter_graph(), plan(self.ops), {})
        clock, fruit = graph["nodes"][-2:]
        month = clock["data"]["outputs"][0]
        binding = fruit["data"]["inputs"][0]["schema"]
        self.assertEqual(clock["data"]["nodeParam"]["code"], MONTH)
        self.assertEqual(binding["type"], "integer")
        self.assertEqual(binding["value"]["content"]["id"], month["id"])
        source = MONTH.replace(
            "def main", "# private note ABC123\nendpoint = 'https://internal.test'\n\ndef main"
        )
        clock["data"]["nodeParam"]["code"] = source
        view = project_graph(graph, [clock["id"]])["nodes"][-2]["fields"]["code"]
        self.assertNotIn("internal.test", view)
        self.assertNotIn("ABC123", view)
        self.assertIn("datetime.now(timezone(timedelta(hours=•)))", view)
        self.assertNotIn("code", project_graph(graph)["nodes"][-2]["fields"])
        self.assertNotIn("code", project_graph(graph, [fruit["id"]])["nodes"][-2]["fields"])
        amended = op(
            "editCode",
            node=clock["id"],
            before="hours=•",
            after="hours=9",
            outputs=self.ops[1]["outputs"],
        )
        updated = compile_plan(graph, plan([amended]), {}, code_targets={clock["id"]})
        self.assertEqual(
            updated["nodes"][-2]["data"]["nodeParam"]["code"], source.replace("hours=8", "hours=9")
        )
        self.assertEqual(updated["nodes"][-2]["data"]["outputs"], [month])
        self.assertEqual(updated["nodes"][-1], fruit)
        with self.assertRaises(ValidationError):
            compile_plan(graph, plan([amended]), {})
        with self.assertRaises(ValidationError):
            compile_plan(graph, plan([{**self.ops[1], "node": clock["id"]}]), {})
        with self.assertRaises(ValidationError):
            compile_plan(
                graph,
                plan([{**amended, "before": "internal.test"}]),
                {},
                code_targets={clock["id"]},
            )

    def test_generic_annotation_is_one_named_input(self):
        self.assertEqual(signature("def main(rows: dict[str, int]): return rows"), {"rows"})

    def test_invalid_signature_and_inputs_never_produce_a_draft(self):
        for source in ("def main(:", "def calculate(): return {}", "def main(unbound): return {}"):
            with self.subTest(source=source), self.assertRaises(ValidationError):
                compile_plan(
                    starter_graph(),
                    plan([self.ops[0], {**self.ops[1], "code": source}, *self.ops[2:]]),
                    {},
                )
