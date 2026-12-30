import json
from unittest.mock import patch

from django.core.exceptions import PermissionDenied
from django.db import connection
from django.test import Client, TransactionTestCase, override_settings

from astron_console.accounts.models import User, UserProfile
from astron_console.agents.models import Agent, AgentVersion
from astron_console.agents.resource_resolution import resolve_resources
from astron_console.resources import tavily
from astron_console.resources.common import UpstreamError
from astron_console.resources.models import (
    ConfigInfo,
    McpConfig,
    Model,
    OfficialModel,
    SandboxConfig,
    Tool,
    WorkflowScope,
)
from astron_console.spaces.models import GroupVisibility, Space, SpaceMember, SpacePermission
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.models import Workflow, WorkflowVersion

SCHEMA = {
    "openapi": "3.0.3",
    "info": {"title": "Lookup", "version": "1"},
    "servers": [{"url": "https://example.com"}],
    "paths": {
        "/lookup": {"get": {"operationId": "lookup", "responses": {"200": {"description": "OK"}}}}
    },
    "components": {
        "securitySchemes": {
            "apiKey": {
                "type": "apiKey",
                "in": "header",
                "name": "X-Key",
                "x-value": "retained-secret",
            }
        }
    },
}


@override_settings(
    RESOURCE_APP_ID="test-app",
    WORKFLOW_INTERNAL_API_KEY="internal-key",
    SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN="sandbox-key",
)
class ResourceTests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(id="legacy-owner", username="owner")
        self.other = User.objects.create_user(id="other-owner", username="other")
        for user in [self.user, self.other]:
            UserProfile.objects.create(uid=user.pk, username=user.username)
        self.client.force_login(self.user)
        self.model = Model.objects.create(
            uid=self.user.pk,
            name="Retained model",
            domain="model-v1",
            provider="openai",
            url="https://example.com/v1/chat/completions",
            api_key="retained-secret",
            enable=True,
            type=1,
        )

    def write(self, method, url, payload, **headers):
        return getattr(self.client, method)(
            url, json.dumps(payload), content_type="application/json", **headers
        )

    def test_model_masks_secret_and_preserves_identity(self):
        result = self.client.get("/api/model/detail", {"modelId": self.model.pk})
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(result.json()["data"]["uid"], "legacy-owner")
        self.assertNotIn(b"retained-secret", result.content)

    def test_model_credential_requires_resource_write_access(self):
        url = f"/api/model/{self.model.pk}/credential"
        result = self.write("post", url, {})
        self.assertEqual(result.json()["data"], {"value": "retained-secret"})
        self.assertIn("no-store", result.headers["Cache-Control"])
        self.client.force_login(self.other)
        self.assertEqual(self.write("post", url, {}).status_code, 403)

    def test_model_list_filters_before_pagination_and_retains_search(self):
        other = Model.objects.create(uid=self.user.pk, name="Retained second", type=1)
        Model.objects.create(uid=self.user.pk, name="Unmatched", type=1)
        with patch("astron_console.resources.clients.call") as upstream:
            for model_filter in (0, 1):
                found = []
                for current in (1, 2):
                    result = self.write(
                        "post",
                        "/api/model/list",
                        {
                            "type": 2,
                            "filter": model_filter,
                            "name": "Retained",
                            "page": current,
                            "pageSize": 1,
                        },
                    )
                    self.assertEqual(result.status_code, 200, result.content)
                    data = result.json()["data"]
                    self.assertEqual((data["total"], data["pages"]), (2, 2))
                    found.extend(row["id"] for row in data["records"])
                self.assertEqual(found, [other.pk, self.model.pk])
            upstream.assert_not_called()

    def test_retired_deployment_routes_are_absent(self):
        self.assertEqual(self.client.get("/api/model/local-model/list").status_code, 404)
        self.assertEqual(self.write("post", "/api/model/local-model", {}).status_code, 404)

    def test_model_list_preserves_personal_and_space_ownership(self):
        SpacePermission.objects.update_or_create(
            permission_key="ModelController_list_POST", defaults={"owner": True}
        )
        space = Space.objects.create(name="Own space", uid=self.user.pk)
        SpaceMember.objects.create(space_id=space.pk, uid=self.user.pk, role=1)
        foreign_space = Space.objects.create(name="Foreign space", uid=self.other.pk)
        shared = Model.objects.create(uid=self.other.pk, space_id=space.pk, type=1)
        Model.objects.create(uid=self.other.pk, type=1)
        Model.objects.create(uid=self.user.pk, space_id=foreign_space.pk, type=1)
        Model.objects.create(uid=self.user.pk, type=1, is_deleted=True)
        for model_filter in (0, 1):
            payload = {"type": 2, "filter": model_filter}
            for scope, expected in [(None, self.model), (space.pk, shared)]:
                headers = {} if scope is None else {"HTTP_SPACE_ID": str(scope)}
                result = self.write("post", "/api/model/list", payload, **headers)
                self.assertEqual(result.status_code, 200, result.content)
                self.assertEqual([r["id"] for r in result.json()["data"]["records"]], [expected.pk])
            result = self.write(
                "post", "/api/model/list", payload, HTTP_SPACE_ID=str(foreign_space.pk)
            )
            self.assertEqual(result.status_code, 403)

    def test_model_filter_validation_and_official_branch(self):
        for value in (-1, 2, 3, "1", None, True, 1.5, [], {}):
            with self.subTest(value=value):
                result = self.write("post", "/api/model/list", {"type": 2, "filter": value})
                self.assertEqual(result.status_code, 400, result.content)
        result = self.write("post", "/api/model/list", {"type": 2})
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(result.json()["data"]["total"], 1)
        official = OfficialModel.objects.create(name="Official", user_avatar="official-logo.svg")
        for model_filter in (0, 1, 2):
            result = self.write("post", "/api/model/list", {"type": 1, "filter": model_filter})
            self.assertEqual(result.status_code, 200, result.content)
            self.assertEqual([row["id"] for row in result.json()["data"]["records"]], [official.pk])
            self.assertEqual(result.json()["data"]["records"][0]["icon"], "official-logo.svg")

    def test_cross_personal_access_denied_before_probe(self):
        self.client.force_login(self.other)
        self.assertEqual(
            self.client.get("/api/model/detail", {"modelId": self.model.pk}).status_code, 403
        )
        with patch("astron_console.agents.copywriting.completion") as probe:
            result = self.write("post", "/api/model", {"id": self.model.pk, "modelName": "stolen"})
        self.assertEqual(result.status_code, 403)
        probe.assert_not_called()

    def test_invalid_or_unauthorized_space_never_falls_back(self):
        self.assertEqual(
            self.client.get(
                "/api/model/detail", {"modelId": self.model.pk}, HTTP_SPACE_ID="bad"
            ).status_code,
            400,
        )
        space = Space.objects.create(name="Private", uid=self.other.pk)
        self.assertEqual(
            self.write("post", "/api/model/list", {}, HTTP_SPACE_ID=str(space.pk)).status_code, 403
        )

    def test_persisted_space_role_rule_is_enforced(self):
        space = Space.objects.create(name="Team", uid=self.user.pk)
        SpaceMember.objects.create(space_id=space.pk, uid=self.user.pk, role=3)
        SpacePermission.objects.update_or_create(
            permission_key="ModelController_validateModel_POST", defaults={"member": False}
        )
        row = Model.objects.create(uid=self.other.pk, space_id=space.pk, name="Shared", enable=True)
        result = self.write("post", "/api/model", {"id": row.pk}, HTTP_SPACE_ID=str(space.pk))
        self.assertEqual(result.status_code, 403)

    def model_payload(self):
        return {
            "id": self.model.pk,
            "modelName": "Changed",
            "domain": "model-v1",
            "description": "desc",
            "endpoint": "https://example.com/v1",
            "apiKey": "********",
            "apiKeyMasked": False,
        }

    def test_save_model_does_not_trigger_inference(self):
        payload = self.model_payload()
        with patch("astron_console.agents.copywriting.completion") as completion:
            result = self.write("post", "/api/model", payload)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertIsNone(result.json()["data"]["verifiedAt"])
        self.assertEqual(result.json()["data"]["capabilities"]["textOutput"], "unknown")
        completion.assert_not_called()

    def test_trial_multiturn_media_and_config_bound_evidence(self):
        import io

        from django.core.files.uploadedfile import SimpleUploadedFile
        from django.utils import timezone
        from PIL import Image

        buffer = io.BytesIO()
        Image.new("RGB", (1, 1), (2, 3, 5)).save(buffer, "PNG")
        turns = [
            {"role": "user", "text": "describe", "fileIndexes": [0]},
            {"role": "assistant", "text": "a pixel"},
            {"role": "user", "text": "compare", "fileIndexes": [1]},
        ]

        def post():
            return self.client.post(
                "/model/chat-trial",
                {
                    "modelId": self.model.pk,
                    "messages": json.dumps(turns),
                    "files": [SimpleUploadedFile(f"{i}.png", buffer.getvalue()) for i in range(2)],
                },
            )

        async def inference(payload, **kwargs):
            self.assertEqual(payload["messages"][1], {"role": "assistant", "content": "a pixel"})
            self.assertEqual(payload["messages"][2]["content"][1]["mime_type"], "image/png")
            return "both pixels match"

        with patch("astron_console.agents.copywriting.completion", new=inference):
            result = post()
        self.assertEqual(result.status_code, 200, result.content)
        self.model.refresh_from_db()
        self.assertEqual(
            self.model.capability_evidence, {"textOutput": "supported", "imageInput": "supported"}
        )

        async def stale(payload, **kwargs):
            await Model.objects.filter(pk=self.model.pk).aupdate(
                update_time=timezone.now(), capability_evidence={}
            )
            return "stale"

        with patch("astron_console.agents.copywriting.completion", new=stale):
            self.assertEqual(post().status_code, 400)
        self.model.refresh_from_db()
        self.assertEqual(self.model.capability_evidence, {})

        from astron_console.agents.copywriting import UnsupportedInput

        with patch(
            "astron_console.agents.copywriting.completion", side_effect=UnsupportedInput("image")
        ):
            self.assertEqual(post().status_code, 400)
        self.model.refresh_from_db()
        self.assertEqual(self.model.capability_evidence, {"imageInput": "unsupported"})

    def test_model_unchanged_key_loaded_server_side(self):
        with patch(
            "astron_console.agents.copywriting.completion",
            return_value="https://example.com/v1/chat/completions",
        ) as probe:
            result = self.write("post", "/api/model", self.model_payload())
        self.assertEqual(result.status_code, 200, result.content)
        probe.assert_not_called()
        self.model.refresh_from_db()
        self.assertEqual((self.model.uid, self.model.api_key), ("legacy-owner", "retained-secret"))

    def test_change_origin_requires_fresh_key_before_probe(self):
        payload = {**self.model_payload(), "endpoint": "https://different.test/v1"}
        with patch("astron_console.agents.copywriting.completion") as probe:
            result = self.write("post", "/api/model", payload)
            self.assertEqual(result.status_code, 400, result.content)
            probe.assert_not_called()
        self.model.refresh_from_db()
        self.assertEqual(self.model.api_key, "retained-secret")

    def test_no_auth_preserves_capabilities_clears_old_key_and_defaults_name(self):
        Model.objects.filter(pk=self.model.pk).update(is_think=True, multi_mode=True)
        payload = {**self.model_payload(), "authMode": "none", "modelName": "", "apiKey": ""}
        with patch(
            "astron_console.agents.copywriting.completion", return_value=self.model.url
        ) as probe:
            result = self.write("post", "/api/model", payload)
            self.assertEqual(result.status_code, 200, result.content)
        probe.assert_not_called()
        self.model.refresh_from_db()
        self.assertTrue(self.model.credentials_ready)
        self.assertTrue(self.model.multi_mode and self.model.is_think)
        self.assertEqual((self.model.name, self.model.api_key), (self.model.domain, ""))
        self.assertEqual(result.json()["data"]["authMode"], "none")
        self.assertFalse(result.json()["data"]["apiKeyMasked"])

    def test_no_auth_rejects_other_protocols_or_supplied_key(self):
        with patch("astron_console.agents.copywriting.completion") as probe:
            for changes in (
                {"apiKey": "unused"},
                {"provider": "anthropic"},
                {"provider": "google"},
            ):
                payload = {**self.model_payload(), "authMode": "none", "apiKey": "", **changes}
                self.assertEqual(self.write("post", "/api/model", payload).status_code, 400)
            probe.assert_not_called()

    def test_official_supplier_endpoint_survives_personal_list_and_detail(self):
        endpoint = "https://api.deepseek.com/v1/chat/completions"
        payload = {
            **self.model_payload(),
            "apiKey": "new-endpoint-key",
            "apiKeyMasked": True,
            "provider": "deepseek",
            "endpoint": "https://api.deepseek.com/v1",
        }
        with patch("astron_console.agents.copywriting.completion", return_value=endpoint) as probe:
            saved = self.write("post", "/api/model", payload)
        self.assertEqual(saved.status_code, 200, saved.content)
        probe.assert_not_called()
        listing = self.write("post", "/api/model/list", {"type": 2})
        detail = self.client.get("/api/model/detail", {"modelId": self.model.pk, "llmSource": 0})
        self.assertEqual(listing.status_code, 200, listing.content)
        self.assertEqual(detail.status_code, 200, detail.content)
        for data in [
            saved.json()["data"],
            listing.json()["data"]["records"][0],
            detail.json()["data"],
        ]:
            self.assertEqual(data["llmSource"], 0)
            self.assertEqual(data["provider"], "openai")
            self.assertEqual(data["url"], endpoint)

    def test_model_delete_requires_write_verb(self):
        self.assertEqual(
            self.client.get("/api/model/delete", {"modelId": self.model.pk}).status_code, 405
        )
        self.assertEqual(
            self.client.delete(f"/api/model/delete?modelId={self.model.pk}").status_code, 200
        )
        self.model.refresh_from_db()
        self.assertTrue(self.model.is_deleted)

    def test_model_delete_preserves_agent_draft_reference(self):
        Agent.objects.create(uid=self.user.pk, model_id=self.model.pk)
        result = self.client.delete(f"/api/model/delete?modelId={self.model.pk}")
        self.assertEqual(result.status_code, 400, result.content)
        self.model.refresh_from_db()
        self.assertFalse(self.model.is_deleted)

    def test_model_delete_preserves_agent_version_after_draft_changes(self):
        agent = Agent.objects.create(uid=self.user.pk, model_id=None)
        AgentVersion.objects.create(
            agent_id=agent.pk,
            definition={"modelId": self.model.pk},
            created_by=self.user.pk,
        )
        result = self.client.delete(f"/api/model/delete?modelId={self.model.pk}")
        self.assertEqual(result.status_code, 400, result.content)
        self.model.refresh_from_db()
        self.assertFalse(self.model.is_deleted)
        Agent.objects.filter(pk=agent.pk).update(is_delete=1)
        result = self.client.delete(f"/api/model/delete?modelId={self.model.pk}")
        self.assertEqual(result.status_code, 200, result.content)

    def test_model_delete_preserves_workflow_version_after_draft_changes(self):
        workflow = Workflow.objects.create(
            uid=self.user.pk, app_id="app", flow_id="version-only-model", name="Saved", data="{}"
        )
        version = WorkflowVersion.objects.create(
            flow_id=workflow.flow_id,
            version_num="v1",
            data=json.dumps({"nodes": [{"data": {"nodeParam": {"modelId": self.model.pk}}}]}),
        )
        result = self.client.delete(f"/api/model/delete?modelId={self.model.pk}")
        self.assertEqual(result.status_code, 400, result.content)
        self.model.refresh_from_db()
        self.assertFalse(self.model.is_deleted)
        WorkflowVersion.objects.filter(pk=version.pk).update(deleted=2)
        result = self.client.delete(f"/api/model/delete?modelId={self.model.pk}")
        self.assertEqual(result.status_code, 200, result.content)

    def test_internal_brokers_require_credentials(self):
        for url in [
            "/model/internal-runtime-config?flowId=flow&modelId=1",
            "/skill-sandbox/internal-runtime-config?uid=legacy-owner",
        ]:
            result = self.client.get(url)
            self.assertEqual(result.status_code, 403)
            self.assertNotIn(b"retained-secret", result.content)

    def test_missing_workflow_returns_not_found(self):
        result = self.client.get(
            "/model/internal-runtime-config",
            {"flowId": "missing", "modelId": self.model.pk},
            HTTP_X_WORKFLOW_INTERNAL_KEY="internal-key",
        )
        self.assertEqual(result.status_code, 404)

    def test_internal_model_scope_comes_from_database(self):
        created = "workflow" not in connection.introspection.table_names()
        if created:
            with connection.schema_editor() as editor:
                editor.create_model(WorkflowScope)
        try:
            from astron_console.workflows.models import Workflow

            Workflow.objects.create(
                app_id="app",
                name="retained workflow",
                id=500,
                flow_id="flow-500",
                uid=self.other.pk,
                space_id=None,
                deleted=False,
                data="{}",
            )
            headers = {"HTTP_X_WORKFLOW_INTERNAL_KEY": "internal-key"}
            self.assertEqual(
                self.client.get(
                    "/model/internal-runtime-config",
                    {"flowId": "flow-500", "modelId": self.model.pk, "uid": self.user.pk},
                    **headers,
                ).status_code,
                404,
            )
            WorkflowScope.objects.filter(pk=500).update(uid=self.user.pk)
            result = self.client.get(
                "/model/internal-runtime-config",
                {"flowId": "flow-500", "modelId": self.model.pk},
                **headers,
            )
            self.assertEqual(result.status_code, 200, result.content)
            self.assertEqual(result.json()["data"]["apiKey"], "retained-secret")
            self.assertEqual(result.headers["Cache-Control"], "no-store")
        finally:
            if created:
                with connection.schema_editor() as editor:
                    editor.delete_model(WorkflowScope)

    def test_sandbox_secret_requires_explicit_scope(self):
        SandboxConfig.objects.create(
            uid=self.user.pk, enabled=True, api_key="sandbox-secret", api_key_domain="e2b.app"
        )
        result = self.client.get("/skill-sandbox/config")
        self.assertEqual(result.status_code, 200)
        self.assertNotIn(b"sandbox-secret", result.content)
        headers = {"HTTP_X_SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN": "sandbox-key"}
        self.assertEqual(
            self.client.get("/skill-sandbox/internal-runtime-config", {}, **headers).status_code,
            400,
        )
        result = self.client.get(
            "/skill-sandbox/internal-runtime-config", {"uid": self.user.pk}, **headers
        )
        self.assertEqual(result.json()["data"]["apiKey"], "sandbox-secret")
        self.assertEqual(
            self.client.get(
                "/skill-sandbox/internal-runtime-config", {"uid": self.other.pk}, **headers
            ).status_code,
            404,
        )

    def test_sandbox_credential_read_checks_scope_and_keeps_masked_save(self):
        personal = SandboxConfig.objects.create(
            uid=self.user.pk, api_key="personal-key", api_key_domain="e2b.app"
        )
        space = Space.objects.create(name="Shared", uid=self.other.pk)
        SpaceMember.objects.create(space_id=space.pk, uid=self.user.pk, role=3)
        SpacePermission.objects.update_or_create(
            permission_key="ToolBoxController_getDetail_GET", defaults={"member": True}
        )
        SpacePermission.objects.update_or_create(
            permission_key="ToolBoxController_updateTool_PUT", defaults={"member": False}
        )
        SandboxConfig.objects.create(uid=self.other.pk, space_id=space.pk, api_key="shared-key")
        url = "/skill-sandbox/credential"
        headers = {"HTTP_SPACE_ID": str(space.pk)}
        scope_read = self.client.get("/skill-sandbox/config", **headers)
        self.assertEqual(scope_read.json()["data"]["apiKey"], "********")
        self.assertEqual(self.write("post", url, {}, **headers).status_code, 403)
        result = self.write("post", url, {})
        self.assertEqual(result.json()["data"], {"value": "personal-key"})
        self.assertIn("no-store", result.headers["Cache-Control"])
        result = self.write(
            "put",
            "/skill-sandbox/config",
            {"apiKey": "********", "apiKeyMasked": True, "timeoutSeconds": 90},
        )
        self.assertEqual(result.json()["data"]["apiKey"], "********")
        personal.refresh_from_db()
        self.assertEqual(personal.api_key, "personal-key")

    def test_platform_credential_reveal_returns_only_allowed_field_to_admin(self):
        ConfigInfo.objects.create(
            category="PLATFORM_ACCOUNT",
            code="KNOWLEDGE_PLATFORM",
            is_valid=1,
            value=json.dumps(
                {"ragflow": {"baseUrl": "https://example.com", "apiToken": "platform-secret"}}
            ),
        )
        config = "/api/platform-account/knowledge_platform"
        url = f"{config}/credential"
        self.assertEqual(self.write("post", url, {"field": "apiToken"}).status_code, 403)
        self.user.is_superuser = True
        self.user.save(update_fields=["is_superuser"])
        self.assertNotIn(b"platform-secret", self.client.get(config).content)
        self.assertEqual(self.client.get(url, {"field": "apiToken"}).status_code, 405)
        self.assertEqual(self.write("post", url, {"field": "baseUrl"}).status_code, 400)
        result = self.write("post", url, {"field": "apiToken"})
        self.assertEqual(result.json()["data"], {"value": "platform-secret"})
        self.assertIn("no-store", result.headers["Cache-Control"])
        csrf_client = Client(enforce_csrf_checks=True)
        csrf_client.force_login(self.user)
        result = csrf_client.post(url, {"field": "apiToken"}, content_type="application/json")
        self.assertEqual(result.status_code, 403)

    def test_sandbox_connection_failure_not_success(self):
        with patch("e2b.Sandbox.create", side_effect=Exception("credential-secret")):
            result = self.write(
                "post",
                "/skill-sandbox/test",
                {"enabled": True, "apiKey": "sandbox-secret", "timeoutSeconds": 60},
            )
        self.assertEqual(result.status_code, 502, result.content)
        self.assertNotIn(b"credential-secret", result.content)
        self.assertFalse(SandboxConfig.objects.filter(uid=self.user.pk).exists())

    def test_platform_is_admin_only(self):
        ConfigInfo.objects.create(
            category="PLATFORM_ACCOUNT",
            code="AI_ABILITY_CHAT",
            value='{"apiKey":"secret"}',
            is_valid=1,
        )
        self.assertEqual(self.client.get("/api/platform-account/ai_ability_chat").status_code, 403)
        self.user.is_superuser = True
        self.user.save()
        self.client.force_login(self.user)
        result = self.client.get("/api/platform-account/ai_ability_chat")
        self.assertEqual(result.status_code, 200)
        self.assertNotIn(b'"secret"', result.content)

    @override_settings(RESOURCE_ADMIN_UID="legacy-owner")
    def test_retained_admin_uid(self):
        self.assertEqual(self.client.get("/api/platform-account/cards").status_code, 200)

    def test_tool_upstream_failure_does_not_create_local_success(self):
        with patch("astron_console.resources.clients.call", side_effect=UpstreamError("offline")):
            result = self.write(
                "post",
                "/resources/tools",
                {"name": "Lookup", "description": "Look up", "schema": SCHEMA},
            )
        self.assertEqual(result.status_code, 502)
        self.assertFalse(Tool.objects.exists())

    def test_tool_delete_preserves_new_agent_references_before_remote_delete(self):
        for source in ("draft", "version", "workflow-version"):
            with self.subTest(source=source):
                tool = Tool.objects.create(
                    user_id=self.user.pk, tool_id=f"remote-{source}", version="V1", deleted=0
                )
                # Deleting another card of the same tool also deletes this version upstream.
                selected = Tool.objects.create(
                    user_id=self.user.pk, tool_id=tool.tool_id, version="V2", deleted=0
                )
                agent = Agent.objects.create(
                    uid=self.user.pk, tools=json.dumps([tool.pk] if source == "draft" else [])
                )
                if source == "version":
                    AgentVersion.objects.create(
                        agent_id=agent.pk,
                        definition={"tools": [{"toolId": tool.tool_id, "version": "V1"}]},
                        created_by=self.user.pk,
                    )
                elif source == "workflow-version":
                    workflow = Workflow.objects.create(
                        uid=self.user.pk, app_id="app", flow_id="tool-flow", name="Saved", data="{}"
                    )
                    WorkflowVersion.objects.create(
                        flow_id=workflow.flow_id,
                        version_num="v1",
                        data=json.dumps(
                            {"nodes": [{"data": {"nodeParam": {"pluginId": tool.tool_id}}}]}
                        ),
                    )
                with patch("astron_console.resources.clients.call") as remote:
                    result = self.client.delete(f"/resources/tools/{selected.pk}")
                self.assertEqual(result.status_code, 400, result.content)
                remote.assert_not_called()
                tool.refresh_from_db()
                selected.refresh_from_db()
                self.assertFalse(tool.deleted)
                self.assertFalse(selected.deleted)

    def test_tavily_catalog_versions_resolve_only_the_selected_credential(self):
        catalog_url = "/resources/tools/catalog"
        install_url = f"{catalog_url}/{tavily.CATALOG_ID}/install"
        with patch(
            "astron_console.resources.clients.call", side_effect=UpstreamError("Link unavailable")
        ):
            response = self.client.get(catalog_url)
            self.assertEqual(response.status_code, 200, response.content)
            catalog = response.json()["data"]
        self.assertEqual([item["id"] for item in catalog], [tavily.CATALOG_ID])

        first_key, second_key = "tvly-fixture-first", "tvly-fixture-next"
        with patch("astron_console.resources.clients.call") as link:
            draft = self.write("post", install_url, {}).json()["data"]
            self.assertEqual(draft["status"], 0)
            self.assertEqual(self.write("post", install_url, {}).json()["data"]["id"], draft["id"])
            url = f"/resources/tools/{draft['id']}"
            payload = {"name": tavily.NAME, "description": tavily.DESCRIPTION}
            self.assertEqual(
                self.write("put", url, {**payload, "schema": draft["schema"]}).status_code,
                400,
            )
            schema = tavily.schema(first_key)
            schema["servers"][0]["url"] = "https://example.com"
            published = self.write("put", url, {**payload, "schema": schema})
            self.assertEqual(published.status_code, 200, published.content)
            self.assertNotIn(first_key.encode(), published.content)
            original = published.json()["data"]
            self.assertEqual(original["endPoint"], "https://api.tavily.com/search")
            self.assertEqual(original["schema"], tavily.schema("******"))
            self.assertFalse(original["marketEligible"])
            self.assertEqual(
                self.write("post", url + "/publish", {"public": True}).status_code, 400
            )
            next_version = self.write(
                "put", url, {**payload, "schema": tavily.schema(second_key)}
            ).json()["data"]
            self.assertEqual(next_version["toolId"], original["toolId"])
            self.assertNotEqual(next_version["version"], original["version"])
            self.assertEqual(
                self.write("put", url, {**payload, "schema": tavily.schema(first_key)}).status_code,
                400,
            )
            link.assert_not_called()

        scope = ResourceScope(self.user.pk, None, None)
        selection = {"toolId": original["toolId"], "version": original["version"]}
        definition = {"modelId": self.model.pk, "tools": [selection]}
        plugin = resolve_resources(scope, definition)["plugin"]
        self.assertEqual(plugin["tools"], [])
        self.assertEqual(
            plugin["tavily"],
            [{"tool_id": original["toolId"], "version": original["version"], "api_key": first_key}],
        )
        self.assertNotIn("tavily", resolve_resources(scope, {"modelId": self.model.pk})["plugin"])
        Tool.objects.filter(pk=original["id"]).update(is_public=True)
        GroupVisibility.objects.create(
            type=2, user_id=self.other.pk, relation_id=str(original["id"])
        )
        self.client.force_login(self.other)
        self.assertEqual(self.client.get(url).status_code, 403)
        self.assertEqual(
            self.write("post", url + "/debug", {"body": {"query": "news"}}).status_code, 403
        )
        unauthorized = {"tools": [selection]}
        with self.assertRaises(PermissionDenied):
            resolve_resources(ResourceScope(self.other.pk, None, None), unauthorized, runtime=False)

    def test_tavily_tool_debug_only_sends_saved_credentials_to_core_agent(self):
        draft = self.write("post", "/resources/tools/catalog/tavily.search/install", {}).json()[
            "data"
        ]
        url = f"/resources/tools/{draft['id']}"
        key = "tvly-fixture-debug"
        saved = self.write(
            "put",
            url,
            {
                "name": tavily.NAME,
                "description": tavily.DESCRIPTION,
                "schema": tavily.schema(key),
                "draft": True,
            },
        )
        self.assertEqual(saved.status_code, 200, saved.content)
        self.assertNotIn(key.encode(), self.client.get(url).content)
        params = {"query": "today's news", "topic": "news"}
        data = {"results": [{"url": "https://example.com/article"}]}
        body = {"body": params, "header": {"Authorization": "ignored"}}
        with patch(
            "astron_console.resources.clients.call", return_value={"code": 0, "data": data}
        ) as call:
            result = self.write("post", url + "/debug", body)
            self.assertEqual(result.status_code, 200, result.content)
            self.assertEqual(json.loads(result.json()["data"]["text"]["text"]), data)
            call.assert_called_once_with(
                "AGENT_URL",
                "POST",
                "/agent/v1/tools/tavily/search",
                payload={"api_key": key, "arguments": params},
                headers={"X-Workflow-Internal-Key": "internal-key"},
            )
            self.client.force_login(self.other)
            self.assertEqual(self.write("post", url + "/debug", body).status_code, 403)
            self.assertEqual(call.call_count, 1)

    def test_tool_registration_and_secret_mask(self):
        with patch(
            "astron_console.resources.clients.call",
            return_value={"tools": [{"id": "remote-id", "version": "V1.0"}]},
        ) as call:
            result = self.write(
                "post",
                "/resources/tools",
                {"name": "Lookup", "description": "Look up", "schema": SCHEMA},
            )
        self.assertEqual(result.status_code, 200, result.content)
        row = Tool.objects.get()
        self.assertEqual((row.tool_id, row.user_id), ("remote-id", self.user.pk))
        self.assertNotIn(b"retained-secret", result.content)
        self.assertEqual(
            call.call_args.args[:3], ("RESOURCE_TOOL_URL", "POST", "/api/v1/tools/versions")
        )

    def test_public_tool_debug_uses_persisted_endpoint(self):
        row = Tool.objects.create(
            user_id=self.other.pk,
            name="Official",
            tool_id="tool",
            is_public=True,
            deleted=0,
            schema=json.dumps(SCHEMA),
            end_point="https://example.com/lookup",
            method="get",
        )
        with patch("astron_console.resources.clients.call", return_value={"text": "ok"}) as call:
            result = self.write(
                "post",
                f"/resources/tools/{row.pk}/debug",
                {"server": "http://evil.local", "schema": {}, "query": {}},
            )
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(call.call_args.kwargs["payload"]["server"], "https://example.com/lookup")
        self.assertEqual(self.client.delete(f"/resources/tools/{row.pk}").status_code, 403)

    def test_mcp_masks_secrets_and_denies_foreign_delete(self):
        row = McpConfig.objects.create(
            uid=self.user.pk,
            name="MCP",
            parameters='{"token":"secret"}',
            sort_link="https://example.com/secret-link",
        )
        result = self.client.get("/resources/mcp")
        self.assertEqual(result.status_code, 200, result.content)
        self.assertNotIn(b"secret", result.content)
        self.client.force_login(self.other)
        self.assertEqual(self.client.delete(f"/resources/mcp/{row.pk}").status_code, 403)

    def test_csrf_enforced(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.user)
        self.assertEqual(
            client.post("/resources/tools", "{}", content_type="application/json").status_code, 403
        )

    def test_draft_versions_do_not_expose_other_users_drafts(self):
        own = Tool.objects.create(user_id=self.user.pk, name="Own", status=0, deleted=0)
        Tool.objects.create(user_id=self.other.pk, name="Private draft", status=0, deleted=0)
        result = self.client.get(f"/resources/tools/{own.pk}/versions")
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual([row["id"] for row in result.json()["data"]], [own.pk])

    def test_tool_schema_credentials_update_preserve_remove_and_debug(self):
        schema = json.loads(json.dumps(SCHEMA))
        schema["security"] = [{"apiKey": []}]
        row = Tool.objects.create(
            user_id=self.user.pk,
            name="Old",
            description="Old description",
            tool_id="remote-id",
            version="V1.0",
            schema=json.dumps(schema),
            auth_info=json.dumps(
                {"location": "header", "parameterName": "X-Key", "serviceToken": "stale-token"}
            ),
            end_point="https://example.com/lookup",
            method="get",
            status=1,
            deleted=0,
        )
        original_id = row.pk
        for expected, supplied in [("new-key", "new-key"), ("new-key", "******"), (None, None)]:
            if supplied is None:
                schema.pop("components")
                schema["security"] = []
            else:
                schema["components"]["securitySchemes"]["apiKey"]["x-value"] = supplied
            with patch(
                "astron_console.resources.clients.call",
                return_value={"result": "Success"},
            ):
                result = self.write(
                    "put",
                    f"/resources/tools/{row.pk}",
                    {
                        "name": "Changed",
                        "description": "Changed description",
                        "schema": schema,
                    },
                )
            self.assertEqual(result.status_code, 200, result.content)
            row = Tool.objects.get(pk=result.json()["data"]["id"])
            self.assertEqual(json.loads(row.auth_info).get("serviceToken"), expected)
            with patch("astron_console.resources.clients.call", return_value={}) as call:
                result = self.write("post", f"/resources/tools/{row.pk}/debug", {})
            self.assertEqual(result.status_code, 200, result.content)
            self.assertEqual(call.call_args.kwargs["payload"]["header"].get("X-Key"), expected)
        self.assertEqual(
            json.loads(Tool.objects.get(pk=original_id).auth_info)["serviceToken"], "stale-token"
        )

    def test_retained_auth_info_only_tool_keeps_working_and_is_editable(self):
        schema = json.loads(json.dumps(SCHEMA))
        schema.pop("components")
        row = Tool.objects.create(
            user_id=self.user.pk,
            name="Retained",
            schema=json.dumps(schema),
            auth_info=json.dumps(
                {"location": "HEADER", "parameterName": "X-Key", "serviceToken": "old-key"}
            ),
            end_point="https://example.com/lookup",
            method="get",
            status=1,
            deleted=0,
        )
        result = self.client.get(f"/resources/tools/{row.pk}")
        self.assertEqual(
            result.json()["data"]["schema"]["components"]["securitySchemes"]["X-Key"]["x-value"],
            "******",
        )
        revealed = self.write("post", f"/resources/tools/{row.pk}/credential", {"field": "X-Key"})
        self.assertEqual(revealed.json()["data"], {"value": "old-key"})
        self.assertIn("no-store", revealed.headers["Cache-Control"])
        with patch("astron_console.resources.clients.call", return_value={}) as call:
            result = self.write("post", f"/resources/tools/{row.pk}/debug", {})
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(call.call_args.kwargs["payload"]["header"]["X-Key"], "old-key")

    def test_tool_draft_credential_reveals_and_preserves_the_displayed_value(self):
        draft = json.loads(json.dumps(SCHEMA))
        draft["security"] = [{"apiKey": []}]
        draft["components"]["securitySchemes"]["apiKey"]["x-value"] = "draft-key"
        row = Tool.objects.create(
            user_id=self.user.pk,
            name="Shared tool",
            schema=json.dumps(SCHEMA),
            temporary_data=json.dumps({"schema": draft}),
            deleted=0,
            is_public=True,
        )
        url = f"/resources/tools/{row.pk}"
        detail = self.client.get(url)
        self.assertNotIn(b"draft-key", detail.content)
        self.assertEqual(
            self.write("post", f"{url}/credential", {"field": "apiKey"}).json()["data"],
            {"value": "draft-key"},
        )
        draft["components"]["securitySchemes"]["apiKey"]["x-value"] = "******"
        result = self.write(
            "put",
            url,
            {"name": "Draft", "description": "Draft", "schema": draft, "draft": True},
        )
        self.assertEqual(result.status_code, 200)
        row.refresh_from_db()
        saved = json.loads(row.temporary_data)["schema"]["components"]["securitySchemes"]
        self.assertEqual(saved["apiKey"]["x-value"], "draft-key")
        self.client.force_login(self.other)
        self.assertEqual(self.client.get(url).status_code, 200)
        self.assertEqual(
            self.write("post", f"{url}/credential", {"field": "apiKey"}).status_code, 403
        )

    def test_mcp_details_do_not_expose_upstream_bearer_url(self):
        row = McpConfig.objects.create(
            uid=self.user.pk, name="MCP", sort_link="https://example.com/secret-bearer"
        )
        upstream = {"servers": [{"server_status": 0, "server_url": row.sort_link, "tools": []}]}
        with patch("astron_console.resources.clients.call", return_value=upstream):
            result = self.client.get(f"/resources/mcp/{row.pk}")
        self.assertEqual(result.status_code, 200, result.content)
        self.assertNotIn(b"secret-bearer", result.content)


class RetainedResourceMigrationTests(TransactionTestCase):
    def test_retirement_removes_only_owned_model_records_and_unambiguous_links(self):
        from importlib import import_module

        from django.apps import apps

        from astron_console.resources.models import CustomCategoryRelation, ModelCategoryRelation
        from astron_console.spaces.models import EnterprisePermission

        keep = Model.objects.create(type=1, remark="retained note", api_key="ordinary-key")
        unique = Model.objects.create(type=2, enable=False, is_deleted=True)
        collision = Model.objects.create(type=2, enable=True)
        official = OfficialModel.objects.create(id=collision.pk, type=2)
        agent = Agent.objects.create(uid="owner", model_id=collision.pk)
        for pk in (unique.pk, collision.pk, keep.pk):
            ModelCategoryRelation.objects.create(model_id=pk, category_id=10)
            CustomCategoryRelation.objects.create(model_id=pk, custom_id=12)
        keys = ["ModelController_localModelList_GET", "ModelController_localModel_POST"]
        for table in (SpacePermission, EnterprisePermission):
            for key in keys:
                table.objects.get_or_create(permission_key=key)
        migration = import_module(
            "astron_console.resources.migrations.0004_retire_deployment_models"
        )
        for _ in range(2):
            with connection.schema_editor() as editor:
                migration.retire_deployments(apps, editor)
        self.assertFalse(Model.objects.filter(type=2).exists())
        self.assertTrue(OfficialModel.objects.filter(pk=official.pk).exists())
        keep.refresh_from_db()
        self.assertEqual((keep.remark, keep.api_key), ("retained note", "ordinary-key"))
        agent.refresh_from_db()
        self.assertEqual(agent.model_id, collision.pk)
        for table in (ModelCategoryRelation, CustomCategoryRelation):
            self.assertEqual(
                set(table.objects.values_list("model_id", flat=True)), {keep.pk, collision.pk}
            )
        for table in (SpacePermission, EnterprisePermission):
            self.assertFalse(table.objects.filter(permission_key__in=keys).exists())

    def test_missing_columns_are_added_without_losing_unmapped_legacy_data(self):
        from importlib import import_module

        from django.db.migrations.state import ModelState, ProjectState

        state = ProjectState()
        model_state = ModelState.from_model(McpConfig)
        model_state.options["db_table"] = "retained_mcp_adoption_test"
        state.add_model(model_state)
        historical = state.apps
        migration = import_module("astron_console.resources.migrations.0001_initial")
        with connection.cursor() as cursor:
            cursor.execute(
                "CREATE TABLE retained_mcp_adoption_test "
                "(id bigint PRIMARY KEY, uid varchar(128), old_extra text)"
            )
            cursor.execute(
                "INSERT INTO retained_mcp_adoption_test (id, uid, old_extra) VALUES (%s, %s, %s)",
                [812, "retained-uid", "unmapped-business-configuration"],
            )
        try:
            with connection.schema_editor() as editor:
                migration.adopt_resources(historical, editor)
            retained = historical.get_model("resources", "McpConfig")
            row = retained.objects.get(pk=812)
            self.assertEqual(row.uid, "retained-uid")
            self.assertEqual(row.name, "")
            self.assertFalse(row.is_deleted)
            self.assertIsNone(row.space_id)
            row.name = "Saved name"
            row.space_id = 91
            row.save(update_fields=["name", "space_id"])
            with connection.schema_editor() as editor:
                migration.adopt_resources(historical, editor)
            row.refresh_from_db()
            self.assertEqual((row.name, row.space_id), ("Saved name", 91))
            with connection.cursor() as cursor:
                cursor.execute("SELECT old_extra FROM retained_mcp_adoption_test WHERE id = 812")
                self.assertEqual(cursor.fetchone()[0], "unmapped-business-configuration")
        finally:
            with connection.cursor() as cursor:
                cursor.execute("DROP TABLE retained_mcp_adoption_test")

    def test_repeated_adoption_keeps_existing_ids_owners_keys_and_configs(self):
        # Exercise the migration's existing-table branch against rows populated independently.
        from importlib import import_module

        from django.apps import apps
        from django.db.migrations.state import ProjectState

        Model.objects.create(
            id=724,
            uid="old-uid",
            space_id=817,
            name="Old model",
            api_key="old-key",
            config='[{"key":"temperature"}]',
        )
        ConfigInfo.objects.create(
            id=900,
            category="PLATFORM_ACCOUNT",
            code="AI_ABILITY_CHAT",
            value='{"apiKey":"old-platform-key"}',
            is_valid=1,
        )
        Tool.objects.create(
            id=725,
            tool_id="old-core-tool",
            user_id="old-uid",
            space_id=817,
            schema=json.dumps(SCHEMA),
            auth_info='{"serviceToken":"old-token"}',
        )
        before = {
            model._meta.db_table: list(model.objects.values())
            for model in [Model, ConfigInfo, Tool]
        }
        historical = ProjectState.from_apps(apps).apps
        migration = import_module("astron_console.resources.migrations.0001_initial")
        for _ in range(2):
            with connection.schema_editor() as editor:
                migration.adopt_resources(historical, editor)
        after = {
            model._meta.db_table: list(model.objects.values())
            for model in [Model, ConfigInfo, Tool]
        }
        self.assertEqual(after, before)
