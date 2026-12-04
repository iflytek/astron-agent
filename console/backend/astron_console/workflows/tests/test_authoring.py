import json
import uuid
from copy import deepcopy
from unittest.mock import patch

from django.test import TestCase

from astron_console.accounts.models import User, UserProfile
from astron_console.resources.common import UpstreamError
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows import authoring
from astron_console.workflows.management_views import create_workflow
from astron_console.workflows.models import WorkflowAuthoringTurn, WorkflowRun, WorkflowVersion


class AuthoringTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(id="writer", username="writer")
        UserProfile.objects.create(uid=self.user.pk, username="writer")
        self.client.force_login(self.user)
        self.flow = create_workflow(ResourceScope(self.user.pk, None, None), {"name": "Meeting"})
        self.root = f"/workflow/{self.flow.pk}/authoring"
        self.graph = json.loads(self.flow.data)
        self.candidate = deepcopy(self.graph)
        first, last = self.candidate["nodes"]
        self.candidate["edges"] = [{"id": "link", "source": first["id"], "target": last["id"]}]

    def post(self, path, payload):
        return self.client.post(path, payload, content_type="application/json")

    def turn(self, **fields):
        return self.post(
            self.root + "/turns",
            {
                "instruction": "Connect start and end",
                "baseRevision": 0,
                "modelId": 1,
                "requestId": str(uuid.uuid4()),
                **fields,
            },
        )

    def preview(self):
        with (
            patch.object(authoring, "generate", return_value=("", self.candidate, [])),
            patch.object(authoring, "validate_graph"),
        ):
            result = self.turn()
        self.assertEqual(result.status_code, 200, result.content)
        return result.json()["data"]

    def test_preview_apply_replay_and_revision_guard(self):
        value = self.preview()
        self.assertEqual(value["diff"][0]["id"], "link")
        self.assertIn("1 条连线", value["summary"])
        self.assertTrue(value["applyAllowed"])
        self.flow.refresh_from_db()
        self.assertEqual(json.loads(self.flow.data), self.graph)
        path = f"{self.root}/proposals/{value['turnId']}/apply"
        for _ in range(2):
            saved = self.post(path, {"expectedRevision": 0})
            self.assertEqual(saved.json()["data"]["appliedRevision"], 1)
        self.flow.refresh_from_db()
        self.assertEqual(json.loads(self.flow.data), self.candidate)
        self.assertFalse(WorkflowVersion.objects.exists())
        self.assertFalse(WorkflowRun.objects.exists())
        for fields in ({}, {"expectedRevision": 0}):
            stale = self.client.put(
                "/workflow",
                {"id": self.flow.pk, "data": self.graph, **fields},
                content_type="application/json",
            )
            self.assertEqual(stale.status_code, 409)
        undone = self.client.put(
            "/workflow",
            {"id": self.flow.pk, "data": self.graph, "expectedRevision": 1},
            content_type="application/json",
        )
        self.assertEqual(undone.json()["data"]["draftRevision"], 2)

    def test_clarify_refine_cancel_and_retry(self):
        request_id = str(uuid.uuid4())
        with patch.object(
            authoring, "generate", return_value=("Which source?", None, [])
        ) as generate:
            for _ in range(2):
                self.assertEqual(
                    self.turn(requestId=request_id).json()["data"]["question"], "Which source?"
                )
            self.assertEqual(generate.call_count, 1)
            self.assertEqual(
                self.turn(requestId=request_id, instruction="different").status_code, 409
            )
        with (
            patch.object(authoring, "generate", return_value=("", self.candidate, [])) as generate,
            patch.object(authoring, "validate_graph"),
        ):
            child = self.turn(parentTurnId=request_id, instruction="Use the meeting notes")
        self.assertIn({"question": "Which source?"}, generate.call_args.args[3])
        key = child.json()["data"]["turnId"]
        self.assertEqual(
            self.client.delete(f"{self.root}/turns/{key}").json()["data"]["kind"], "cancelled"
        )
        self.assertEqual(
            self.post(f"{self.root}/proposals/{key}/apply", {"expectedRevision": 0}).status_code,
            409,
        )
        self.assertEqual(
            self.client.get(f"{self.root}/turns/{request_id}").json()["data"]["kind"], "superseded"
        )

    def test_concurrent_manual_save_conflicts(self):
        value = self.preview()
        changed = deepcopy(self.graph)
        changed["nodes"][0]["data"]["label"] = "手工编辑"
        r = self.client.put(
            "/workflow",
            {"id": self.flow.pk, "expectedRevision": 0, "data": changed},
            content_type="application/json",
        )
        self.assertEqual(r.json()["data"]["draftRevision"], 1)
        self.assertEqual(
            self.post(
                f"{self.root}/proposals/{value['turnId']}/apply", {"expectedRevision": 0}
            ).status_code,
            409,
        )
        self.flow.refresh_from_db()
        self.assertEqual(json.loads(self.flow.data), changed)

    def test_revalidation_and_resource_revocation(self):
        from django.core.exceptions import PermissionDenied

        with (
            patch.object(authoring, "generate", return_value=("", self.candidate, [])),
            patch.object(
                authoring,
                "validate_graph",
                side_effect=authoring.WorkflowValidationUnavailable("offline"),
            ),
        ):
            value = self.turn().json()["data"]
        self.assertFalse(value["applyAllowed"])
        path = f"{self.root}/proposals/{value['turnId']}"
        self.assertEqual(self.post(path + "/apply", {"expectedRevision": 0}).status_code, 400)
        with patch.object(authoring, "validate_graph"):
            self.assertTrue(
                self.post(path + "/validate", {"baseRevision": 0}).json()["data"]["applyAllowed"]
            )
        with patch.object(authoring.compiler, "check_resources", side_effect=PermissionDenied):
            self.assertEqual(self.post(path + "/apply", {"expectedRevision": 0}).status_code, 403)

    def test_upstream_failure_and_read_scope(self):
        with patch.object(authoring, "generate", side_effect=UpstreamError("模型不可用")):
            self.assertEqual(self.turn().status_code, 502)
        turn = WorkflowAuthoringTurn.objects.get()
        self.assertEqual(turn.status, "failed")
        other = User.objects.create_user(id="reader", username="reader")
        UserProfile.objects.create(uid=other.pk, username="reader")
        self.client.force_login(other)
        self.assertEqual(self.client.get(f"{self.root}/turns/{turn.pk}").status_code, 403)

    def test_model_plan_compiles_from_live_templates_through_http(self):
        from astron_console.resources.models import Model

        model = Model.objects.create(
            uid=self.user.pk,
            name="编排",
            domain="writer",
            url="https://models.example/v1",
            api_key="test-authoring-model-secret",
            provider="openai",
            enable=True,
        )
        plan = {
            "schemaVersion": 1,
            "kind": "plan",
            "operations": [
                {"op": "addNode", "key": "minutes", "kind": "spark-llm", "label": "整理纪要"},
                {
                    "op": "setField",
                    "node": "minutes",
                    "field": "instruction",
                    "value": "整理决议与行动项。",
                },
                {
                    "op": "bindInput",
                    "node": "minutes",
                    "input": "sourceText",
                    "from": ["start", "userInput"],
                },
                {
                    "op": "bindInput",
                    "node": "end",
                    "input": "output",
                    "from": ["minutes", "answer"],
                },
                {"op": "connect", "source": "start", "target": "minutes"},
                {"op": "connect", "source": "minutes", "target": "end"},
            ],
        }
        with patch.object(authoring, "completion", return_value=json.dumps(plan)) as upstream:
            res = self.turn(modelId=model.pk, instruction="创建会议纪要流程")
        self.assertEqual(res.status_code, 200, res.content)
        data = res.json()["data"]
        self.assertEqual(data["validationStatus"], "needs_binding")
        self.assertEqual(len(data["candidate"]["nodes"]), 3)
        self.assertEqual(len(data["candidate"]["edges"]), 2)
        payload = upstream.call_args.args[0]
        self.assertNotIn(model.api_key, str(payload["messages"]))
        self.assertNotIn(model.url, str(payload["messages"]))
        self.assertTrue(data["applyAllowed"])
        result = self.post(f"{self.root}/proposals/{data['turnId']}/apply", {"expectedRevision": 0})
        self.assertEqual(result.status_code, 200, result.content)
        self.flow.refresh_from_db()
        self.assertEqual(json.loads(self.flow.data), data["candidate"])

    def test_resource_lookup_returns_distinguishable_options_without_disclosing_directory(self):
        directory = {
            "repo-12": {"kind": "knowledge-base", "name": "售后", "description": "内部契约 A"},
            "repo-79": {"kind": "knowledge-base", "name": "售后", "description": "内部契约 B"},
            "repo-80": {
                "kind": "knowledge-base",
                "name": "无关",
                "description": "不应发送" * 50000,
            },
        }
        reply = json.dumps(
            {"kind": "find_resource", "resourceKind": "knowledge-base", "query": "售后"}
        )
        with (
            patch.object(authoring, "resolve_resources", return_value={"model_config": {}}),
            patch.object(authoring.compiler, "catalog_for", return_value=directory),
            patch.object(authoring, "completion", return_value=reply) as completion,
        ):
            res = self.turn(instruction="我需要一个知识库")
        self.assertEqual(res.status_code, 200, res.content)
        ctx = json.loads(completion.call_args.args[0]["messages"][1]["content"])
        self.assertEqual(ctx["catalog"], {})
        choices = res.json()["data"]["choices"]
        self.assertEqual({c["value"] for c in choices}, {"repo-12", "repo-79"})
        self.assertEqual(len({c["label"] for c in choices}), 2)
        self.assertEqual(
            authoring.relevant_entries(directory, "只改开始节点名称", [], self.graph, []), {}
        )

    def test_tool_choice_shows_version_and_selects_confirmed_contract(self):
        entries = {
            f"tool-{i}": {
                "kind": "plugin",
                "name": "RepoReader",
                "version": f"V{i}.0",
                "operationId": "read",
            }
            for i in (1, 2)
        }
        choices = authoring.clarification_choices({"choices": list(entries)}, entries, self.graph)
        self.assertIn("V2.0", choices[1]["label"])
        catalog = authoring.relevant_entries(
            entries,
            "RepoReader V2.0 [tool-2]",
            [{"instruction": "RepoReader [tool-1]"}],
            self.graph,
            [],
        )
        self.assertEqual(list(catalog), ["tool-2"])

        switched = authoring.relevant_entries(
            entries,
            "把 RepoReader 换成 V2.0",
            [{"instruction": "RepoReader [tool-1]"}],
            self.graph,
            [],
        )
        self.assertEqual(list(switched), ["tool-2"])
        from django.core.exceptions import ValidationError

        with self.assertRaisesMessage(ValidationError, "已不可用"):
            authoring.relevant_entries(
                {"tool-1": entries["tool-1"]},
                "继续",
                [{"instruction": "[tool-1]"}, {"instruction": "[tool-2]"}],
                self.graph,
                [],
            )

        entries["tool-3"] = {**entries["tool-2"], "operationId": "find"}
        picked = authoring.relevant_entries(
            entries, "RepoReader V2.0 read [tool-2]", [], self.graph, []
        )
        self.assertEqual(list(picked), ["tool-2"])
        ambiguous = authoring.relevant_entries(entries, "RepoReader V2.0", [], self.graph, [])
        self.assertEqual(set(ambiguous), {"tool-2", "tool-3"})
