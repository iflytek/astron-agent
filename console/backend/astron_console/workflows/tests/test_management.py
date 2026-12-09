import importlib
import json
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path

from django.apps import apps
from django.core.exceptions import ValidationError
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import connection
from django.test import TransactionTestCase, override_settings
from django.urls import include, path
from django.utils import timezone

from astron_console.accounts.models import User, UserProfile
from astron_console.resources.models import ConfigInfo, Model
from astron_console.spaces.permissions import ResourceScope
from astron_console.workflows.automation import claim_due, claim_pending, enqueue, next_fire
from astron_console.workflows.management_views import LIST, create_workflow
from astron_console.workflows.models import (
    AutomationRun,
    AutomationTask,
    Workflow,
    WorkflowFavorite,
    WorkflowTemplate,
    WorkflowVersion,
)
from astron_console.workflows.protocol import normalize_graph, starter_graph, to_protocol
from astron_console.workflows.templates import export_yaml, parse_yaml

urlpatterns = [path("", include("astron_console.workflows.management_urls"))]


@override_settings(ROOT_URLCONF=__name__)
class ManagementTests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(id="retained-uid", username="owner")
        UserProfile.objects.create(uid=self.user.pk, username="owner")
        self.other = User.objects.create_user(id="other-uid", username="other")
        UserProfile.objects.create(uid=self.other.pk, username="other")
        self.client.force_login(self.user)
        self.scope = ResourceScope(self.user.pk, None, None)
        self.workflow = create_workflow(self.scope, {"name": "workflow"})

    def write(self, method, url, payload):
        return getattr(self.client, method)(
            url, json.dumps(payload), content_type="application/json"
        )

    def test_favorites_are_idempotent_persistent_and_user_scoped(self):
        url = f"/workflow/{self.workflow.pk}/favorite"
        for _ in range(2):
            response = self.write("post", url, {"favorite": True})
            self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(WorkflowFavorite.objects.filter(workflow_id=self.workflow.pk).count(), 1)
        listing = self.client.get("/workflow/list", {"favorite": "true"}).json()["data"]
        self.assertEqual(listing["totalCount"], 1)
        self.assertTrue(listing["pageData"][0]["favorite"])
        self.client.force_login(self.other)
        self.assertEqual(self.write("post", url, {"favorite": True}).status_code, 403)
        self.assertEqual(
            self.client.get("/workflow/list", {"favorite": "true"}).json()["data"]["totalCount"], 0
        )
        self.client.force_login(self.user)
        self.assertEqual(self.write("post", url, {"favorite": False}).status_code, 200)
        self.assertFalse(WorkflowFavorite.objects.exists())
        self.assertFalse(
            self.client.get("/workflow/list").json()["data"]["pageData"][0]["favorite"]
        )
        self.assertEqual(self.write("post", url, {"favorite": "false"}).status_code, 400)
        self.workflow.deleted = True
        self.workflow.save()
        self.assertEqual(self.write("post", url, {"favorite": True}).status_code, 404)

    def test_favorite_respects_space_scope_and_read_permission(self):
        from astron_console.spaces.models import Space, SpaceMember, SpacePermission
        from astron_console.workflows.authorization import READ

        space = Space.objects.create(uid=self.user.pk, name="catalog")
        SpaceMember.objects.create(uid=self.other.pk, space_id=space.pk, role=3)
        SpaceMember.objects.create(uid=self.user.pk, space_id=space.pk, role=1)
        SpacePermission.objects.update_or_create(permission_key=READ, defaults={"member": True})
        SpacePermission.objects.update_or_create(permission_key=LIST, defaults={"member": True})
        self.workflow.space_id = space.pk
        self.workflow.save()
        self.client.force_login(self.other)
        url = f"/workflow/{self.workflow.pk}/favorite"
        self.assertEqual(self.write("post", url, {"favorite": True}).status_code, 403)
        response = self.client.post(
            url,
            json.dumps({"favorite": True}),
            content_type="application/json",
            HTTP_SPACE_ID=str(space.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            self.client.get("/workflow/list", {"favorite": "true"}).json()["data"]["totalCount"], 0
        )
        rows = self.client.get(
            "/workflow/list", {"favorite": "true"}, HTTP_SPACE_ID=str(space.pk)
        ).json()["data"]
        self.assertEqual(rows["totalCount"], 1)
        self.assertTrue(rows["pageData"][0]["favorite"])
        self.client.force_login(self.user)
        rows = self.client.get("/workflow/list", HTTP_SPACE_ID=str(space.pk)).json()["data"][
            "pageData"
        ]
        self.assertFalse(rows[0]["favorite"])

    def test_category_save_and_filter_include_uncategorized(self):
        response = self.write("put", "/workflow", {"id": self.workflow.pk, "category": 7})
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["data"]["category"], 7)
        create_workflow(self.scope, {"name": "uncategorized"})
        for category, expected_name in [(7, "workflow"), ("uncategorized", "uncategorized")]:
            rows = self.client.get("/workflow/list", {"category": category}).json()["data"]
            self.assertEqual(rows["totalCount"], 1)
            self.assertEqual(rows["pageData"][0]["name"], expected_name)

    def test_publication_and_pending_approval_versions_cannot_be_deleted(self):
        from astron_console.publishing.models import Approval, Publication, PublicationCandidate

        for pending in (False, True):
            with self.subTest(pending=pending):
                version = WorkflowVersion.objects.create(
                    flow_id=self.workflow.flow_id,
                    version_num=f"protected-{pending}",
                    data=self.workflow.data,
                )
                candidate = PublicationCandidate.objects.create(
                    bot_id=1,
                    resource_kind="workflow",
                    resource_id=self.workflow.flow_id,
                    version_id=version.pk,
                    definition={"graph": json.loads(version.data)},
                    owner_uid=self.user.pk,
                    created_by=self.user.pk,
                )
                if pending:
                    Approval.objects.create(
                        resource_id="1",
                        publish_type="MARKET",
                        target_hash="pending",
                        requester_uid=self.user.pk,
                        candidate=candidate,
                    )
                else:
                    Publication.objects.create(bot_id=1, channel="MARKET", candidate=candidate)
                response = self.write("delete", "/workflow/version", {"id": version.pk})
                self.assertEqual(response.status_code, 400, response.content)
                version.refresh_from_db()
                self.assertEqual(version.is_deleted, 0)
        unused = WorkflowVersion.objects.create(
            flow_id=self.workflow.flow_id,
            version_num="unused",
            data=self.workflow.data,
        )
        self.assertEqual(
            self.write("delete", "/workflow/version", {"id": unused.pk}).status_code, 200
        )

    def test_blank_creation_has_no_edges_but_clone_and_template_keep_them(self):
        graph = json.loads(self.workflow.data)
        self.assertEqual(len(graph["nodes"]), 2)
        self.assertEqual(graph["edges"], [])
        graph["edges"] = [
            {
                "id": "existing-link",
                "source": graph["nodes"][0]["id"],
                "target": graph["nodes"][1]["id"],
            }
        ]
        saved = self.write("put", "/workflow", {"id": self.workflow.pk, "data": graph})
        self.assertEqual(saved.status_code, 200, saved.content)
        cloned = self.client.get(f"/workflow/clone?id={self.workflow.pk}")
        self.assertEqual(cloned.status_code, 200, cloned.content)
        self.assertEqual(json.loads(cloned.json()["data"]["data"])["edges"], graph["edges"])
        exported = self.write(
            "post", "/workflow/bot/exportTemplate", {"workflowId": self.workflow.pk}
        )
        self.assertEqual(exported.status_code, 200, exported.content)
        created = self.write(
            "post",
            "/workflow/bot/createFromTemplate",
            {
                "templateId": exported.json()["data"]["id"],
            },
        )
        self.assertEqual(created.status_code, 200, created.content)
        self.assertEqual(json.loads(created.json()["data"]["data"])["edges"], graph["edges"])

    def test_crud_versions_restore_keep_identity_and_old_snapshot(self):
        result = self.client.get(f"/workflow?id={self.workflow.pk}")
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(result.json()["data"]["uid"], "retained-uid")
        created = self.write("post", "/workflow/version", {"flowId": self.workflow.flow_id})
        self.assertEqual(created.status_code, 200, created.content)
        version = WorkflowVersion.objects.get(pk=created.json()["data"]["id"])
        self.assertEqual(created.json()["data"]["currentVersionId"], version.pk)
        old = version.data
        graph = json.loads(self.workflow.data)
        graph["nodes"][0]["data"]["label"] = "new"
        self.assertEqual(
            self.write("put", "/workflow", {"id": self.workflow.pk, "data": graph}).status_code, 200
        )
        changed = self.write("post", "/workflow/version", {"flowId": self.workflow.flow_id})
        self.assertNotEqual(changed.json()["data"]["currentVersionId"], version.pk)
        result = self.write(
            "put", "/workflow/version", {"flowId": self.workflow.flow_id, "versionId": version.pk}
        )
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(result.json()["data"]["currentVersionId"], version.pk)
        self.assertEqual(
            self.write("delete", "/workflow/version", {"id": version.pk}).status_code, 400
        )
        self.assertEqual(
            self.write("post", "/workflow/version/restore", {"id": version.pk}).status_code, 200
        )
        self.workflow.refresh_from_db()
        self.assertEqual(json.loads(self.workflow.data), json.loads(old))
        version.data = "{}"
        with self.assertRaises(ValidationError):
            version.save()
        self.client.delete(f"/workflow?id={self.workflow.pk}")
        self.assertTrue(Workflow.objects.get(pk=self.workflow.pk).deleted)
        self.assertEqual(WorkflowVersion.objects.get(pk=version.pk).data, old)

    def test_other_owner_cannot_read_clone_restore_export_or_import_identity(self):
        version = WorkflowVersion.objects.create(
            flow_id=self.workflow.flow_id, version_num="v1", data=self.workflow.data
        )
        self.client.force_login(self.other)
        for url in [
            f"/workflow?id={self.workflow.pk}",
            f"/workflow/clone?id={self.workflow.pk}",
            f"/workflow/export/{self.workflow.pk}",
        ]:
            self.assertEqual(self.client.get(url).status_code, 403, url)
        self.assertEqual(
            self.write("post", "/workflow/version/restore", {"id": version.pk}).status_code, 403
        )
        result = self.write(
            "post", "/workflow", {"name": "new", "uid": self.user.pk, "spaceId": 999}
        )
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(result.json()["data"]["uid"], self.other.pk)
        self.assertIsNone(result.json()["data"]["spaceId"])

    def test_legacy_null_fields_clone_and_canvas_picker_pagination(self):
        self.workflow.edge_type = None
        self.workflow.avatar_icon = None
        self.workflow.save()
        result = self.client.get(f"/workflow/clone?id={self.workflow.pk}")
        self.assertEqual(result.status_code, 200, result.content)
        self.workflow.published_data = self.workflow.data
        self.workflow.save()
        self.assertEqual(self.client.get("/workflow/list?status=1").json()["data"]["pageData"], [])
        version = WorkflowVersion.objects.create(
            flow_id=self.workflow.flow_id, version_num="v1", data=self.workflow.data
        )
        self.workflow.current_version_id = version.pk
        self.workflow.save(update_fields=["current_version_id"])
        result = self.client.get("/workflow/list?current=1&pageSize=999&status=1")
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual([r["id"] for r in result.json()["data"]["pageData"]], [self.workflow.pk])
        result = self.client.get(
            f"/workflow/list?pageSize=999&status=1&flowId={self.workflow.flow_id}"
        )
        self.assertEqual(result.json()["data"]["pageData"], [])

    def test_canvas_nullable_metadata_and_color_round_trip(self):
        self.workflow.avatar_icon = "retained-icon"
        self.workflow.avatar_color = "#123456"
        self.workflow.description = "retained description"
        self.workflow.category = 7
        self.workflow.save()
        response = self.write(
            "put",
            "/workflow",
            {
                "id": self.workflow.pk,
                "name": "renamed",
                "avatarIcon": None,
                "avatarColor": None,
                "description": None,
                "edgeType": None,
                "category": None,
            },
        )
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()["data"]
        self.assertEqual(
            (data["name"], data["avatarIcon"], data["avatarColor"]),
            ("renamed", "retained-icon", "#123456"),
        )
        self.assertEqual(data["description"], "retained description")
        self.assertEqual(data["category"], 7)
        response = self.write(
            "put",
            "/workflow",
            {
                "id": self.workflow.pk,
                "avatarIcon": "",
                "color": "#abcdef",
                "category": "",
            },
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.workflow.refresh_from_db()
        self.assertEqual((self.workflow.avatar_icon, self.workflow.avatar_color), ("", "#abcdef"))
        self.assertIsNone(self.workflow.category)
        response = self.write(
            "put",
            "/workflow",
            {
                "id": self.workflow.pk,
                "color": "ignored",
                "avatarColor": "canonical",
            },
        )
        self.assertEqual(response.json()["data"]["avatarColor"], "canonical")
        self.assertEqual(
            self.write(
                "put",
                "/workflow",
                {
                    "id": self.workflow.pk,
                    "name": None,
                },
            ).status_code,
            400,
        )

    def test_advanced_config_patches_preserve_siblings_arrays_and_explicit_clears(self):
        patches = [
            {
                "textToSpeech": {"enabled": False, "vcn_cn": "saved-voice"},
                "prologue": {"enabled": True, "inputExample": ["first", "second"]},
                "chatBackground": {"enabled": True, "info": {"name": "bg", "url": "old"}},
                "future": {"keep": 1},
            },
            {"prologue": {"prologueText": "welcome"}},
            {"textToSpeech": {"enabled": True}},
            {"prologue": {"inputExample": ["replacement"]}},
            {"prologue": {"prologueText": ""}, "chatBackground": {"info": None}},
            {},
        ]
        for patch in patches:
            response = self.write(
                "put",
                "/workflow",
                {
                    "id": self.workflow.pk,
                    "advancedConfig": patch,
                },
            )
            self.assertEqual(response.status_code, 200, response.content)
        expected = {
            "textToSpeech": {"enabled": True, "vcn_cn": "saved-voice"},
            "prologue": {"enabled": True, "inputExample": ["replacement"], "prologueText": ""},
            "chatBackground": {"enabled": True, "info": None},
            "future": {"keep": 1},
        }
        response = self.client.get(f"/workflow?id={self.workflow.pk}")
        self.assertEqual(response.json()["data"]["advancedConfig"], expected)
        cloned = self.client.get(f"/workflow/clone?id={self.workflow.pk}")
        self.assertEqual(cloned.json()["data"]["advancedConfig"], expected)
        created = self.write("post", "/workflow/version", {"flowId": self.workflow.flow_id})
        self.assertEqual(created.status_code, 200, created.content)
        version = WorkflowVersion.objects.get(pk=created.json()["data"]["id"])
        self.assertEqual(json.loads(version.advanced_config), expected)

    def test_plain_start_output_does_not_become_a_file_parameter(self):
        protocol = to_protocol(starter_graph(), self.workflow, self.scope)
        output = protocol["data"]["nodes"][0]["data"]["outputs"][0]
        self.assertNotIn("fileType", output)

    def test_export_omits_runtime_secrets_and_yaml_rejects_aliases_and_objects(self):
        graph = json.loads(self.workflow.data)
        graph["nodes"][0]["data"]["nodeParam"] = {
            "apiKey": "secret",
            "console_context": {"uid": "forged"},
        }
        self.workflow.data = json.dumps(graph)
        self.workflow.save()
        result = export_yaml(self.workflow)
        self.assertNotIn("secret", result)
        self.assertNotIn("forged", result)
        self.assertEqual(parse_yaml(result)["flowMeta"]["name"], "workflow")
        with self.assertRaises(ValidationError):
            parse_yaml("flowMeta: &x {name: hi}\nflowData: *x")
        with self.assertRaises(ValidationError):
            parse_yaml("!!python/object/apply:os.system ['echo unsafe']")
        self.workflow.refresh_from_db()
        self.assertIn("secret", self.workflow.data)

    def test_documented_dsl_imports_and_exports_without_losing_the_graph(self):
        skill = Path(__file__).resolve().parents[5] / "docs/skills/astron-workflow-dsl/SKILL.md"
        examples = re.findall(r"^```yaml\n(flowMeta:\n.*?)^```$", skill.read_text(), re.M | re.S)
        self.assertTrue(examples, "The offline authoring skill must contain a complete example")
        for source in examples:
            with self.subTest(source=source[:80]):
                original = parse_yaml(source)
                upload = SimpleUploadedFile("example.yaml", source.encode(), "application/yaml")
                response = self.client.post("/workflow/import", {"file": upload})
                self.assertEqual(response.status_code, 200, response.content)
                row = response.json()["data"]
                self.assertFalse(row["report"]["hasUnresolvedDependencies"])
                exported = self.client.get(f"/workflow/export/{row['id']}")
                self.assertEqual(exported.status_code, 200, exported.content)
                copy = parse_yaml(exported.content)
                self.assertEqual(copy["flowData"], original["flowData"])
                self.assertEqual(
                    copy["flowMeta"]["advancedConfig"], original["flowMeta"]["advancedConfig"]
                )

    def test_templates_snapshot_and_scope(self):
        exported = self.write(
            "post", "/workflow/bot/exportTemplate", {"workflowId": self.workflow.pk}
        )
        self.assertEqual(exported.status_code, 200, exported.content)
        tid = exported.json()["data"]["id"]
        self.assertIsInstance(tid, str)
        large_id = 2083099577214906371
        WorkflowTemplate.objects.filter(pk=tid).update(id=large_id)
        listed = self.client.post(
            "/workflow/bot/templateList", "{}", content_type="application/json"
        )
        tid = listed.json()["data"][0]["templateId"]
        self.assertEqual(tid, str(large_id))
        self.workflow.deleted = True
        self.workflow.save()
        cloned = self.write("post", "/workflow/bot/createFromTemplate", {"templateId": tid})
        self.assertEqual(cloned.status_code, 200, cloned.content)
        self.assertNotEqual(cloned.json()["data"]["id"], self.workflow.pk)
        self.client.force_login(self.other)
        self.assertEqual(
            self.write("post", "/workflow/bot/createFromTemplate", {"templateId": tid}).status_code,
            403,
        )

    def test_graph_mapping_retains_branch_retry_and_variable_shapes(self):
        graph = starter_graph()
        graph["edges"] = [
            {
                "id": "branch-link",
                "source": graph["nodes"][0]["id"],
                "target": graph["nodes"][1]["id"],
                "sourceHandle": "branch_one_of::yes",
            }
        ]
        graph["nodes"][1]["data"]["retryConfig"] = {"customOutput": '{"output":"fallback"}'}
        protocol = to_protocol(graph, self.workflow, self.scope)
        self.assertEqual(
            protocol["data"]["edges"][0]["sourceHandle"], "intent_chain|branch_one_of::yes"
        )
        self.assertEqual(
            protocol["data"]["nodes"][1]["data"]["retryConfig"]["customOutput"],
            {"output": "fallback"},
        )
        self.assertEqual(
            protocol["data"]["nodes"][1]["data"]["inputs"][0]["schema"]["value"]["content"][
                "nodeId"
            ],
            graph["nodes"][0]["id"],
        )
        graph["edges"][0]["target"] = "not-present"
        with self.assertRaises(ValidationError):
            normalize_graph(graph)

    @override_settings(ROOT_URLCONF="astron_console.workflows.urls")
    def test_knowledge_pro_rejects_anonymous_models_at_selection_and_execution(self):
        from astron_console.workflows.protocol import authorized_params

        model = Model.objects.create(
            uid=self.user.pk,
            name="private",
            url="http://model.internal/v1",
            domain="private",
            provider="openai",
            auth_mode="none",
            enable=True,
        )
        for kind, selectable in [("knowledge-pro-base", False), ("spark-llm", True)]:
            response = self.client.get("/workflow/models", {"nodeType": kind})
            self.assertEqual(response.status_code, 200)
            groups = response.json()["data"]["workflow"]
            ids = {item["id"] for group in groups for item in group["modelList"]}
            self.assertEqual(model.pk in ids, selectable)
        node = {"id": "knowledge-pro-base::1", "data": {"nodeParam": {"modelId": model.pk}}}
        with self.assertRaisesMessage(ValidationError, "知识库 Pro 节点需要带凭据的模型"):
            authorized_params(node, self.workflow, self.scope)

    def test_model_node_authorizes_actual_caller(self):
        model = Model.objects.create(
            uid=self.other.pk,
            name="secret",
            url="https://model.example/v1",
            api_key="secret",
            domain="model",
            provider="openai",
            enable=True,
        )
        graph = starter_graph()
        graph["nodes"][1]["id"] = "spark-llm::model"
        graph["nodes"][1]["data"]["nodeParam"] = {"modelId": model.pk}
        graph["edges"] = [
            {
                "id": "model-link",
                "source": graph["nodes"][0]["id"],
                "target": "spark-llm::model",
            }
        ]
        from django.core.exceptions import PermissionDenied

        with self.assertRaises(PermissionDenied):
            to_protocol(graph, self.workflow, self.scope)

    def test_cron_seconds_timezone_and_durable_nonoverlapping_claim(self):
        base = datetime(2026, 11, 5, 0, 0, tzinfo=UTC)
        self.assertEqual(
            next_fire("0 30 9 * * ?", "Asia/Shanghai", base).isoformat(),
            "2026-11-05T09:30:00+08:00",
        )
        task = AutomationTask.objects.create(
            task_name="scheduled",
            uid=self.user.pk,
            flow_id=self.workflow.flow_id,
            version="v1",
            cron_expression="0 * * * * ?",
            timezone="Asia/Shanghai",
            next_fire_time=timezone.now() - timedelta(minutes=1),
            input_params='{"query":"old"}',
        )
        self.assertEqual(claim_due(), 1)
        self.assertEqual(claim_due(), 0)
        record = AutomationRun.objects.get(task_id=task.pk)
        self.assertIsNone(record.version)
        task.version = "v2"
        task.save()
        self.assertIsNone(AutomationRun.objects.get(pk=record.pk).version)
        with self.assertRaises(ValidationError):
            enqueue(task, "MANUAL", timezone.now())
        self.assertEqual(claim_pending(), record.pk)
        self.assertIsNone(claim_pending())

    def test_adoption_preserves_unknown_columns_and_old_graph(self):
        migration = importlib.import_module("astron_console.workflows.migrations.0001_initial")
        with connection.cursor() as cursor:
            cursor.execute("ALTER TABLE workflow ADD COLUMN retained_external TEXT")
            cursor.execute(
                "UPDATE workflow SET retained_external = %s WHERE id = %s",
                ["untouched", self.workflow.pk],
            )
        try:
            with connection.schema_editor() as editor:
                migration.adopt_workflows(apps, editor)
                migration.adopt_workflows(apps, editor)
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT retained_external, data, uid FROM workflow WHERE id = %s",
                    [self.workflow.pk],
                )
                value = cursor.fetchone()
            self.assertEqual(value, ("untouched", self.workflow.data, self.user.pk))
        finally:
            with connection.cursor() as cursor:
                cursor.execute("ALTER TABLE workflow DROP COLUMN retained_external")

    def test_node_defaults_do_not_overwrite_customized_or_disabled(self):
        migration = importlib.import_module(
            "astron_console.workflows.migrations.0002_node_defaults"
        )
        ConfigInfo.objects.filter(category="WORKFLOW_NODE_TEMPLATE").delete()
        row = ConfigInfo.objects.create(
            category="WORKFLOW_NODE_TEMPLATE",
            code="1,2",
            name="custom",
            value='{"idType":"agent","mine":true}',
            is_valid=0,
        )
        with connection.schema_editor() as editor:
            migration.defaults(apps, editor)
            migration.defaults(apps, editor)
        row.refresh_from_db()
        self.assertEqual(row.value, '{"idType":"agent","mine":true}')
        self.assertEqual(row.is_valid, 0)
        self.assertEqual(
            sum(
                json.loads(x.value).get("idType") == "agent"
                for x in ConfigInfo.objects.filter(category="WORKFLOW_NODE_TEMPLATE")
            ),
            1,
        )

    def test_mcp_read_save_preserves_hidden_old_binding_and_explicit_clear(self):
        graph = json.loads(self.workflow.data)
        graph["nodes"][0]["data"]["nodeParam"]["plugin"] = {
            "mcpServerUrls": ["https://mcp.example?token=secret"]
        }
        self.workflow.data = json.dumps(graph)
        self.workflow.save()
        response = self.client.get(f"/workflow?id={self.workflow.pk}")
        self.assertNotIn(b"token=secret", response.content)
        public = json.loads(response.json()["data"]["data"])
        self.assertEqual(public["nodes"][0]["data"]["nodeParam"]["plugin"]["configuredMcpCount"], 1)
        self.assertEqual(
            self.write("put", "/workflow", {"id": self.workflow.pk, "data": public}).status_code,
            200,
        )
        self.workflow.refresh_from_db()
        self.assertIn("token=secret", self.workflow.data)
        public["nodes"][0]["data"]["nodeParam"]["plugin"]["mcpServerIds"] = []
        self.write("put", "/workflow", {"id": self.workflow.pk, "data": public})
        self.workflow.refresh_from_db()
        self.assertNotIn("token=secret", self.workflow.data)

    def test_protocol_cannot_spoof_execution_identity(self):
        graph = starter_graph()
        graph["nodes"][0]["data"]["nodeParam"] = {
            "uid": "other-uid",
            "appId": "other-app",
            "executionUid": "other-uid",
            "executionSpaceId": 888,
        }
        params = to_protocol(graph, self.workflow, self.scope)["data"]["nodes"][0]["data"][
            "nodeParam"
        ]
        self.assertEqual(params["uid"], self.user.pk)
        self.assertEqual(params["appId"], self.workflow.app_id)
        self.assertEqual(params["executionUid"], self.user.pk)
        self.assertIsNone(params["executionSpaceId"])

    def test_inputs_are_selected_from_task_version(self):
        WorkflowVersion.objects.create(
            flow_id=self.workflow.flow_id, version_num="v1", data=self.workflow.data
        )
        graph = json.loads(self.workflow.data)
        graph["nodes"][0]["data"]["outputs"][0]["name"] = "draft_only"
        self.workflow.data = json.dumps(graph)
        self.workflow.save()
        response = self.client.get(
            "/workflow/get-inputs-info", {"flowId": self.workflow.flow_id, "version": "v1"}
        )
        self.assertEqual(response.json()["data"][0]["name"], "AGENT_USER_INPUT")
        self.assertEqual(
            self.client.get(
                "/workflow/get-inputs-info", {"flowId": self.workflow.flow_id, "version": "missing"}
            ).status_code,
            404,
        )
