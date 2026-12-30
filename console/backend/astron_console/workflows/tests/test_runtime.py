import json
from unittest.mock import AsyncMock, Mock, patch

from asgiref.sync import async_to_sync
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TransactionTestCase, override_settings
from django.urls import include, path

from astron_console.accounts.models import User, UserProfile
from astron_console.agents.models import Agent, AgentState, AgentVersion
from astron_console.resources.models import McpConfig, Model, SandboxConfig, Tool
from astron_console.spaces.models import Space, SpaceMember, SpacePermission
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.execution_context import (
    cancel_root,
    control_state,
    runtime_identity,
)
from astron_console.workflows.lifecycle import claim_run, core_payload, prepare_run, stream_run
from astron_console.workflows.models import (
    ExecutionContext,
    Workflow,
    WorkflowRun,
    WorkflowVersion,
)
from astron_console.workflows.protocol import starter_graph

urlpatterns = [path("", include("astron_console.workflows.urls"))]


@override_settings(ROOT_URLCONF=__name__, WORKFLOW_INTERNAL_API_KEY="test-internal-key")
class RuntimeTests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(id="retained-uid", username="owner")
        UserProfile.objects.create(uid=self.user.pk, username="owner")
        self.scope = ResourceScope(self.user.pk, None, None)
        self.client.force_login(self.user)
        self.model = Model.objects.create(
            uid=self.user.pk,
            name="model",
            provider="openai",
            url="https://example.com/v1",
            api_key="secret",
            enable=True,
        )
        self.agent = Agent.objects.create(
            uid=self.user.pk, bot_name="agent", model_id=self.model.pk
        )
        self.version = AgentVersion.objects.create(
            agent_id=self.agent.pk,
            created_by=self.user.pk,
            definition={"modelId": self.model.pk, "prompt": "v1"},
        )
        self.state = AgentState.objects.create(
            agent_id=self.agent.pk, current_version_id=self.version.pk
        )
        self.graph = starter_graph()
        self.graph["nodes"].insert(
            1,
            {
                "id": "agent::one",
                "data": {"nodeParam": {"agentId": self.agent.pk}, "inputs": [], "outputs": []},
            },
        )
        self.workflow = Workflow.objects.create(
            uid=self.user.pk,
            app_id="app",
            flow_id="flow-1",
            name="flow",
            data=json.dumps(self.graph),
        )

    def test_canvas_upload_binds_user_workflow_and_typed_input(self):
        from django.core.exceptions import PermissionDenied, ValidationError
        from django.core.files.uploadedfile import SimpleUploadedFile

        from astron_console.workflows.lifecycle import resolve_canvas_uploads

        start = self.graph["nodes"][0]
        start["data"]["outputs"].append(
            {"name": "x", "fileType": "file", "allowedFileType": ["txt"]}
        )
        self.workflow.data = json.dumps(self.graph)
        self.workflow.save(update_fields=["data"])
        with (
            patch("astron_console.publishing.public_files.ensure_workflow_input_bucket"),
            patch("astron_console.publishing.public_files.storage.put"),
        ):
            result = self.client.post(
                "/workflow/upload-file",
                {
                    "flowId": self.workflow.flow_id,
                    "field": "x",
                    "files": SimpleUploadedFile("a.txt", b"Hello"),
                },
            )
        self.assertEqual(result.status_code, 200, result.content)
        token = result.json()["data"][0]
        from types import SimpleNamespace

        run = SimpleNamespace(
            inputs={"x": token},
            graph={
                "nodes": [
                    {
                        "id": "node-start::1",
                        "data": {
                            "outputs": [
                                {"name": "x", "fileType": "file", "allowedFileType": ["txt"]}
                            ]
                        },
                    }
                ],
                "edges": [],
            },
            kind="workflow",
            uid=self.scope.uid,
            workflow_id=self.workflow.pk,
            space_id=None,
        )
        with patch(
            "astron_console.publishing.public_files.signed_workflow_file_url",
            return_value="private",
        ) as sign:
            self.assertEqual(resolve_canvas_uploads(run, self.scope), {"x": "private"})
            self.assertEqual(sign.call_count, 1)
            run.uid = "other"
            with self.assertRaises(PermissionDenied):
                resolve_canvas_uploads(run, self.scope)
            run.uid = self.scope.uid
            run.graph["nodes"][0]["data"]["outputs"][0]["allowedFileType"] = ["image"]
            with self.assertRaises(ValidationError):
                resolve_canvas_uploads(run, self.scope)
            self.assertEqual(sign.call_count, 1)

    def test_run_media_is_ordered_in_history_and_trace_and_requires_the_originating_run(self):
        from django.core.signing import TimestampSigner

        from astron_console.publishing.public_files import WORKFLOW_FILE_PREFIX
        from astron_console.workflows.input_files import run_input_files

        binding = ["canvas", self.workflow.pk, self.scope.uid, None]
        signer = TimestampSigner(salt="publishing.workflow-input")

        def token(suffix, name=None):
            key = "published-workflow-inputs/" + "a" * 32 + "/input." + suffix
            return WORKFLOW_FILE_PREFIX + signer.sign_object(
                {"binding": binding, "key": key, **({"name": name} if name else {})}
            )

        inputs = {
            "audio": [token("wav", "first.wav"), token("mp3", "next.mp3")],
            "picture": token("png"),
            "text": "actual",
        }
        run = prepare_run(self.scope, self.workflow, inputs)
        run.status = "completed"
        run.events = [
            {
                "workflow_step": {
                    "node": {
                        "id": self.graph["nodes"][0]["id"],
                        "inputs": {"audio": ["redacted", "redacted"], "text": "actual"},
                    }
                }
            }
        ]
        run.save(update_fields=["events", "status"])
        files = run_input_files(run)
        self.assertEqual([f["name"] for f in files["audio"]], ["first.wav", "next.mp3"])
        self.assertEqual(files["picture"][0]["name"], "input.png")
        history = self.client.get("/workflow/dialog/list", {"workflowId": self.workflow.pk}).json()[
            "data"
        ][0]
        question = {item["name"]: item for item in json.loads(history["question"])}
        self.assertNotIn(WORKFLOW_FILE_PREFIX, history["question"])
        self.assertEqual(question["audio"]["default"], files["audio"])
        self.assertEqual(question["audio"]["type"], "array-string")
        self.assertEqual(question["text"]["default"], "actual")
        trace = self.client.get(
            f"/publish/workflows/{self.workflow.flow_id}/trace/executions/{run.pk}"
        ).json()["data"]
        self.assertEqual(trace["nodes"][0]["input"], {"audio": files["audio"], "text": "actual"})
        from astron_console.workflows.input_files import display_node_debug

        with patch("time.time", return_value=1):
            expired = token("mp3", "old.mp3")
        run.inputs["before"] = expired
        self.assertEqual(run_input_files(run)["before"], [{"name": "old.mp3", "unavailable": True}])
        run.inputs.pop("before")
        run.kind = "node-debug"
        debug = display_node_debug(
            run, {"input": json.dumps({"audio": ["redacted"], "text": "actual"})}, files
        )
        self.assertEqual(json.loads(debug["input"]), {"audio": files["audio"], "text": "actual"})
        run.kind = "workflow"
        url = files["audio"][0]["downloadUrl"].removeprefix("/console-api")
        other = prepare_run(self.scope, self.workflow, {})
        with patch("astron_console.knowledge.storage.read", return_value=b"wav body") as read:
            response = self.client.get(url)
            self.assertEqual(b"".join(response.streaming_content), b"wav body")
            self.assertEqual(response["Content-Type"], "audio/wav")
            self.assertIn("first.wav", response["Content-Disposition"])
            self.assertEqual(response["Cache-Control"], "private, no-store")
            self.assertEqual(response["X-Content-Type-Options"], "nosniff")
            self.assertEqual(self.client.get(url.replace(run.pk, other.pk)).status_code, 404)
            other_user = User.objects.create_user(id="other-user", username="other")
            UserProfile.objects.create(uid=other_user.pk, username="other")
            self.client.force_login(other_user)
            self.assertEqual(self.client.get(url).status_code, 404)
            read.assert_called_once()

    def test_model_input_policy_intersects_formats_and_checks_upload_before_storage(self):
        from types import SimpleNamespace

        from django.core.files.uploadedfile import SimpleUploadedFile

        from astron_console.publishing.public_files import publication_input_policy

        start, agent = self.graph["nodes"][:2]
        start["data"]["outputs"].append(
            {"name": "clip", "fileType": "file", "allowedFileType": ["audio"]}
        )
        params = {"flowId": self.workflow.flow_id, "field": "clip"}

        def save_graph():
            self.workflow.data = json.dumps(self.graph)
            self.workflow.save(update_fields=["data"])

        save_graph()
        self.assertIn(
            "flac", self.client.get("/workflow/upload-formats", params).json()["data"]["extensions"]
        )
        agent["data"]["inputs"] = [
            {
                "name": "SYSTEM_AUDIO",
                "fileType": "audio",
                "schema": {
                    "value": {"type": "ref", "content": {"nodeId": start["id"], "name": "clip"}}
                },
            }
        ]
        save_graph()
        policy = self.client.get("/workflow/upload-formats", params).json()["data"]
        self.assertEqual(policy["extensions"], ["mp3", "wav"])
        self.assertEqual(
            self.client.get(
                "/workflow/upload-formats",
                {**params, "field": "SYSTEM_AUDIO", "nodeId": agent["id"]},
            ).json()["data"],
            policy,
        )
        candidate = SimpleNamespace(
            definition={
                "graph": self.graph,
                "executionSnapshots": {
                    "agents": {str(self.agent.pk): {"versionId": self.version.pk}}
                },
            },
            owner_uid=self.scope.uid,
            space_id=None,
        )
        self.assertEqual(publication_input_policy(candidate, "clip"), policy)
        with patch("astron_console.publishing.public_files.storage.put") as put:
            for name in ("file.flac", "fake.wav"):
                response = self.client.post(
                    "/workflow/upload-file",
                    {**params, "files": SimpleUploadedFile(name, b"wrong format")},
                )
                self.assertEqual(response.status_code, 400)
            put.assert_not_called()
        self.model.provider = "anthropic"
        self.model.save(update_fields=["provider"])
        policy = self.client.get("/workflow/upload-formats", params).json()["data"]
        self.assertEqual(policy["extensions"], [])
        self.assertIn("不兼容", policy["error"])

    def test_legacy_model_ports_validate_real_uploads_for_both_debug_entrypoints(self):
        import io
        import wave

        from django.core.files.uploadedfile import SimpleUploadedFile

        from astron_console.workflows.upload_policy import input_file_type

        start, agent = self.graph["nodes"][:2]
        start["data"]["outputs"].append(
            {"name": "clip", "fileType": "file", "allowedFileType": ["audio"]}
        )

        def port(name, producer, output):
            return {
                "name": name,
                "schema": {
                    "type": "object",
                    "value": {"type": "ref", "content": {"nodeId": producer, "name": output}},
                },
            }

        inputs = [
            port("SYSTEM_AUDIO", start["id"], "clip"),
            port("SYSTEM_IMAGE", "variable-aggregation::passthrough", "value"),
            port("result", "image-generation::one", "file"),
            port("speech", "speech-generation::one", "file"),
            {**port("portrait", "speech-generation::one", "file"), "fileType": "image"},
            port("metadata", "code::one", "file"),
            port("filename", "image-generation::one", "file.name"),
        ]
        expected = ["audio", "image", "image", "audio", "image", None, None]
        for node_id in (agent["id"], "spark-llm::one"):
            self.assertEqual([input_file_type(node_id, p) for p in inputs], expected)
        self.assertIsNone(input_file_type("code::transform", inputs[0]))
        agent["data"]["inputs"] = inputs
        self.workflow.data = json.dumps(self.graph)
        self.workflow.save(update_fields=["data"])
        audio = io.BytesIO()
        with wave.open(audio, "wb") as wav:
            wav.setparams((1, 2, 8000, 1, "NONE", "not compressed"))
            wav.writeframes(bytes(2))
        with (
            patch("astron_console.publishing.public_files.ensure_workflow_input_bucket"),
            patch("astron_console.publishing.public_files.storage.put") as put,
        ):
            for target in [
                {"field": "clip"},
                {"field": "SYSTEM_AUDIO", "nodeId": agent["id"]},
                {"field": "speech", "nodeId": agent["id"]},
            ]:
                params = {"flowId": self.workflow.flow_id, **target}
                policy = self.client.get("/workflow/upload-formats", params).json()["data"]
                self.assertEqual(policy["extensions"], ["mp3", "wav"])
                good = self.client.post(
                    "/workflow/upload-file",
                    {**params, "files": SimpleUploadedFile("audio.wav", audio.getvalue())},
                )
                self.assertEqual(good.status_code, 200, good.content)
                token = good.json()["data"][0]
                invalid = self.client.post(
                    "/workflow/upload-file",
                    {**params, "files": SimpleUploadedFile("audio.flac", audio.getvalue())},
                )
                self.assertEqual(invalid.status_code, 400)
            self.assertEqual(put.call_count, 3)
        for name in ["metadata", "filename"]:
            params = {"flowId": self.workflow.flow_id, "field": name, "nodeId": agent["id"]}
            self.assertEqual(
                self.client.get("/workflow/upload-formats", params).json()["data"]["extensions"], []
            )
        # Core replaces the original ref with the signed URL for isolated execution.
        # Its literal schema must therefore describe the uploaded URL.
        from django.test import RequestFactory

        from astron_console.workflows.runtime_views import prepare_node

        request = RequestFactory().post("/")
        request.user = self.user
        request.payload = {
            "flowId": self.workflow.flow_id,
            "data": {
                "nodes": [
                    {
                        "id": agent["id"],
                        "data": {
                            "inputs": [
                                {
                                    "name": "speech",
                                    "schema": {"value": {"type": "literal", "content": token}},
                                }
                            ]
                        },
                    }
                ]
            },
        }
        run = prepare_node(request, agent["id"])
        with patch(
            "astron_console.publishing.public_files.signed_workflow_file_url",
            return_value="private-url",
        ):
            payload = core_payload(run)
        self.assertEqual(payload["chat"]["parameters"]["speech"], "private-url")
        compiled = next(
            p
            for p in payload["protocol"]["data"]["nodes"][0]["data"]["inputs"]
            if p["name"] == "speech"
        )
        self.assertEqual((compiled["fileType"], compiled["schema"]["type"]), ("audio", "string"))

    def test_nested_agent_history_resolves_start_uploads_through_both_container_shapes(self):
        from django.core.signing import TimestampSigner

        from astron_console.publishing.public_files import WORKFLOW_FILE_PREFIX

        graph = self.graph
        agent = graph["nodes"].pop(1)
        start = graph["nodes"][0]
        agent["data"]["inputs"] = [
            {
                "name": "SYSTEM_AUDIO",
                "schema": {
                    "type": "string",
                    "value": {"type": "ref", "content": {"nodeId": start["id"], "name": "clip"}},
                },
            }
        ]
        graph["nodes"].append(
            {
                "id": "iteration::outer",
                "data": {"nodeParam": {}},
                "children": [
                    {"id": "iteration::inner", "data": {"nodeParam": {}}, "nodes": [agent]}
                ],
            }
        )
        token = WORKFLOW_FILE_PREFIX + TimestampSigner(
            salt="publishing.workflow-input"
        ).sign_object(
            {
                "binding": ["canvas", self.workflow.pk, self.scope.uid, None],
                "key": "published-workflow-inputs/" + "b" * 32 + "/input.wav",
                "name": "nested.wav",
            }
        )
        run = prepare_run(self.scope, self.workflow, {"clip": token}, graph=graph)
        run.status = "completed"
        run.events = [
            {
                "workflow_step": {
                    "node": {
                        "id": agent["id"],
                        "inputs": {"SYSTEM_AUDIO": "[REDACTED_PRESIGNED_URL]", "text": "keep"},
                    }
                }
            }
        ]
        run.save(update_fields=["status", "events"])
        row = self.client.get("/workflow/dialog/list", {"workflowId": self.workflow.pk}).json()[
            "data"
        ][0]
        clip = json.loads(row["question"])[0]["default"][0]
        self.assertEqual(clip["name"], "nested.wav")
        self.assertEqual(clip["contentType"], "audio/wav")
        self.assertIn(f"/runs/{run.pk}/input-files/", clip["downloadUrl"])
        expected = {"SYSTEM_AUDIO": clip, "text": "keep"}
        self.assertEqual(json.loads(row["data"])[0]["workflow_step"]["node"]["inputs"], expected)
        trace = self.client.get(
            f"/publish/workflows/{self.workflow.flow_id}/trace/executions/{run.pk}"
        ).json()["data"]
        self.assertEqual(trace["nodes"][0]["input"], expected)

    def post(self, url, payload, internal=False):
        headers = {"HTTP_X_WORKFLOW_INTERNAL_KEY": "test-internal-key"} if internal else {}
        return self.client.post(
            url, json.dumps(payload), content_type="application/json", **headers
        )

    def test_formal_run_uses_current_and_editor_debug_can_use_draft(self):
        payload = {"flowId": self.workflow.flow_id, "inputs": {}}
        self.assertEqual(self.post("/workflow/chat", payload).status_code, 400)
        response = self.post("/workflow/chat", {**payload, "debug": True})
        self.assertEqual(
            response.status_code, 200, response.content if not response.streaming else ""
        )
        self.assertIsNone(WorkflowRun.objects.get().version_id)
        response.close()

        current = WorkflowVersion.objects.create(
            flow_id=self.workflow.flow_id, version_num="current", data=self.workflow.data
        )
        self.workflow.current_version_id = current.pk
        self.workflow.data = json.dumps(starter_graph())
        self.workflow.save(update_fields=["current_version_id", "data"])
        response = self.post("/workflow/chat", payload)
        self.assertEqual(
            response.status_code, 200, response.content if not response.streaming else ""
        )
        run = WorkflowRun.objects.get(version_id=current.pk)
        self.assertEqual(run.resolved_agents["agent::one"]["versionId"], self.version.pk)
        response.close()

    def test_versions_fixed_for_retry_resume_and_new_run_updates(self):
        SandboxConfig.objects.create(uid=self.user.pk, enabled=True, api_key="sandbox-key")
        first = prepare_run(self.scope, self.workflow, {"question": "hello"})
        self.assertEqual(first.resolved_agents["agent::one"]["versionId"], self.version.pk)
        second_version = AgentVersion.objects.create(
            agent_id=self.agent.pk,
            created_by=self.user.pk,
            definition={"modelId": self.model.pk, "prompt": "v2"},
        )
        self.state.current_version_id = second_version.pk
        self.state.save()
        first.status = "paused"
        first.save()
        claim_run(first, resume=True)
        config = self.post(
            "/workflow/internal/agent-runtime",
            {"runId": first.pk, "nodeId": "agent::one", "query": "hello"},
            internal=True,
        )
        self.assertEqual(config.status_code, 200, config.content)
        self.assertEqual(config.json()["data"]["instruction"]["answer"], "v1")
        self.assertEqual(config.json()["data"]["sandbox"], {"enabled": True, "provider": "e2b"})
        self.assertEqual(config.json()["data"]["plugin"]["skills"], [])
        first.status = "failed"
        first.save()
        retried = prepare_run(self.scope, self.workflow, {}, retry_of=first)
        self.assertEqual(retried.resolved_agents, first.resolved_agents)
        new = prepare_run(self.scope, self.workflow, {})
        self.assertEqual(new.resolved_agents["agent::one"]["versionId"], second_version.pk)

    @override_settings(MAAS_APP_ID="new-default")
    def test_node_debug_failure_has_truthful_message_and_safe_diagnostics(self):
        sensitive = "https://user:sentinel-credential@private.example/raw-traceback"
        cases = (
            (21501, 200, None, 21501),
            ("21500", 200, None, 21500),
            (sensitive, 200, None, None),
            (None, 503, None, None),
            (None, None, RuntimeError(sensitive), None),
        )
        for code, http_status, transport_error, expected_code in cases:
            with self.subTest(code=expected_code, http_status=http_status):
                upstream = Mock(status_code=http_status)
                upstream.json.return_value = {"code": code, "message": sensitive}
                if http_status == 503:
                    upstream.raise_for_status.side_effect = RuntimeError(sensitive)
                with (
                    patch(
                        "httpx.AsyncClient.post",
                        new=AsyncMock(return_value=upstream, side_effect=transport_error),
                    ) as request_core,
                    patch("astron_console.workflows.lifecycle.cancel_core", new=AsyncMock()),
                    self.assertLogs(
                        "astron_console.workflows.runtime_views", level="WARNING"
                    ) as logs,
                ):
                    result = self.post(
                        "/workflow/node/debug/agent::one",
                        {
                            "flowId": self.workflow.flow_id,
                            "data": {"nodes": [self.graph["nodes"][1]]},
                        },
                    )
                self.assertEqual(
                    request_core.await_args.kwargs["headers"]["X-Consumer-Username"],
                    self.workflow.app_id,
                )
                self.assertEqual(result.status_code, 502, result.content)
                self.assertIn("未获得可展示的输出", result.json()["message"])
                self.assertNotIn("已保留实际输出", result.json()["message"])
                self.assertNotIn(sensitive, result.content.decode())
                run = WorkflowRun.objects.filter(kind="node-debug").latest("create_time")
                self.assertEqual(run.status, "failed")
                self.assertFalse(run.output)
                self.assertIn(f"run_id={run.pk}", logs.output[0])
                self.assertIn("node_id='agent::one'", logs.output[0])
                self.assertIn(f"core_code={expected_code}", logs.output[0])
                self.assertIn(
                    f"http_status={None if transport_error else http_status}", logs.output[0]
                )
                self.assertNotIn(sensitive, logs.output[0])
                self.assertIsNone(logs.records[0].exc_info)

    def test_old_agent_node_release_does_not_inject_personality(self):
        stored = {
            "modelId": self.model.pk,
            "prompt": "published instructions",
            "supportContext": False,
            "supportUpload": False,
            "personality": {"enabled": True, "personality": "retired persona"},
        }
        version = AgentVersion.objects.create(
            agent_id=self.agent.pk, created_by=self.user.pk, definition=stored
        )
        self.state.current_version_id = version.pk
        self.state.save()
        run = prepare_run(self.scope, self.workflow, {})
        claim_run(run)
        response = self.post(
            "/workflow/internal/agent-runtime",
            {"runId": run.pk, "nodeId": "agent::one", "query": "hello"},
            internal=True,
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["data"]["instruction"]["answer"], "published instructions")
        from astron_console.agents.definitions import resolve_version

        config = resolve_version(self.scope, self.agent.pk, version.pk)["definition"]
        self.assertTrue(config["supportContext"])
        self.assertTrue(config["supportUpload"])
        self.assertNotIn("personality", config)
        version.refresh_from_db()
        self.assertEqual(version.definition, stored)

    def test_canvas_catalog_uses_scoped_models_and_never_exposes_credentials(self):
        Model.objects.create(uid="another-owner", name="private", enable=True)
        result = self.client.get("/workflow/models?nodeType=agent")
        self.assertEqual(result.status_code, 200, result.content)
        items = result.json()["data"]["workflow"][0]["modelList"]
        self.assertEqual([r["id"] for r in items], [self.model.pk])
        self.assertNotIn(b"secret", result.content)
        self.assertNotIn(b"example.com", result.content)
        result = self.client.get("/workflow/agent-node/prompt-template")
        self.assertEqual(result.status_code, 404)

    def test_agent_node_requires_existing_current_reference(self):
        for params in ({}, {"modelId": self.model.pk}, {"agentId": True}):
            self.graph["nodes"][1]["data"]["nodeParam"] = params
            with self.assertRaisesMessage(ValidationError, "请选择已有 Agent"):
                prepare_run(self.scope, self.workflow, {}, graph=self.graph)
        self.graph["nodes"][1]["data"]["nodeParam"] = {"agentId": self.agent.pk}
        self.state.current_version_id = None
        self.state.save()
        with self.assertRaisesMessage(ValidationError, "Agent 尚无当前版本"):
            prepare_run(self.scope, self.workflow, {}, graph=self.graph)

    def test_agent_reference_cannot_cross_owner_scope(self):
        self.agent.uid = "different-owner"
        self.agent.save()
        with self.assertRaises(PermissionDenied):
            prepare_run(self.scope, self.workflow, {})

    def test_agent_reference_ignores_inline_prompt_and_resource_overrides(self):
        params = self.graph["nodes"][1]["data"]["nodeParam"]
        params.update(modelId=999999, plugin={"tools": [999999]}, instruction={"answer": "bad"})
        run = prepare_run(self.scope, self.workflow, {}, graph=self.graph)
        run.status = "running"
        run.save()
        result = self.post(
            "/workflow/internal/agent-runtime",
            {"runId": run.pk, "nodeId": "agent::one", "query": "hello", "answerInstruction": "bad"},
            internal=True,
        )
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(result.json()["data"]["instruction"]["answer"], "v1")
        self.assertEqual(result.json()["data"]["model_config"]["domain"], self.model.domain)

    def test_retry_does_not_resolve_new_invalid_draft_dependencies(self):
        original = prepare_run(self.scope, self.workflow, {})
        original.status = "failed"
        original.save(update_fields=["status"])
        invalid = starter_graph()
        invalid["nodes"].append(
            {"id": "agent::unconfigured", "data": {"nodeParam": {"modelId": 999999}}}
        )
        self.workflow.data = json.dumps(invalid)
        self.workflow.save()
        retried = prepare_run(self.scope, self.workflow, {}, retry_of=original)
        self.assertEqual(retried.graph, original.graph)
        self.assertEqual(retried.resolved_agents, original.resolved_agents)
        with self.assertRaisesMessage(ValidationError, "请选择已有 Agent"):
            prepare_run(self.scope, self.workflow, {})

    def test_history_filters_draft_version_and_single_node_runs(self):
        version = WorkflowVersion.objects.create(
            flow_id=self.workflow.flow_id, version_num="v1", data=self.workflow.data
        )
        draft = prepare_run(self.scope, self.workflow, {})
        fixed = prepare_run(self.scope, self.workflow, {}, version_id=version.pk, graph=self.graph)
        prepare_run(self.scope, self.workflow, {}, kind="node-debug")
        result = self.client.get("/workflow/dialog/list", {"workflowId": self.workflow.pk})
        self.assertEqual([r["runId"] for r in result.json()["data"]], [draft.pk])
        result = self.client.get(
            "/workflow/dialog/list", {"workflowId": self.workflow.pk, "version": "v1"}
        )
        self.assertEqual([r["runId"] for r in result.json()["data"]], [fixed.pk])

    def test_history_displays_each_saved_answer_once(self):
        run = prepare_run(self.scope, self.workflow, {})
        run.output = "one actual answer"
        run.status = "completed"
        run.save(update_fields=["output", "status"])
        response = self.client.get("/workflow/dialog/list", {"workflowId": self.workflow.pk})
        answer = json.loads(response.json()["data"][0]["answer"])
        self.assertEqual(answer["messageContent"] + answer["content"], run.output)

    def test_runtime_rechecks_deleted_agent_and_resource(self):
        run = prepare_run(self.scope, self.workflow, {})
        claim_run(run)
        self.model.enable = False
        self.model.save()
        response = self.post(
            "/workflow/internal/agent-runtime",
            {"runId": run.pk, "nodeId": "agent::one", "query": "x"},
            internal=True,
        )
        self.assertEqual(response.status_code, 400)
        self.agent.is_delete = 1
        self.agent.save()
        response = self.post(
            "/workflow/internal/agent-runtime",
            {"runId": run.pk, "nodeId": "agent::one", "query": "x"},
            internal=True,
        )
        self.assertEqual(response.status_code, 404)

    def test_node_history_isolated_and_memory_uses_original_identity(self):
        run = prepare_run(self.scope, self.workflow, {})
        claim_run(run)
        with patch(
            "astron_console.workflows.internal.memory.search",
            return_value=[{"memory": "likes tea"}],
        ) as search:
            response = self.post(
                "/workflow/internal/agent-runtime",
                {"runId": run.pk, "nodeId": "agent::one", "query": "node-input"},
                internal=True,
            )
        data = response.json()["data"]
        self.assertEqual(data["uid"], "retained-uid")
        self.assertEqual(data["messages"], [{"role": "user", "content": "node-input"}])
        self.assertIn("likes tea", data["instruction"]["answer"])
        self.assertEqual(search.call_args.args[1].pk, self.agent.pk)
        self.assertNotIn("secret", json.dumps(run.graph))
        self.assertEqual(
            self.post(
                "/workflow/internal/agent-runtime", {"runId": run.pk, "nodeId": "agent::one"}
            ).status_code,
            403,
        )

    def test_foreign_user_cannot_cancel_or_read_run(self):
        run = prepare_run(self.scope, self.workflow, {})
        other = User.objects.create_user(id="other", username="other")
        UserProfile.objects.create(uid=other.pk, username="other")
        self.client.force_login(other)
        self.assertEqual(self.post(f"/workflow/runs/{run.pk}/stop", {}).status_code, 404)
        self.assertEqual(self.client.get(f"/workflow/runs/{run.pk}").status_code, 404)

    def test_double_resume_rejected_and_cancel_includes_paused_children(self):
        run = prepare_run(self.scope, self.workflow, {})
        run.status = "paused"
        run.save()
        claim_run(run, resume=True)
        with self.assertRaises(ValidationError):
            claim_run(run, resume=True)
        child = WorkflowRun.objects.create(
            workflow_id=self.workflow.pk,
            uid=self.user.pk,
            context_id=run.context_id,
            parent_run_id=run.pk,
            status="paused",
        )
        cancel_root(run.context_id)
        child.refresh_from_db()
        self.assertEqual(child.status, "cancelled")
        self.assertTrue(control_state(run.pk, run.context_id)["cancelled"])

    def test_loop_refused_and_root_budget_shared(self):
        self.version.definition["workflows"] = [self.workflow.pk]
        AgentVersion.objects.filter(pk=self.version.pk).update(definition=self.version.definition)
        run = prepare_run(self.scope, self.workflow, {})
        claim_run(run)
        context = {"run_id": run.pk, "root_id": run.context_id, "node_id": "agent::one"}
        response = self.post(
            "/workflow/internal/tool-schema",
            {"context": context, "flowId": self.workflow.flow_id},
            internal=True,
        )
        self.assertEqual(response.status_code, 400)
        ExecutionContext.objects.filter(pk=run.context_id).update(remaining_budget=0)
        response = self.post(
            "/workflow/internal/agent-runtime",
            {"runId": run.pk, "nodeId": "agent::one", "query": "x"},
            internal=True,
        )
        self.assertEqual(response.status_code, 400)
        with self.assertRaises(PermissionDenied):
            runtime_identity({"run_id": "forged", "root_id": run.context_id})

    @override_settings(MAAS_APP_ID="new-default")
    def test_core_terminal_not_node_stop_and_disconnect_preserves_partial(self):
        async def complete(path, payload, app_id):
            self.assertEqual(app_id, self.workflow.app_id)
            yield json.dumps(
                {
                    "code": 0,
                    "workflow_step": {"node": {"id": "agent::one"}},
                    "choices": [{"delta": {"content": "partial"}, "finish_reason": None}],
                }
            )
            yield json.dumps(
                {
                    "code": 0,
                    "workflow_step": {"node": {"id": "flow_obj"}},
                    "choices": [{"delta": {}, "finish_reason": "stop"}],
                }
            )
            yield "[DONE]"

        async def disconnected(*args):
            yield json.dumps(
                {
                    "code": 0,
                    "workflow_step": {"node": {"id": "agent::one"}},
                    "choices": [{"delta": {"content": "partial"}, "finish_reason": None}],
                }
            )

        async def consume(run):
            return [chunk async for chunk in stream_run(run)]

        with patch("astron_console.workflows.lifecycle.upstream", complete):
            run = prepare_run(self.scope, self.workflow, {})
            frames = async_to_sync(consume)(run)
        run.refresh_from_db()
        self.assertEqual(run.status, "completed")
        self.assertIn("event: run-end", frames[-1])
        terminal = json.loads(frames[-1].split("data: ", 1)[1])
        self.assertEqual(
            terminal["durationMs"],
            int((run.update_time - run.create_time).total_seconds() * 1000),
        )
        with (
            patch("astron_console.workflows.lifecycle.upstream", disconnected),
            patch("astron_console.workflows.lifecycle.cancel_core"),
        ):
            run = prepare_run(self.scope, self.workflow, {})
            async_to_sync(consume)(run)
        run.refresh_from_db()
        self.assertEqual(run.status, "interrupted")
        self.assertEqual(run.output, "partial")

    def test_trace_node_durations_convert_core_seconds_to_milliseconds(self):
        run = prepare_run(self.scope, self.workflow, {})
        run.status = "completed"
        run.events = [
            {"workflow_step": {"node": {"id": "agent::one", "executed_time": 3.793}}},
            {"workflow_step": {"node": {"id": "agent::one", "executed_time": None}}},
            {"node_debug": {"node_id": "code::one", "node_exec_cost": "0.125"}},
        ]
        run.save()
        response = self.client.get(
            f"/publish/workflows/{self.workflow.flow_id}/trace/executions/{run.pk}"
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            [node["duration"] for node in response.json()["data"]["nodes"]], [3793, 0, 125]
        )

    def test_nested_workflow_started_later_reuses_root_agent_snapshot(self):
        child_agent = Agent.objects.create(
            uid=self.user.pk, bot_name="child", model_id=self.model.pk
        )
        child_version = AgentVersion.objects.create(
            agent_id=child_agent.pk,
            created_by=self.user.pk,
            definition={"modelId": self.model.pk, "prompt": "child-v1"},
        )
        child_state = AgentState.objects.create(
            agent_id=child_agent.pk, current_version_id=child_version.pk
        )
        child_graph = starter_graph()
        child_graph["nodes"].insert(
            1,
            {
                "id": "agent::child",
                "data": {"nodeParam": {"agentId": child_agent.pk}, "inputs": [], "outputs": []},
            },
        )
        child_flow = Workflow.objects.create(
            uid=self.user.pk,
            app_id="app",
            flow_id="child-flow",
            name="child",
            data=json.dumps(child_graph),
        )
        child_flow_version = WorkflowVersion.objects.create(
            flow_id=child_flow.flow_id, version_num="v1", data=child_flow.data
        )
        child_flow.current_version_id = child_flow_version.pk
        child_flow.save(update_fields=["current_version_id"])
        AgentVersion.objects.filter(pk=self.version.pk).update(
            definition={"modelId": self.model.pk, "workflows": [child_flow.pk]}
        )
        parent = prepare_run(self.scope, self.workflow, {})
        claim_run(parent)
        child_v2 = AgentVersion.objects.create(
            agent_id=child_agent.pk,
            created_by=self.user.pk,
            definition={"modelId": self.model.pk, "prompt": "child-v2"},
        )
        child_state.current_version_id = child_v2.pk
        child_state.save()
        child_flow.data = json.dumps(
            {
                "nodes": [{"id": "agent::invalid", "data": {"nodeParam": {"modelId": 999999}}}],
                "edges": [],
            }
        )
        child_flow.save(update_fields=["data"])
        context = {"run_id": parent.pk, "root_id": parent.context_id, "node_id": "agent::one"}
        root, scope, _, chain, _ = runtime_identity(context)
        child = prepare_run(
            scope,
            child_flow,
            {},
            parent_context=(root.pk, parent.pk, chain),
            invocation_id="tool-1",
        )
        self.assertEqual(child.version_id, child_flow_version.pk)
        self.assertEqual(child.resolved_agents["agent::child"]["versionId"], child_version.pk)
        with self.assertRaises(ValidationError):
            prepare_run(
                scope,
                child_flow,
                {},
                parent_context=(root.pk, parent.pk, chain),
                invocation_id="tool-1",
            )
        self.assertEqual(WorkflowRun.objects.filter(parent_run_id=parent.pk).count(), 1)

    def test_closing_after_terminal_frame_keeps_success(self):
        async def completed(*args):
            yield json.dumps(
                {
                    "code": 0,
                    "workflow_step": {"node": {"id": "flow_obj"}},
                    "choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}],
                }
            )

        async def stop_reading(run):
            stream = stream_run(run)
            await anext(stream)
            await anext(stream)
            await stream.aclose()

        run = prepare_run(self.scope, self.workflow, {})
        with patch("astron_console.workflows.lifecycle.upstream", completed):
            async_to_sync(stop_reading)(run)
        run.refresh_from_db()
        self.assertEqual(run.status, "completed")
        self.assertEqual(run.output, "done")

    def test_deleted_workflow_cancels_active_root_and_history_clear_retains_run(self):
        run = prepare_run(self.scope, self.workflow, {})
        claim_run(run)
        self.assertEqual(
            self.client.get(
                "/workflow/dialog/clear", {"workflowId": self.workflow.pk, "type": 1}
            ).status_code,
            405,
        )
        response = self.post("/workflow/dialog/clear", {"workflowId": self.workflow.pk, "type": 1})
        self.assertEqual(response.status_code, 200, response.content)
        history = self.client.get("/workflow/dialog/list", {"workflowId": self.workflow.pk})
        self.assertEqual(history.json()["data"], [])
        self.assertTrue(WorkflowRun.objects.filter(pk=run.pk).exists())
        self.workflow.deleted = True
        self.workflow.save()
        self.assertTrue(control_state(run.pk, run.context_id)["cancelled"])
        run.refresh_from_db()
        self.assertEqual(run.status, "cancelled")

    def test_workflow_code_defaults_to_enabled_sandbox_and_keeps_explicit_selection(self):
        config = SandboxConfig.objects.create(
            uid=self.user.pk,
            enabled=True,
            provider="e2b",
            api_key="test-key",
            api_key_domain="e2b.app",
        )
        self.graph["nodes"].extend(
            {
                "id": f"ifly-code::{label}",
                "data": {"nodeParam": params, "inputs": [], "outputs": []},
            }
            for label, params in (
                ("default", {}),
                ("disabled", {"sandbox": {"enabled": False}}),
                ("enabled", {"sandbox": {"enabled": True}}),
            )
        )
        self.workflow.data = json.dumps(self.graph)
        self.workflow.save()
        run = prepare_run(self.scope, self.workflow, {})
        for provider, enabled, expected_default in (
            ("e2b", True, True),
            ("docker", True, True),
            ("e2b", False, False),
        ):
            with self.subTest(provider=provider, enabled=enabled):
                config.provider = provider
                config.enabled = enabled
                config.save(update_fields=["provider", "enabled"])
                nodes = core_payload(run)["protocol"]["data"]["nodes"]
                self.assertEqual(
                    {
                        node["id"]: node["data"]["nodeParam"]["sandbox"]["enabled"]
                        for node in nodes
                        if node["id"].startswith("ifly-code::")
                    },
                    {
                        "ifly-code::default": expected_default,
                        "ifly-code::disabled": False,
                        "ifly-code::enabled": True,
                    },
                )

    def test_code_idea_uses_temporary_code_inputs_and_reports_actual_tokens(self):
        import httpx

        node = {
            "id": "ifly-code::one",
            "data": {
                "nodeParam": {"code": "old code"},
                "inputs": [
                    {
                        "name": "value",
                        "schema": {
                            "type": "string",
                            "value": {
                                "type": "ref",
                                "content": {"nodeId": "missing", "name": "value"},
                            },
                        },
                    }
                ],
                "outputs": [{"name": "result", "schema": {"type": "string"}}],
            },
        }
        SandboxConfig.objects.create(uid=self.user.pk, enabled=True, provider="docker")
        self.graph["nodes"].append(node)
        # An unrelated invalid inline Agent must not prevent a selected code test.
        self.graph["nodes"].append({"id": "agent::invalid", "data": {"nodeParam": {}}})
        self.workflow.data = json.dumps(self.graph)
        self.workflow.save()
        captured = []

        def core(request):
            captured.append(json.loads(request.content))
            return httpx.Response(
                200,
                json={
                    "code": 0,
                    "data": {
                        "node_id": node["id"],
                        "output": "{}",
                        "raw_output": '{"result":"new input"}',
                        "token_cost": {
                            "prompt_tokens": 2,
                            "completion_tokens": 3,
                            "total_tokens": 5,
                        },
                    },
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(core))
        with patch("httpx.AsyncClient", return_value=client):
            response = self.post(
                "/workflow/code/run",
                {
                    "flow_id": self.workflow.flow_id,
                    "node_id": node["id"],
                    "code": "new code",
                    "variables": [{"name": "new_argument", "content": "new input"}],
                },
            )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["data"]["code"], 0)
        self.assertEqual(response.json()["data"]["data"], {"result": "new input"})
        self.assertEqual(captured[0]["chat"]["parameters"]["new_argument"], "new input")
        nodes = captured[0]["protocol"]["data"]["nodes"]
        self.assertEqual(len(nodes), 1)
        self.assertEqual(nodes[0]["data"]["inputs"][0]["name"], "new_argument")
        self.assertEqual(nodes[0]["data"]["outputs"], [])
        self.assertEqual(nodes[0]["data"]["nodeParam"]["code"], "new code")
        self.assertTrue(nodes[0]["data"]["nodeParam"]["sandbox"]["enabled"])
        self.workflow.refresh_from_db()
        self.assertEqual(
            json.loads(self.workflow.data)["nodes"][-2]["data"]["nodeParam"]["code"], "old code"
        )
        statistics = self.client.get("/workflow/statistics", {"flowId": self.workflow.flow_id})
        self.assertEqual(statistics.json()["data"]["totalTokens"], 5)

    def test_mcp_canvas_debug_cannot_bypass_resource_execution_permission(self):
        space = Space.objects.create(name="Scoped", uid=self.user.pk)
        SpaceMember.objects.create(space_id=space.pk, uid=self.user.pk, role=1)
        for key in ["WorkflowController_list_GET", "ToolBoxController_getDetail_GET"]:
            SpacePermission.objects.update_or_create(permission_key=key, defaults={"owner": True})
        SpacePermission.objects.update_or_create(
            permission_key="ToolBoxController_debugToolV2_POST", defaults={"owner": False}
        )
        row = McpConfig.objects.create(
            uid=self.user.pk,
            space_id=space.pk,
            name="mcp",
            mcp_id="server",
            sort_link="https://example.com/secret",
        )
        with patch("astron_console.workflows.catalog.clients.call") as upstream:
            response = self.client.post(
                "/workflow/debug-server-tool",
                json.dumps({"mcpServerId": str(row.pk), "toolName": "write", "toolArgs": {}}),
                content_type="application/json",
                HTTP_SPACE_ID=str(space.pk),
            )
        self.assertEqual(response.status_code, 403, response.content)
        upstream.assert_not_called()

    def test_new_openapi_tool_projects_required_inputs_and_outputs_without_legacy_schema(self):
        schema = {
            "openapi": "3.0.0",
            "servers": [{"url": "https://example.com"}],
            "paths": {
                "/echo": {
                    "post": {
                        "operationId": "echo",
                        "requestBody": {
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": ["message"],
                                        "properties": {"message": {"type": "string", "x-from": 1}},
                                    }
                                }
                            }
                        },
                        "responses": {
                            "200": {
                                "content": {
                                    "application/json": {
                                        "schema": {
                                            "type": "object",
                                            "properties": {"answer": {"type": "string"}},
                                        }
                                    }
                                }
                            }
                        },
                    }
                }
            },
        }
        row = Tool.objects.create(
            user_id=self.user.pk,
            name="echo",
            tool_id="echo-id",
            version="V1",
            operation_id="echo",
            schema=json.dumps(schema),
            web_schema=None,
        )
        Tool.objects.create(user_id=self.user.pk, name="draft", tool_id="draft-id", status=0)
        response = self.client.get("/workflow/tools")
        self.assertEqual(response.status_code, 200, response.content)
        items = response.json()["data"]["pageData"]
        self.assertEqual([item["id"] for item in items], [str(row.pk)])
        projection = json.loads(items[0]["webSchema"])
        self.assertEqual(projection["toolRequestInput"][0]["name"], "message")
        self.assertTrue(projection["toolRequestInput"][0]["required"])
        self.assertEqual(projection["toolRequestInput"][0]["from"], 1)
        self.assertEqual(projection["toolRequestOutput"][0]["name"], "answer")
        self.assertIsInstance(items[0]["authInfo"], str)
