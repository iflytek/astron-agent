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
            patch.object(authoring, "generate", return_value=("", self.candidate, {})),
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
            authoring,
            "generate",
            return_value=(
                "Which source?",
                None,
                {"choices": [], "outline": ["Gather input", "Draft report"]},
            ),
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
            patch.object(authoring, "generate", return_value=("", self.candidate, {})) as generate,
            patch.object(authoring, "validate_graph"),
        ):
            child = self.turn(parentTurnId=request_id, instruction="Use the meeting notes")
        self.assertIn(
            {"question": "Which source?", "outline": ["Gather input", "Draft report"]},
            generate.call_args.args[3],
        )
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
            patch.object(authoring, "generate", return_value=("", self.candidate, {})),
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
        execution_model = Model.objects.create(
            uid=self.user.pk,
            name="执行模型",
            domain="runner",
            url="https://runtime.example/v1",
            api_key="test-execution-secret",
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
        # Pre-upgrade proposals only stored the warning, with no selectable nodes.
        WorkflowAuthoringTurn.objects.filter(pk=data["turnId"]).update(
            validation={
                "validationStatus": "needs_binding",
                "issues": data["issues"],
                "applyAllowed": True,
            }
        )
        legacy = self.client.get(f"{self.root}/turns/{data['turnId']}").json()["data"]
        self.assertEqual(legacy["missingModelNodes"], data["missingModelNodes"])
        applied_without_answer = self.post(
            f"{self.root}/proposals/{data['turnId']}/apply", {"expectedRevision": 0}
        )
        self.assertEqual(applied_without_answer.status_code, 400)
        node_id = data["candidate"]["nodes"][-1]["id"]
        self.assertEqual(data["missingModelNodes"], [node_id])
        self.assertEqual(
            {m["value"] for m in data["executionModels"]}, {model.pk, execution_model.pk}
        )
        selection = {
            "parentTurnId": data["turnId"],
            "requestId": str(uuid.uuid4()),
            "executionModelBindings": {node_id: execution_model.pk},
        }
        with (
            patch.object(authoring, "generate") as generate,
            patch.object(authoring, "validate_graph"),
        ):
            rejected = self.turn(**{**selection, "executionModelBindings": {node_id: 999999}})
            self.assertEqual(rejected.status_code, 400)
            chosen = self.turn(**selection).json()["data"]
            self.assertEqual(self.turn(**selection).json()["data"], chosen)
            generate.assert_not_called()
        self.assertEqual(chosen["validationStatus"], "validated")
        self.assertEqual(chosen["candidate"]["edges"], data["candidate"]["edges"])
        self.assertEqual(
            chosen["candidate"]["nodes"][-1]["data"]["nodeParam"]["modelId"], execution_model.pk
        )
        self.assertNotIn(execution_model.api_key, str(chosen))
        result = self.post(
            f"{self.root}/proposals/{chosen['turnId']}/apply", {"expectedRevision": 0}
        )
        self.assertEqual(result.status_code, 200, result.content)
        self.flow.refresh_from_db()
        self.assertEqual(json.loads(self.flow.data), chosen["candidate"])

    def test_only_available_execution_model_is_bound_without_another_question(self):
        from astron_console.resources.models import Model

        model = Model.objects.create(
            uid=self.user.pk,
            name="写作模型",
            domain="writer",
            url="https://writer.example/v1",
            api_key="test-only",
            provider="openai",
            enable=True,
        )
        with (
            patch.object(authoring, "validate_graph"),
            patch.object(authoring, "completion") as complete,
        ):
            data = self.turn(
                modelId=model.pk, instruction="用户输入主题和要求，生成一个小红书文案输出"
            ).json()["data"]
        complete.assert_not_called()
        self.assertEqual(data["validationStatus"], "validated")
        self.assertEqual(data["candidate"]["nodes"][-1]["data"]["nodeParam"]["modelId"], model.pk)
        self.assertNotIn("missingModelNodes", data)

    def test_missing_requested_model_and_explicit_deferral_remain_user_decisions(self):
        from astron_console.resources.models import Model

        model = Model.objects.create(
            uid=self.user.pk,
            name="可用模型",
            domain="writer",
            url="https://writer.example/v1",
            api_key="test-only",
            provider="openai",
            enable=True,
        )
        lookup = {
            "kind": "find_resource",
            "resourceKind": "spark-llm",
            "query": "指定模型",
            "step": "生成推荐",
            "outline": ["生成推荐"],
        }
        with patch.object(authoring, "completion", return_value=json.dumps(lookup)):
            asked = self.turn(modelId=model.pk, instruction="用指定模型生成推荐").json()["data"]
        self.assertEqual(asked["kind"], "clarification")
        self.assertEqual(asked["choices"], [])
        self.assertNotIn("candidate", asked)

        plan = authoring.writing_plan("用户输入主题，生成文案", [], self.graph, [])
        plan["deferredModels"] = ["draft"]
        with patch.object(authoring, "completion", return_value=json.dumps(plan)):
            preview = self.turn(
                modelId=model.pk, parentTurnId=asked["turnId"], instruction="模型先留空"
            ).json()["data"]
        node = preview["candidate"]["nodes"][-1]
        self.assertEqual(preview["deferredModelNodes"], [node["id"]])
        self.assertFalse(preview["missingModelNodes"])
        self.assertFalse(node["data"]["nodeParam"].get("modelId"))
        self.assertTrue(preview["applyAllowed"])

    def test_partial_model_name_is_not_a_choice_and_defer_only_preserves_preview(self):
        from astron_console.resources.models import Model

        model = Model.objects.create(
            uid=self.user.pk,
            name="GPT-4",
            domain="writer",
            url="https://writer.example/v1",
            api_key="test",
            enable=True,
        )
        lookup = {
            "kind": "find_resource",
            "resourceKind": "spark-llm",
            "query": "GPT-4o",
            "outline": ["生成文案"],
            "step": "生成文案",
        }
        with patch.object(authoring, "completion", return_value=json.dumps(lookup)) as complete:
            asked = self.turn(modelId=model.pk, instruction="用 GPT-4o 生成文案").json()["data"]
        self.assertEqual(asked["kind"], "clarification")
        self.assertEqual(complete.call_count, 1)
        self.assertEqual(
            json.loads(complete.call_args.args[0]["messages"][1]["content"])["catalog"], {}
        )

        with patch.object(authoring, "model_catalog", return_value={}):
            preview = self.turn(modelId=model.pk, instruction="用户输入主题，生成文案").json()[
                "data"
            ]
        key = preview["missingModelNodes"][0]
        defer = {"kind": "plan", "schemaVersion": 1, "operations": [], "deferredModels": [key]}
        with patch.object(authoring, "completion", return_value=json.dumps(defer)):
            later = self.turn(
                modelId=model.pk,
                parentTurnId=preview["turnId"],
                instruction="模型稍后配置，其余保持原样",
            ).json()["data"]
        self.assertEqual(later["kind"], "plan")
        self.assertEqual(later["deferredModelNodes"], [key])
        self.assertEqual(later["missingModelNodes"], [])
        self.assertEqual(later["candidate"], preview["candidate"])

    def test_unique_named_resource_lookup_continues_without_confirmation(self):
        from astron_console.resources.models import Model

        model = Model.objects.create(
            uid=self.user.pk,
            name="GPT-4",
            domain="writer",
            url="https://writer.example/v1",
            api_key="test-only",
            provider="openai",
            enable=True,
        )
        self.assertFalse(authoring.mentions_name(model.name, "Use GPT-4.1."))
        lookup = {"kind": "find_resource", "resourceKind": "spark-llm", "query": model.name}
        plan = authoring.writing_plan("用户输入主题，生成文案", [], self.graph, [])
        plan["operations"].append(
            {"op": "bindResource", "node": "draft", "resource": f"model-{model.pk}"}
        )
        with (
            patch.object(authoring, "validate_graph"),
            patch.object(
                authoring, "completion", side_effect=[json.dumps(lookup), json.dumps(plan)]
            ) as complete,
        ):
            preview = self.turn(
                modelId=model.pk, instruction="Summarize user input using GPT-4."
            ).json()["data"]
        self.assertEqual(complete.call_count, 2)
        self.assertEqual(preview["kind"], "plan")
        self.assertEqual(
            preview["candidate"]["nodes"][-1]["data"]["nodeParam"]["modelId"], model.pk
        )

    def generate_with_reply(self, instruction, reply, **fields):
        with (
            patch.object(authoring, "resolve_resources", return_value={"model_config": {}}),
            patch.object(authoring.compiler, "catalog_for", return_value={}),
            patch.object(authoring, "completion", return_value=json.dumps(reply)),
        ):
            result = self.turn(instruction=instruction, **fields)
        self.assertEqual(result.status_code, 200, result.content)
        return result.json()["data"]

    def test_self_contained_writing_uses_native_ports_and_runtime_input(self):
        examples = [
            ("用户输入主题和要求，生成一个小红书文案输出", "主题和要求", "小红书文案"),
            ("用户提供会议记录，总结会议纪要", "会议记录", "会议纪要"),
        ]
        for instruction, source, output in examples:
            with self.subTest(instruction=instruction):
                with (
                    patch.object(
                        authoring, "resolve_resources", return_value={"model_config": {}}
                    ) as resolve,
                    patch.object(authoring, "completion") as complete,
                ):
                    result = self.turn(instruction=instruction)
                self.assertEqual(result.status_code, 200, result.content)
                resolve.assert_called_once()
                complete.assert_not_called()
                data = result.json()["data"]
                self.assertEqual(data["kind"], "plan")
                self.assertEqual(data["validationStatus"], "needs_binding")
                self.assertTrue(data["applyAllowed"])
                candidate = data["candidate"]
                start, end, draft = candidate["nodes"]
                self.assertIn(output, draft["data"]["nodeParam"]["systemTemplate"])
                self.assertEqual(draft["data"]["nodeParam"]["template"], source + "\n{{input}}")
                received = draft["data"]["inputs"][0]["schema"]["value"]["content"]
                delivered = end["data"]["inputs"][0]["schema"]["value"]["content"]
                self.assertEqual(received["id"], start["data"]["outputs"][0]["id"])
                self.assertEqual(delivered["id"], draft["data"]["outputs"][0]["id"])
                self.assertEqual(
                    {(e["source"], e["target"]) for e in candidate["edges"]},
                    {(start["id"], draft["id"]), (draft["id"], end["id"])},
                )
                self.assertIn(draft["data"]["label"], data["issues"][0])
                replay = self.client.get(f"{self.root}/turns/{data['turnId']}")
                self.assertEqual(replay.json()["data"], data)

    def test_explicit_defer_allows_an_unbound_draft(self):
        with patch.object(authoring, "resolve_resources", return_value={"model_config": {}}):
            data = self.turn(instruction="用户输入主题，生成文案").json()["data"]
        path = f"{self.root}/proposals/{data['turnId']}/apply"
        self.assertEqual(self.post(path, {"expectedRevision": 0}).status_code, 400)
        applied = self.post(path, {"expectedRevision": 0, "deferExecutionModels": True})
        self.assertEqual(applied.json()["data"]["kind"], "applied")
        self.flow.refresh_from_db()
        node = json.loads(self.flow.data)["nodes"][-1]
        self.assertFalse(node["data"]["nodeParam"].get("modelId"))

    def test_invalid_model_output_keeps_explicit_publication_as_outline(self):
        broken = {
            "schemaVersion": 1,
            "kind": "plan",
            "operations": [
                {
                    "op": "bindInput",
                    "node": "end",
                    "input": "output",
                    "from": ["start", "undeclared_copy"],
                }
            ],
        }
        instruction = "用户输入主题和要求，生成文案并发布到企业账号"
        with (
            patch.object(authoring, "resolve_resources", return_value={"model_config": {}}),
            patch.object(authoring.compiler, "catalog_for", return_value={}),
            patch.object(authoring, "completion", return_value=json.dumps(broken)) as complete,
        ):
            result = self.turn(instruction=instruction)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(complete.call_count, 2)
        self.assertIn("找不到所引用的输出", complete.call_args.args[0]["messages"][-1]["content"])
        data = result.json()["data"]
        self.assertEqual(data["kind"], "failed")
        self.assertEqual(data["outline"], ["用户输入主题和要求", "生成文案", "发布到企业账号"])
        self.assertIn("重试", data["issues"][0])
        self.assertNotIn("question", data)
        self.assertFalse(data["applyAllowed"])
        self.assertNotIn("candidate", data)

    def test_external_action_stays_in_outline_and_is_never_applied(self):
        instruction = "用户输入主题和要求，生成文案并发布到平台"
        outline = ["接收主题和要求", "撰写文案", "将文案发布到指定账号"]
        reply = {
            "kind": "find_resource",
            "resourceKind": "plugin",
            "query": "发布",
            "outline": outline,
            "step": "将文案发布到指定账号",
        }
        data = self.generate_with_reply(instruction, reply)
        self.assertEqual(data["kind"], "clarification")
        self.assertEqual(data["outline"], outline)
        self.assertIn(outline[-1], data["question"])
        self.assertIn("工具管理", data["question"])
        self.assertFalse(data["applyAllowed"])
        self.assertNotIn("candidate", data)
        path = f"{self.root}/turns/{data['turnId']}"
        self.assertEqual(self.client.get(path).json()["data"], data)
        self.assertEqual(
            self.post(
                f"{self.root}/proposals/{data['turnId']}/apply", {"expectedRevision": 0}
            ).status_code,
            409,
        )
        self.flow.refresh_from_db()
        self.assertEqual(json.loads(self.flow.data), self.graph)
        WorkflowAuthoringTurn.objects.filter(pk=data["turnId"]).update(validation={"choices": []})
        self.assertEqual(self.client.get(path).json()["data"]["outline"], [])

    def test_publishing_outline_uses_business_terms_and_preserves_user_names(self):
        reply = {
            "kind": "clarification",
            "outline": ["用 spark-llm 节点生成小红书文案", "发布文案"],
            "question": "请确认发布到哪个账号？",
        }
        data = self.generate_with_reply("根据主题撰写小红书文案并发布", reply)
        self.assertEqual(data["outline"], ["用大模型生成小红书文案", "发布文案"])
        self.assertEqual(data["question"], "请确认发布到哪个账号？")
        self.assertEqual(
            self.client.get(f"{self.root}/turns/{data['turnId']}").json()["data"], data
        )
        documented = "介绍 spark-llm 的用途"
        data = self.generate_with_reply(
            f"{documented}，然后发布介绍", {**reply, "outline": [documented, "发布介绍"]}
        )
        self.assertEqual(data["outline"], [documented, "发布介绍"])

    def test_clarification_preserves_selected_name_and_requested_configuration(self):
        self.graph["nodes"][0]["data"]["label"] = "spark-llm 审校"
        self.flow.data = json.dumps(self.graph)
        self.flow.save(update_fields=["data"])
        reply = {
            "kind": "clarification",
            "outline": ["执行模型留空", "保留 spark-llm 审校，通过 spark-llm 节点生成文案"],
            "question": "请确认 spark-llm 审校 的结果要发布到哪个账号？",
        }
        data = self.generate_with_reply(
            "先别给大模型选型号，使用选中节点审稿后发布",
            reply,
            selectedNodeIds=[self.graph["nodes"][0]["id"]],
        )
        self.assertEqual(
            data["outline"], ["执行模型留空", "保留 spark-llm 审校，通过大模型生成文案"]
        )
        self.assertEqual(data["question"], reply["question"])

    def test_writing_recovery_never_replaces_a_previous_candidate(self):
        previous = self.preview()
        data = self.generate_with_reply(
            "生成一份摘要",
            {
                "kind": "clarification",
                "outline": ["保留已有流程", "在目标步骤生成摘要"],
                "question": "摘要应该接在哪一步之后？",
            },
            parentTurnId=previous["turnId"],
        )
        self.assertEqual(data["kind"], "clarification")
        self.assertEqual(
            WorkflowAuthoringTurn.objects.get(pk=data["turnId"]).candidate, self.candidate
        )

    def test_reference_inputs_keep_the_lookup_before_text_generation(self):
        for instruction, step in (
            ("用户输入网页链接，总结该网页正文", "读取网页正文"),
            ("用户输入订单号，生成该订单的物流摘要", "查询订单物流"),
            ("用户输入关键词，生成从微博热搜取材的文案", "查找微博热搜"),
        ):
            with self.subTest(instruction=instruction):
                reply = {
                    "kind": "find_resource",
                    "resourceKind": "plugin",
                    "query": step,
                    "outline": [instruction.split("，")[0], step, "总结内容"],
                    "step": step,
                }
                data = self.generate_with_reply(instruction, reply)
                self.assertFalse(data["applyAllowed"])
                self.assertIn(step, data["outline"])
                self.assertIn(step, data["question"])

    def test_required_tool_inputs_use_public_descriptions_and_distinct_fallbacks(self):
        from astron_console.resources.models import Tool

        examples = [
            ("recipient", "", "收件人"),
            ("accountId", "用于发布的企业账号", "用于发布的企业账号"),
            ("scheduledAt", "预约发送的时间", "预约发送的时间"),
            ("accountId", "", "accountId"),
            ("scheduledAt", "", "scheduledAt"),
        ]
        for index, (field, description, expected) in enumerate(examples):
            with self.subTest(field=field, description=description):
                tool_name = f"消息助手{index}"
                schema = {
                    "openapi": "3.0.0",
                    "paths": {
                        "/send": {
                            "post": {
                                "operationId": "send",
                                "parameters": [
                                    {
                                        "name": field,
                                        "in": "query",
                                        "schema": {"type": "string"},
                                        "required": True,
                                        "description": description,
                                    }
                                ],
                                "responses": {},
                            }
                        }
                    },
                }
                tool = Tool.objects.create(
                    user_id=self.user.pk,
                    name=tool_name,
                    tool_id=f"mail-{index}",
                    operation_id="send",
                    version="V1",
                    schema=json.dumps(schema),
                )
                reply = {
                    "kind": "plan",
                    "schemaVersion": 1,
                    "operations": [
                        {"op": "addNode", "key": "mail", "kind": "plugin", "label": "发送邮件"},
                        {"op": "bindResource", "node": "mail", "resource": f"tool-{tool.pk}"},
                        {"op": "connect", "source": "start", "target": "mail"},
                        {"op": "connect", "source": "mail", "target": "end"},
                    ],
                }
                with (
                    patch.object(authoring, "resolve_resources", return_value={"model_config": {}}),
                    patch.object(
                        authoring, "completion", return_value=json.dumps(reply)
                    ) as complete,
                ):
                    result = self.turn(instruction=f"收集反馈，使用{tool_name}发送邮件")
                self.assertEqual(result.status_code, 200, result.content)
                self.assertEqual(complete.call_count, 2)
                data = result.json()["data"]
                self.assertEqual(data["kind"], "clarification")
                self.assertFalse(data["applyAllowed"])
                self.assertEqual(data["outline"], ["收集反馈", f"使用{tool_name}发送邮件"])
                self.assertIn("发送邮件", data["question"])
                self.assertIn(expected, data["question"])
                if expected != field:
                    self.assertNotIn(field, data["question"])

    def test_legacy_reply_outline_includes_followup_edits_and_excludes_choice_keys(self):
        node_id = self.graph["nodes"][0]["id"]
        reply = {"kind": "clarification", "question": "请选择接收步骤", "choices": [node_id]}
        for initial_steps in ([], ["接收客户邮件", "起草回信"]):
            with self.subTest(initial_steps=initial_steps):
                first = self.generate_with_reply(
                    "接收客户邮件，起草回信",
                    {**reply, **({"outline": initial_steps} if initial_steps else {})},
                )
                amended = self.generate_with_reply(
                    f"审批后发送到团队群\n开始 [{node_id}]", reply, parentTurnId=first["turnId"]
                )
                self.assertEqual(
                    amended["outline"], ["接收客户邮件", "起草回信", "审批后发送到团队群"]
                )
                picked = self.generate_with_reply(
                    f"开始 [{node_id}]", reply, parentTurnId=amended["turnId"]
                )
                self.assertEqual(picked["outline"], amended["outline"])

    def test_missing_or_malformed_legacy_ports_do_not_leave_a_turn_generating(self):
        instruction = "用户输入主题和要求，生成一个小红书文案输出"
        reply = {
            "kind": "clarification",
            "question": "要从哪里接收主题？",
            "outline": ["接收主题", "生成文案"],
        }
        for index, side, value in (
            (0, "outputs", None),
            (1, "inputs", [{}]),
            (0, "outputs", "broken"),
        ):
            with self.subTest(side=side, value=value):
                graph = deepcopy(self.graph)
                if value is None:
                    graph["nodes"][index]["data"].pop(side)
                else:
                    graph["nodes"][index]["data"][side] = value
                self.flow.data = json.dumps(graph)
                self.flow.save(update_fields=["data"])
                if value == "broken":
                    with (
                        patch.object(
                            authoring, "resolve_resources", return_value={"model_config": {}}
                        ),
                        patch.object(authoring.compiler, "catalog_for", return_value={}),
                    ):
                        result = self.turn(instruction=instruction)
                    self.assertEqual(result.status_code, 400)
                    self.assertTrue(WorkflowAuthoringTurn.objects.filter(status="failed").exists())
                else:
                    data = self.generate_with_reply(instruction, reply)
                    self.assertEqual(data["kind"], "clarification")
                self.assertFalse(WorkflowAuthoringTurn.objects.filter(status="generating").exists())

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
