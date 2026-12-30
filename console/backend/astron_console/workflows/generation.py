"""Generate private artifacts against the model fixed in a trusted workflow run."""

from django.conf import settings
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.http import Http404
from django.views.decorators.csrf import csrf_exempt

from astron_console.http import api_endpoint
from astron_console.knowledge import storage
from astron_console.knowledge.files import (
    artifact_dump,
    artifact_location,
    artifact_workflow,
    check_artifact_quota,
)
from astron_console.knowledge.models import Artifact
from astron_console.publishing.public_files import workflow_grant
from astron_console.resources import generation
from astron_console.resources.common import text

from .authorization import EXECUTE, active_scope, get_workflow
from .execution_context import checked_root, graph_nodes, spend
from .internal import authenticate
from .models import WorkflowRun


def active_run(payload, *, lock=False):
    rows = WorkflowRun.objects.select_for_update() if lock else WorkflowRun.objects
    run = rows.filter(
        pk=text(payload, "runId", required=True, limit=36),
        context_id=text(payload, "rootId", required=True, limit=36),
        status__in=("running", "resuming"),
        cancel_requested=False,
    ).first()
    if run is None:
        raise Http404
    root = checked_root(run.context_id, lock=lock)
    scope = active_scope(run.uid, run.space_id)
    workflow = get_workflow(scope, run.workflow_id, EXECUTE)
    return run, root, scope, workflow


def workflow_artifact(scope, workflow, run, node_id, record, name, body, mime):
    artifact_workflow(scope, workflow.pk, lock=True)
    check_artifact_quota(workflow.pk, len(body))
    grant = workflow_grant(run.pk)
    key = f"workflow/artifacts/{workflow.pk}/{record.pk}/{name}"
    row = Artifact.objects.create(
        uid=grant.caller_uid if grant else scope.uid,
        space_id=grant.caller_space_id if grant else scope.space_id,
        workflow_id=workflow.pk,
        run_id=run.pk,
        node_id=node_id,
        file_name=name,
        bucket_name=settings.SKILL_SANDBOX_ARTIFACT_BUCKET,
        object_key=key,
        file_size=len(body),
        content_type=mime,
        source="generation",
    )
    file = {
        "id": row.pk,
        "artifactId": row.pk,
        "name": name,
        "size": len(body),
        "contentType": mime,
        "downloadUrl": artifact_dump(row)["downloadUrl"],
    }
    generation.write_media(key, body, mime)
    return key, file


@csrf_exempt
@api_endpoint(["POST"], authenticated=False)
def generate(request):
    authenticate(request)
    payload = request.payload
    node_id = text(payload, "nodeId", required=True, limit=128)
    with transaction.atomic():
        run, root, scope, workflow = active_run(payload, lock=True)
        node = next((item for item in graph_nodes(run.graph) if item.get("id") == node_id), None)
        operation = {"image-generation": "image", "speech-generation": "speech"}.get(
            node_id.split("::")[0]
        )
        if not node or not operation:
            raise PermissionDenied
        model = generation.generation_model(
            scope, node["data"]["nodeParam"].get("modelId"), operation
        )
        job, fresh, data = generation.claim(scope, model, payload, "workflow", [run.pk, node_id])
        if not fresh:
            return generation.result(job)
        spend(root)

    def store(record, name, body, mime):
        active_run(payload, lock=True)
        return workflow_artifact(scope, workflow, run, node_id, record, name, body, mime)

    return generation.finish(job, model, data, store)


@csrf_exempt
@api_endpoint(["POST"], authenticated=False)
def content(request):
    import base64

    authenticate(request)
    run, _, _, _ = active_run(request.payload)
    row = Artifact.objects.filter(
        pk=request.payload.get("artifactId"), run_id=run.pk, deleted=False, source="generation"
    ).first()
    if not row:
        raise Http404
    limit = request.payload.get("maxBytes", 19 * 1024**2)
    if type(limit) is not int or not 0 <= limit <= 19 * 1024**2:
        raise ValidationError("文件读取上限无效")
    if row.file_size > limit:
        raise ValidationError("文件超过模型输入上限")
    bucket, key = artifact_location(row)
    data = storage.read(key, bucket, limit=limit)
    mime = "audio/mp3" if row.content_type == "audio/mpeg" else row.content_type
    return {
        "type": mime.split("/", 1)[0],
        "mime_type": mime,
        "base64": base64.b64encode(data).decode(),
    }


@csrf_exempt
@api_endpoint(["POST"], authenticated=False)
def agent_generate(request):
    from astron_console.agents.models import AgentRun
    from astron_console.publishing.runtime_authorization import grant_for_root

    from .execution_context import runtime_identity

    authenticate(request)
    values = request.payload
    context = values.get("context")
    root, scope, workflow_run, _, _ = runtime_identity(context)
    if workflow_run is not None:
        # A workflow Agent node uses its own fixed Agent version and stores the
        # output on the owning workflow run for its execution and caller.
        from astron_console.agents.definitions import resolve_version

        fixed = workflow_run.resolved_agents.get(context.get("node_id"))
        if not fixed or workflow_run.cancel_requested:
            raise PermissionDenied
        definition = resolve_version(scope, fixed["agentId"], fixed["versionId"])["definition"]
        destination = None
    else:
        run = AgentRun.objects.select_related("session").get(pk=root.agent_run_id)
        definition = run.definition
        parent_id = root.snapshots.get("superAgentParentId")
        destination = (
            AgentRun.objects.select_related("session").get(pk=parent_id) if parent_id else run
        )
    kind = values.get("operation")
    if (
        not isinstance(kind, str)
        or kind not in generation.PATHS
        or kind not in definition.get("generationModels", {})
    ):
        raise PermissionDenied
    model = generation.generation_model(scope, definition["generationModels"][kind], kind)
    with transaction.atomic():
        locked = checked_root(root.pk, lock=True)
        job, fresh, data = generation.claim(
            scope, model, values, "tool", [context.get("run_id"), context.get("node_id")]
        )
        if not fresh:
            return generation.result(job)
        spend(locked)

    def store(record, name, body, mime):
        locked = checked_root(root.pk, lock=True)
        grant = grant_for_root(locked)
        if destination is not None:
            return generation.agent_artifact(
                record,
                destination,
                name,
                body,
                mime,
                published=bool(grant),
                super_agent=bool(root.snapshots.get("superAgentParentId")),
            )
        payload = {"runId": workflow_run.pk, "rootId": root.pk}
        _, _, _, workflow = active_run(payload, lock=True)
        return workflow_artifact(
            scope, workflow, workflow_run, context["node_id"], record, name, body, mime
        )

    return generation.finish(job, model, data, store)
