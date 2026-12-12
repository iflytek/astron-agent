from datetime import timedelta
from unittest.mock import patch

import httpx
from django.test import TestCase, override_settings
from django.utils import timezone

from astron_console.accounts.models import User, UserProfile
from astron_console.agents.models import Agent, AgentFile, AgentRun, AgentSession, AgentState
from astron_console.knowledge.models import Artifact
from astron_console.resources.models import Model, ModelGeneration
from astron_console.workflows.models import ExecutionContext, Workflow, WorkflowRun


@override_settings(WORKFLOW_INTERNAL_API_KEY="test-internal-key")
class GenerationTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(id="member", username="member")
        UserProfile.objects.create(uid=self.user.pk, username="member")
        self.client.force_login(self.user)
        self.model = Model.objects.create(
            uid=self.user.pk,
            operation="image",
            provider="openai",
            domain="image",
            url="https://models.example/v1",
            auth_mode="none",
            enable=True,
        )
        self.values = {"requestId": "client-request", "input": "a bird", "operation": "image"}

    def post(self, url, data=None, **kwargs):
        return self.client.post(
            url, self.values if data is None else data, content_type="application/json", **kwargs
        )

    @patch("astron_console.resources.generation.invoke")
    def test_unreadable_output_has_a_terminal_replayable_status(self, invoke):
        url = f"/api/model/{self.model.pk}/generate"
        request = httpx.Request("POST", "http://agent.test/models/generate")
        invoke.side_effect = httpx.HTTPStatusError(
            "unreadable", request=request, response=httpx.Response(424, request=request)
        )
        first = self.post(url).json()["data"]
        self.assertEqual(first["status"], "output_failed")
        self.assertIn("文件无法读取", first["message"])
        self.assertEqual(self.post(url).json()["data"], first)
        invoke.assert_called_once()

    @patch("astron_console.resources.generation.write_media")
    @patch("astron_console.resources.generation.invoke", return_value=(b"img", "image/png"))
    def test_trial_replay_and_ownership(self, invoke, store):
        url = f"/api/model/{self.model.pk}/generate"
        status_url = f"/api/model/{self.model.pk}/generation-status/{self.values['requestId']}"
        self.assertEqual(self.client.get(status_url).json()["data"]["status"], "not_found")
        first = self.post(url).json()["data"]
        self.assertEqual(first["status"], "completed")
        self.assertTrue(first["modelVerified"])
        self.assertEqual(self.client.get(status_url).json()["data"], first)
        self.assertEqual(first, self.post(url).json()["data"])
        self.assertEqual(self.post(url, {**self.values, "input": "different"}).status_code, 400)
        self.model.refresh_from_db()
        self.assertIsNotNone(self.model.verified_at)
        invoke.assert_called_once()
        store.assert_called_once()
        Model.objects.filter(pk=self.model.pk).update(
            domain="another-model-id", update_time=timezone.now(), verified_at=None
        )
        recovered = self.client.get(status_url).json()["data"]
        self.assertEqual(recovered["files"], first["files"])
        self.assertFalse(recovered["modelVerified"])
        other = User.objects.create_user(id="other", username="other")
        UserProfile.objects.create(uid=other.pk, username="other")
        self.client.force_login(other)
        self.assertIn(self.client.get(status_url).status_code, (403, 404))
        self.assertIn(
            self.client.get(
                first["files"][0]["downloadUrl"].removeprefix("/console-api")
            ).status_code,
            (403, 404),
        )

    def test_old_running_trial_can_be_queried_until_the_worker_finishes(self):
        from astron_console.resources.generation import digest

        request_id = self.values["requestId"]
        job = ModelGeneration.objects.create(
            id=digest(["trial", self.user.pk, None, self.model.pk, request_id]),
            model_id=self.model.pk,
            uid=self.user.pk,
            operation="image",
            purpose="trial",
            input_hash="test",
        )
        ModelGeneration.objects.filter(pk=job.pk).update(
            created_at=timezone.now() - timedelta(minutes=6)
        )
        path = f"/api/model/{self.model.pk}/generation-status/{request_id}"
        self.assertTrue(self.client.get(path).json()["data"]["canResume"])
        job.status = "unknown"
        job.save(update_fields=["status"])
        terminal = self.client.get(path).json()["data"]
        self.assertNotIn("canResume", terminal)
        self.assertIn("已停止查询", terminal["message"])

    @patch("astron_console.resources.generation.write_media")
    @patch("astron_console.resources.generation.invoke")
    def test_model_changed_during_generation_keeps_output_and_current_verification(self, invoke, _):
        def edit_connection(*args):
            Model.objects.filter(pk=self.model.pk).update(
                url="https://new.example/v1",
                domain="another-image",
                auth_mode="api_key",
                api_key="replacement",
                verified_at=None,
                update_time=timezone.now(),
            )
            return b"img", "image/png"

        invoke.side_effect = edit_connection
        first = self.post(f"/api/model/{self.model.pk}/generate").json()["data"]
        self.assertEqual(first["status"], "completed")
        self.assertFalse(first["modelVerified"])
        self.assertTrue(first["files"])
        recovered = self.client.get(
            f"/api/model/{self.model.pk}/generation-status/{self.values['requestId']}"
        ).json()["data"]
        self.assertEqual(recovered, first)
        self.model.refresh_from_db()
        self.assertIsNone(self.model.verified_at)

    @patch("astron_console.resources.generation.write_media")
    @patch("astron_console.resources.generation.invoke", return_value=(b"img", "image/png"))
    def test_agent_and_super_debug_artifacts(self, invoke, store):
        for prefix, version in [("agents", 1), ("super-agents", 5)]:
            agent = Agent.objects.create(uid=self.user.pk, version=version, bot_name="Agent")
            AgentState.objects.create(
                agent_id=agent.pk, config={"generationModels": {"image": self.model.pk}}
            )
            session = AgentSession.objects.create(agent_id=agent.pk, uid=self.user.pk, kind="debug")
            url = f"/{prefix}/{agent.pk}/sessions/{session.pk}/generate"
            data = self.post(url).json()["data"]
            self.assertEqual(data["status"], "completed", data)
            self.assertEqual(self.post(url).json()["data"], data)
            self.assertTrue(
                AgentFile.objects.filter(
                    run_id=data["id"], direction="output", agent_id=agent.pk
                ).exists()
            )
            self.assertTrue(AgentRun.objects.filter(pk=data["id"], status="completed").exists())
        self.assertEqual(invoke.call_count, 2)

    @patch("astron_console.resources.generation.write_media")
    @patch("astron_console.resources.generation.invoke", return_value=(b"img", "image/png"))
    def test_workflow_fixed_node_and_quota(self, invoke, store):
        uid = self.user.pk
        workflow = Workflow.objects.create(
            uid=uid, app_id="app", flow_id="flow", name="Generation", data="{}"
        )
        root = ExecutionContext.objects.create(
            uid=uid, deadline=timezone.now() + timedelta(minutes=4), remaining_budget=2
        )
        node = "image-generation::image"
        run = WorkflowRun.objects.create(
            uid=uid,
            workflow_id=workflow.pk,
            context_id=root.pk,
            status="running",
            graph={
                "nodes": [{"id": node, "data": {"nodeParam": {"modelId": self.model.pk}}}],
                "edges": [],
            },
        )
        url = "/workflow/internal/generate"
        params = {**self.values, "runId": run.pk, "rootId": root.pk, "nodeId": node}
        headers = {"HTTP_X_WORKFLOW_INTERNAL_KEY": "test-internal-key"}
        self.assertEqual(self.post(url, params).status_code, 403)
        first = self.post(url, params, **headers).json()["data"]
        self.assertEqual(first["status"], "completed", first)
        self.assertEqual(self.post(url, params, **headers).json()["data"], first)
        artifact = Artifact.objects.get(run_id=run.pk)
        self.assertEqual(artifact.pk, first["files"][0]["artifactId"])
        root.refresh_from_db()
        self.assertEqual(root.remaining_budget, 1)
        with patch("astron_console.knowledge.storage.read", return_value=b"img"):
            callback = "/workflow/internal/generated-content"
            response = self.post(callback, {**params, "artifactId": artifact.pk}, **headers)
            self.assertEqual(
                self.post(
                    callback, {**params, "artifactId": artifact.pk, "maxBytes": 2}, **headers
                ).status_code,
                400,
            )
            self.assertEqual(
                response.json()["data"],
                {"type": "image", "mime_type": "image/png", "base64": "aW1n"},
            )
            self.assertEqual(
                self.post(
                    callback, {**params, "artifactId": artifact.pk + 1}, **headers
                ).status_code,
                404,
            )

        self.assertEqual(
            self.post(url, {**params, "nodeId": "image-generation::other"}, **headers).status_code,
            403,
        )
        invoke.assert_called_once()

    @patch("astron_console.resources.generation.write_media")
    @patch("astron_console.resources.generation.invoke", return_value=(b"ID3voice", "audio/mpeg"))
    def test_published_speech_uses_caller_identity_and_frozen_binding(self, invoke, store):
        from astron_console.publishing.services import submit
        from astron_console.spaces.permissions import ResourceScope

        caller = User.objects.create_user(id="listener", username="listener")
        UserProfile.objects.create(uid=caller.pk, username=caller.username)
        self.model.operation = "speech"
        self.model.save()
        chat = Model.objects.create(
            uid=self.user.pk,
            provider="openai",
            url="https://model.example/v1",
            domain="chat",
            api_key="secret",
        )
        agent = Agent.objects.create(uid=self.user.pk, bot_name="Speaker", model_id=chat.pk)
        state = AgentState.objects.create(
            agent_id=agent.pk, config={"generationModels": {"speech": self.model.pk}}
        )
        submit(ResourceScope(self.user.pk, None, None), agent.pk, "MARKET")
        state.config = {}
        state.save()
        self.client.force_login(caller)
        params = {**self.values, "operation": "speech", "sessionId": "published-session"}
        url = f"/published/{agent.pk}/generate"
        first = self.post(url, params)
        self.assertEqual(first.status_code, 200, first.content)
        first = first.json()["data"]
        self.assertEqual(first["status"], "completed")
        self.assertTrue(
            first["files"][0]["downloadUrl"].startswith(f"/console-api/published/{agent.pk}/files/")
        )
        self.assertEqual(self.post(url, params).json()["data"], first)
        self.assertTrue(AgentFile.objects.filter(pk=first["id"], uid=caller.pk).exists())
        invoke.assert_called_once()
        self.client.force_login(self.user)
        self.assertEqual(self.post(url, params).status_code, 403)

    @patch("astron_console.resources.generation.invoke", return_value=(b"img", "image/png"))
    def test_storage_retry_and_failure_never_reinvoke_provider(self, invoke):
        from astron_console.knowledge.clients import ResourceServiceError

        url = f"/api/model/{self.model.pk}/generate"
        with patch(
            "astron_console.resources.generation.write_media",
            side_effect=[ResourceServiceError("temporary"), None],
        ) as store:
            self.assertEqual(self.post(url).json()["data"]["status"], "completed")
            self.assertEqual(store.call_count, 2)
        other = {**self.values, "requestId": "permanent"}
        with patch(
            "astron_console.resources.generation.write_media",
            side_effect=ResourceServiceError("offline"),
        ):
            first = self.post(url, other).json()["data"]
            self.assertEqual(first["status"], "archive_failed")
            self.assertEqual(self.post(url, other).json()["data"], first)
        self.assertEqual(invoke.call_count, 2)

    @patch("astron_console.publishing.services.validate_graph")
    @patch("astron_console.resources.generation.write_media")
    @patch("astron_console.resources.generation.invoke", return_value=(b"img", "image/png"))
    def test_public_workflow_artifact_download(self, invoke, store, validate):
        import json

        from astron_console.publishing import public_runtime, services
        from astron_console.publishing.models import Publication
        from astron_console.spaces.permissions import ResourceScope
        from astron_console.workflows.management_views import create_workflow

        caller = User.objects.create_user(id="viewer", username="viewer")
        UserProfile.objects.create(uid=caller.pk, username=caller.username)
        scope = ResourceScope(self.user.pk, None, None)
        workflow = create_workflow(scope, {"name": "Generated workflow"})
        graph = json.loads(workflow.data)
        node = "image-generation::published"
        graph["nodes"].append(
            {
                "id": node,
                "data": {
                    "label": "生成",
                    "nodeParam": {"modelId": self.model.pk},
                    "inputs": [],
                    "outputs": [],
                },
            }
        )
        workflow.data = json.dumps(graph)
        workflow.save()
        bot = services.bind_workflow(scope, workflow.flow_id)
        publication = Publication.objects.get(
            pk=services.submit(scope, bot.pk, "MARKET")["publicationId"]
        )
        run, _, _ = public_runtime.prepare_public(
            publication, caller.pk, {"inputs": {"AGENT_USER_INPUT": "bird"}}
        )
        first = self.post(
            "/workflow/internal/generate",
            {**self.values, "runId": run.pk, "rootId": run.context_id, "nodeId": node},
            HTTP_X_WORKFLOW_INTERNAL_KEY="test-internal-key",
        )
        self.assertEqual(first.status_code, 200, first.content)
        file = first.json()["data"]["files"][0]
        url = file["downloadUrl"].removeprefix("/console-api")
        self.assertEqual(url, f"/published/workflow-artifacts/{file['artifactId']}")
        with patch("astron_console.knowledge.storage.read", return_value=b"img"):
            self.assertEqual(self.client.get(url).status_code, 403)
            self.client.force_login(caller)
            self.assertEqual(b"".join(self.client.get(url).streaming_content), b"img")
            self.assertEqual(
                self.client.get(f"/workflow/artifacts/{file['artifactId']}/content").status_code,
                404,
            )
