import json
from unittest.mock import patch

from asgiref.sync import async_to_sync
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import TestCase, override_settings
from django.urls import include, path

from astron_console.accounts.models import User, UserProfile
from astron_console.agents.models import Agent, AgentRun, AgentSession
from astron_console.publishing import public_runtime, services
from astron_console.publishing.models import App, Publication, PublicRunGrant, ShareRecord
from astron_console.publishing.runtime_authorization import check_grant, memory_scope
from astron_console.resources.models import Model, SandboxConfig
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.models import ExecutionContext, Workflow, WorkflowVersion

urlpatterns = [
    path("", include("astron_console.publishing.urls")),
    path("", include("astron_console.agents.urls")),
    path("", include("astron_console.workflows.urls")),
]


@override_settings(ROOT_URLCONF=__name__)
class PublicExecutionTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user(id="publisher", username="publisher")
        self.viewer = User.objects.create_user(id="viewer", username="viewer")
        self.stranger = User.objects.create_user(id="stranger", username="stranger")
        for user in [self.owner, self.viewer, self.stranger]:
            UserProfile.objects.create(uid=user.pk, username=user.username)
        model = Model.objects.create(
            uid=self.owner.pk,
            name="model",
            provider="openai",
            domain="model",
            url="https://model.invalid/v1",
            api_key="secret",
            enable=True,
        )
        self.bot = Agent.objects.create(uid=self.owner.pk, bot_name="public", model_id=model.pk)
        self.scope = ResourceScope(self.owner.pk, None, None)
        result = services.submit(self.scope, self.bot.pk, "MARKET")
        self.publication = Publication.objects.get(pk=result["publicationId"])
        self.client.force_login(self.viewer)

    def prepared(self, **kwargs):
        return public_runtime.prepare_public(
            self.publication, self.viewer.pk, {"message": "hello"}, **kwargs
        )

    def save_workflow_version(self, workflow, graph, version_name):
        saved = WorkflowVersion.objects.create(
            flow_id=workflow.flow_id, data=json.dumps(graph), version_num=version_name
        )
        services.select_workflow_current(self.scope, workflow, saved.pk)
        return saved

    def test_old_public_snapshot_has_context_and_no_personality_without_rewriting(self):
        from astron_console.agents.models import AgentVersion
        from astron_console.publishing.models import PublicationCandidate

        stored = {
            **self.publication.candidate.definition,
            "supportContext": False,
            "supportUpload": False,
            "personality": {"enabled": True, "personality": "retired public persona"},
        }
        AgentVersion.objects.filter(pk=self.publication.candidate.version_id).update(
            definition={key: value for key, value in stored.items() if key != "executionSnapshots"}
        )
        PublicationCandidate.objects.filter(pk=self.publication.candidate_id).update(
            definition=stored
        )
        self.publication.refresh_from_db()
        first, grant, _ = self.prepared()
        first.status, first.answer = "completed", "earlier answer"
        first.save()
        AgentSession.objects.filter(pk=first.session_id).update(active_run_id=None)
        run, _, (payload, _, _) = public_runtime.prepare_public(
            self.publication,
            self.viewer.pk,
            {"message": "follow up", "sessionId": grant.session_id},
        )
        self.assertEqual(payload["messages"][1]["content"], "earlier answer")
        self.assertTrue(run.definition["supportContext"])
        self.assertTrue(run.definition["supportUpload"])
        self.assertNotIn("personality", run.definition)
        self.assertNotIn("retired public persona", str(payload["instruction"]))
        self.publication.candidate.refresh_from_db()
        self.assertEqual(self.publication.candidate.definition, stored)

    @patch("astron_console.publishing.services.validate_graph")
    def test_published_workflow_uses_current_dependencies_at_run_start(self, validate):
        from astron_console.workflows.protocol import starter_graph

        child_graph = starter_graph()
        child = Workflow.objects.create(
            uid=self.owner.pk,
            app_id="app",
            flow_id="child",
            name="child",
            data=json.dumps(child_graph),
        )
        graph = starter_graph()
        graph["nodes"].extend(
            [
                {"id": "agent::fixed", "data": {"nodeParam": {"agentId": self.bot.pk}}},
                {"id": "flow::fixed", "data": {"nodeParam": {"flowId": child.flow_id}}},
            ]
        )
        workflow = Workflow.objects.create(
            uid=self.owner.pk,
            app_id="app",
            flow_id="parent",
            name="parent",
            data=json.dumps(graph),
        )
        bot = services.bind_workflow(self.scope, workflow.pk)
        with self.assertRaisesMessage(ValidationError, "工作流尚无当前版本"):
            services.submit(self.scope, bot.pk, "MARKET")
        old_child = self.save_workflow_version(child, child_graph, "original")
        result = services.submit(self.scope, bot.pk, "MARKET")
        publication = Publication.objects.get(pk=result["publicationId"])
        old_version = self.publication.candidate.version_id
        first, first_grant, _ = public_runtime.prepare_public(
            publication, self.viewer.pk, {"inputs": {}}
        )
        self.bot.prompt = "new current configuration"
        self.bot.save()
        current_agent = services.submit(self.scope, self.bot.pk, "MARKET")
        current_graph = starter_graph()
        current_child = self.save_workflow_version(child, current_graph, "current")
        child.data = json.dumps(starter_graph())
        child.save(update_fields=["data"])
        services.validate_candidate(publication.candidate)
        run, grant, _ = public_runtime.prepare_public(publication, self.viewer.pk, {"inputs": {}})
        self.assertEqual(first.resolved_agents["agent::fixed"]["versionId"], old_version)
        self.assertEqual(
            run.resolved_agents["agent::fixed"]["versionId"], current_agent["versionId"]
        )
        original = ExecutionContext.objects.get(pk=first_grant.root_id).snapshots
        self.assertEqual(
            original["workflows"][child.flow_id],
            {"graph": child_graph, "version_id": old_child.pk},
        )
        snapshots = ExecutionContext.objects.get(pk=grant.root_id).snapshots
        self.assertEqual(
            snapshots["workflows"][child.flow_id],
            {"graph": current_graph, "version_id": current_child.pk},
        )

    def test_published_agent_uses_current_workflow_tools_even_for_legacy_candidate(self):
        from astron_console.publishing.models import PublicationCandidate
        from astron_console.workflows.protocol import starter_graph

        graph = starter_graph()
        child = Workflow.objects.create(
            uid=self.owner.pk,
            app_id="app",
            flow_id="tool-flow",
            name="tool",
            data=json.dumps(graph),
        )
        self.save_workflow_version(child, graph, "original")
        self.bot.workflows = json.dumps([child.flow_id])
        self.bot.save()
        result = services.submit(self.scope, self.bot.pk, "MARKET")
        publication = Publication.objects.get(pk=result["publicationId"])
        current_graph = starter_graph()
        current_child = self.save_workflow_version(child, current_graph, "current")
        child.data = json.dumps(starter_graph())
        child.save(update_fields=["data"])
        _, grant, _ = public_runtime.prepare_public(
            publication, self.viewer.pk, {"message": "hello"}
        )
        snapshots = ExecutionContext.objects.get(pk=grant.root_id).snapshots
        self.assertEqual(
            snapshots["workflows"][child.flow_id],
            {"graph": current_graph, "version_id": current_child.pk},
        )
        # Old persisted candidates cannot be given a fabricated historical snapshot.
        definition = dict(publication.candidate.definition)
        definition.pop("executionSnapshots")
        PublicationCandidate.objects.filter(pk=publication.candidate_id).update(
            definition=definition
        )
        publication = services.require_publication(bot_id=self.bot.pk)
        _, legacy_grant, _ = public_runtime.prepare_public(
            publication, self.viewer.pk, {"message": "legacy"}
        )
        self.assertEqual(
            ExecutionContext.objects.get(pk=legacy_grant.root_id).snapshots["workflows"][
                child.flow_id
            ]["graph"],
            current_graph,
        )

    def test_caller_identity_is_separate_and_owner_memory_unavailable(self):
        SandboxConfig.objects.create(uid=self.owner.pk, enabled=True, api_key="sandbox-key")
        run, grant, data = self.prepared()
        payload, _, subject_scope = data
        self.assertEqual(run.session.uid, self.viewer.pk)
        self.assertEqual(payload["uid"], self.viewer.pk)
        self.assertEqual(payload["sandbox"], {"enabled": True, "provider": "e2b"})
        self.assertEqual(payload["meta_data"]["execution_uid"], self.owner.pk)
        self.assertEqual(payload["plugin"]["skills"], [])
        self.assertIsNone(subject_scope)
        self.assertEqual(ExecutionContext.objects.get(pk=grant.root_id).uid, self.owner.pk)
        self.assertNotIn("secret", json.dumps(run.definition))
        self.client.force_login(self.owner)
        response = self.client.get(f"/agents/{self.bot.pk}/sessions")
        self.assertEqual(response.json()["data"], [])
        self.client.force_login(self.stranger)
        response = self.client.post(
            f"/published/runs/{run.pk}/stop", "{}", content_type="application/json"
        )
        self.assertEqual(response.status_code, 404)

    def test_published_agent_retries_replay_without_executing_again(self):
        values = {"message": "hello", "requestId": "same-request"}
        first, _, _ = public_runtime.prepare_public(self.publication, self.viewer.pk, values)
        self.assertEqual(len(first.pk), 32)
        self.assertEqual(ExecutionContext.objects.get(pk=first.pk).agent_run_id, first.pk)
        first.answer = "saved answer"
        public_runtime.conversations.checkpoint(first, final="completed")
        prepared = public_runtime.prepare_public(self.publication, self.viewer.pk, values)

        async def collect():
            return "".join([event async for event in public_runtime.source_for(prepared)])

        with patch.object(public_runtime.conversations, "stream_run") as execute:
            self.assertIn("saved answer", async_to_sync(collect)())
            execute.assert_not_called()
        self.assertEqual(AgentRun.objects.count(), 1)
        with self.assertRaises(ValidationError):
            public_runtime.prepare_public(
                self.publication, self.viewer.pk, {**values, "message": "other"}
            )
        other, _, _ = public_runtime.prepare_public(self.publication, self.stranger.pk, values)
        self.assertNotEqual(other.pk, first.pk)

    def test_session_collision_does_not_share_history(self):
        _, grant, _ = self.prepared()
        with self.assertRaises(PermissionDenied):
            public_runtime.prepare_public(
                self.publication,
                self.viewer.pk,
                {"message": "other space", "sessionId": grant.session_id},
                caller_space_id=999,
            )
        with self.assertRaises(PermissionDenied):
            public_runtime.prepare_public(
                self.publication,
                self.stranger.pk,
                {"message": "steal", "sessionId": grant.session_id},
            )
        self.assertEqual(AgentRun.objects.count(), 1)
        self.assertEqual(AgentSession.objects.count(), 1)

    def test_old_run_is_fixed_and_revocation_stops_authority(self):
        share = ShareRecord.objects.create(uid=self.owner.pk, base_id=self.bot.pk, share_key="key")
        _, grant, _ = self.prepared(share_id=share.pk)
        old_id = grant.candidate_id
        self.bot.prompt = "new draft"
        self.bot.save()
        services.submit(self.scope, self.bot.pk, "MARKET")
        self.assertEqual(check_grant(grant).candidate_id, old_id)
        share.is_act = 0
        share.save()
        with self.assertRaises(PermissionDenied):
            check_grant(grant)

    def test_external_subject_never_maps_console_uid(self):
        app = App.objects.create(
            uid=self.owner.pk, app_name="app", app_id="app", app_key="key", app_secret="secret"
        )
        result = services.submit(self.scope, self.bot.pk, "API", target_id=app.app_id)
        publication = Publication.objects.get(pk=result["publicationId"])
        caller = public_runtime.external_uid("api", app.app_id, self.owner.pk)
        run, grant, _ = public_runtime.prepare_public(
            publication, caller, {"message": "hello"}, kind="api", app_id=app.app_id
        )
        self.assertNotEqual(caller, self.owner.pk)
        self.assertIsNone(memory_scope(ExecutionContext.objects.get(pk=grant.root_id), self.bot))
        self.assertEqual(run.session.uid, caller)
        with patch("astron_console.publishing.tenant.authenticate", return_value=app):
            response = self.client.post(
                "/agent/v1/chat/completions",
                json.dumps({"message": "hello"}),
                content_type="application/json",
            )
        self.assertEqual(response.status_code, 400)

    def test_api_adapter_preserves_real_failure_and_delta(self):
        run, grant, data = self.prepared()

        async def stream(*args, **kwargs):
            yield 'event: delta\ndata: {"content":"answer"}\n\n'
            yield 'event: end\ndata: {"status":"failed"}\n\n'

        async def collect():
            return [part async for part in public_runtime.api_source((run, grant, data))]

        with patch("astron_console.agents.conversations.stream_run", stream):
            output = "".join(async_to_sync(collect)())
        self.assertIn('"content": "answer"', output)
        self.assertIn('"code": 500', output)
        self.assertIn("[DONE]", output)
        self.assertEqual(PublicRunGrant.objects.count(), 1)

    @override_settings(WORKFLOW_INTERNAL_API_KEY="internal-key")
    def test_public_workflow_agent_context_freezes_versions_and_separates_history(self):
        from astron_console.agents.models import AgentState, AgentVersion
        from astron_console.workflows.lifecycle import core_payload
        from astron_console.workflows.models import Workflow
        from astron_console.workflows.protocol import starter_graph

        graph = starter_graph()
        graph["nodes"].insert(
            1,
            {
                "id": "agent::shared",
                "data": {"nodeParam": {"agentId": self.bot.pk}, "inputs": [], "outputs": []},
            },
        )
        workflow = Workflow.objects.create(
            uid=self.owner.pk,
            app_id="internal-app",
            flow_id="public-flow",
            name="shared flow",
            data=json.dumps(graph),
        )
        bot = services.bind_workflow(self.scope, workflow.pk)
        with patch("astron_console.publishing.services.validate_graph"):
            result = services.submit(self.scope, bot.pk, "MARKET")
        publication = Publication.objects.get(pk=result["publicationId"])
        run, grant, _ = public_runtime.prepare_public(publication, self.viewer.pk, {"inputs": {}})
        old_id = run.resolved_agents["agent::shared"]["versionId"]
        newer = AgentVersion.objects.create(
            agent_id=self.bot.pk,
            created_by=self.owner.pk,
            definition={**self.publication.candidate.definition, "prompt": "new"},
        )
        AgentState.objects.filter(agent_id=self.bot.pk).update(published_version_id=newer.pk)
        with patch("astron_console.agents.memory.search") as search:
            response = self.client.post(
                "/workflow/internal/agent-runtime",
                json.dumps({"runId": run.pk, "nodeId": "agent::shared", "query": "hello"}),
                content_type="application/json",
                HTTP_X_WORKFLOW_INTERNAL_KEY="internal-key",
            )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["data"]["uid"], self.viewer.pk)
        search.assert_not_called()
        self.assertEqual(run.resolved_agents["agent::shared"]["versionId"], old_id)
        self.assertEqual(core_payload(run)["chat"]["uid"], self.viewer.pk)
        from astron_console.knowledge.models import Artifact

        own_file = Artifact.objects.create(
            run_id=run.pk, uid=self.viewer.pk, file_name="private.txt"
        )
        Artifact.objects.create(run_id=run.pk, uid=self.stranger.pk, file_name="other.txt")
        Artifact.objects.create(
            run_id=run.pk, uid=self.viewer.pk, space_id=999, file_name="other-space.txt"
        )
        from astron_console.workflows.models import WorkflowRun

        child = WorkflowRun.objects.create(
            workflow_id=workflow.pk,
            uid=self.viewer.pk,
            context_id=run.context_id,
            parent_run_id=run.pk,
        )
        Artifact.objects.create(run_id=child.pk, uid=self.viewer.pk, file_name="child.txt")
        history = self.client.get(f"/published/{bot.pk}/history").json()["data"]
        self.assertEqual(
            {item["name"] for item in history[0]["files"]}, {"private.txt", "child.txt"}
        )
        self.assertEqual(
            history[0]["files"][0]["downloadUrl"],
            f"/console-api/published/workflow-artifacts/{own_file.pk}",
        )
        self.client.force_login(self.owner)
        self.assertEqual(self.client.get(f"/published/{bot.pk}/history").json()["data"], [])
        self.assertEqual(self.client.get(f"/workflow/runs/{run.pk}").status_code, 404)
        self.assertEqual(grant.root_id, run.context_id)

    @patch("astron_console.publishing.services.validate_graph")
    def test_market_workflow_continuation_only_includes_callers_completed_turn(self, _validate):
        from astron_console.workflows.management_views import create_workflow

        workflow = create_workflow(self.scope, {"name": "market conversation"})
        bot = services.bind_workflow(self.scope, workflow.pk)
        result = services.submit(self.scope, bot.pk, "MARKET")
        publication = Publication.objects.get(pk=result["publicationId"])
        payload = {"inputs": {"message": "first"}, "sessionId": "original"}
        first, _, _ = public_runtime.prepare_public(publication, self.viewer.pk, payload)
        first.status, first.output = "completed", "reply"
        first.save(update_fields=["status", "output"])

        continued, _, _ = public_runtime.prepare_public(publication, self.viewer.pk, payload)
        self.assertEqual(
            [item["content"] for item in continued.history_messages], ["first", "reply"]
        )
        other, _, _ = public_runtime.prepare_public(publication, self.stranger.pk, payload)
        self.assertEqual(other.history_messages, [])

        first.output = '{"result":"structured"}{"result":"structured"}'
        first.events = [
            {
                "workflow_step": {"node": {"id": "message::info"}},
                "choices": [{"delta": {"content": "需要保留的消息"}}],
            },
            {
                "workflow_step": {
                    "node": {
                        "id": "node-end::done",
                        "ext": {"answer_mode": 0},
                        "outputs": {"result": "structured"},
                    }
                }
            },
        ]
        first.save(update_fields=["output", "events"])

        continued.status = "paused"
        continued.events = [
            {
                "choices": [{"finish_reason": "interrupt"}],
                "event_data": {
                    "need_reply": False,
                    "value": {"content": "任选一项", "option": [{"id": "A", "text": "Option A"}]},
                },
            }
        ]
        continued.save(update_fields=["status", "events"])
        history = self.client.get(f"/published/{bot.pk}/history").json()["data"]
        self.assertIn("需要保留的消息", history[0]["answer"])
        self.assertEqual(history[0]["answer"].count('"result": "structured"'), 1)
        self.assertEqual(history[-1]["interrupt"]["options"], [{"id": "A", "text": "Option A"}])
        bad_option = self.client.post(
            f"/published/runs/{continued.pk}/resume",
            {"content": "unknown"},
            content_type="application/json",
        )
        self.assertEqual(bad_option.status_code, 400)
        with patch("astron_console.publishing.public_runtime.stream_run") as stream:
            response = self.client.post(
                f"/published/runs/{continued.pk}/resume",
                {"content": ""},
                content_type="application/json",
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            stream.call_args.kwargs, {"resume_content": "", "resume_event_type": "ignore"}
        )

    def test_api_stop_requires_original_app_and_cancels_paused_workflow(self):
        from astron_console.publishing.models import PublicationCandidate
        from astron_console.workflows.management_views import create_workflow
        from astron_console.workflows.models import WorkflowVersion
        from astron_console.workflows.protocol import starter_graph

        workflow = create_workflow(self.scope, {"name": "api paused"})
        bot = services.bind_workflow(self.scope, workflow.pk)
        app = App.objects.create(uid=self.owner.pk, app_id="api-owner", app_name="owner")
        other = App.objects.create(uid=self.owner.pk, app_id="api-other", app_name="other")
        version = WorkflowVersion.objects.create(
            flow_id=workflow.flow_id, data=json.dumps(starter_graph()), version_num="test"
        )
        candidate = PublicationCandidate.objects.create(
            bot_id=bot.pk,
            resource_kind="workflow",
            resource_id=workflow.flow_id,
            version_id=version.pk,
            definition={"graph": starter_graph(), "advancedConfig": {}},
            owner_uid=self.owner.pk,
            created_by=self.owner.pk,
        )
        publication = Publication.objects.create(
            bot_id=bot.pk, candidate=candidate, channel="API", target_id=app.app_id
        )
        channel = Publication.objects.create(bot_id=bot.pk, candidate=candidate, channel="API")
        run, grant, _ = public_runtime.prepare_public(
            publication, "api:consumer", {"inputs": {}}, kind="api", app_id=app.app_id
        )
        run.status, run.event_id = "paused", "upstream-event"
        run.save(update_fields=["status", "event_id"])
        self.client.logout()
        payload = json.dumps({"event_id": run.event_id})
        with patch("astron_console.publishing.tenant.authenticate", return_value=app):
            for endpoint in ["stop", "resume"]:
                response = self.client.post(
                    f"/workflow/v1/{endpoint}", "{}", content_type="application/json"
                )
                self.assertEqual(response.status_code, 400)
        with patch("astron_console.publishing.tenant.authenticate", return_value=other):
            response = self.client.post(
                "/workflow/v1/stop", payload, content_type="application/json"
            )
        self.assertEqual(response.status_code, 404)
        run.refresh_from_db()
        self.assertEqual(run.status, "paused")
        with patch("astron_console.publishing.tenant.authenticate", return_value=app):
            Publication.objects.filter(pk=channel.pk).update(active=False)
            response = self.client.post(
                "/workflow/v1/stop", payload, content_type="application/json"
            )
            self.assertEqual(response.status_code, 403)
            Publication.objects.filter(pk=channel.pk).update(active=True)
            response = self.client.post(
                "/workflow/v1/stop", payload, content_type="application/json"
            )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["data"]["status"], "cancelled")
        self.assertTrue(ExecutionContext.objects.get(pk=grant.root_id).cancel_requested)
        with patch("astron_console.publishing.tenant.authenticate", side_effect=PermissionDenied):
            response = self.client.post(
                "/workflow/v1/stop", payload, content_type="application/json"
            )
        self.assertEqual(response.status_code, 403)

    def test_api_stop_never_uses_browser_session_as_authority(self):
        run, _, _ = self.prepared()
        response = self.client.post(
            "/workflow/v1/stop", json.dumps({"runId": run.pk}), content_type="application/json"
        )
        self.assertEqual(response.status_code, 403)
        run.refresh_from_db()
        self.assertFalse(run.cancel_requested)

    def test_channel_snapshot_survives_republish_but_not_revocation(self):
        first = services.create_candidate(self.scope, self.bot.pk)
        publication = services.activate(first, "WECHAT", "official-account")
        self.bot.prompt = "new prompt"
        self.bot.save(update_fields=["prompt"])
        latest = services.create_candidate(self.scope, self.bot.pk)
        services.activate(latest, "WECHAT", "official-account")
        frozen = public_runtime.frozen_channel_publication(publication.pk, first.pk)
        self.assertEqual(frozen.candidate_id, first.pk)
        self.assertNotEqual(frozen.candidate.definition["prompt"], "new prompt")
        run, grant, _ = public_runtime.prepare_public(
            frozen, "wechat:consumer", {"message": "queued"}, kind="wechat"
        )
        self.assertEqual(grant.candidate_id, first.pk)
        self.assertEqual(run.version_id, first.version_id)
        Publication.objects.filter(pk=publication.pk).update(active=False)
        with self.assertRaises(PermissionDenied):
            public_runtime.frozen_channel_publication(publication.pk, first.pk)
