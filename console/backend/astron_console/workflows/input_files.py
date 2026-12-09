"""Project private canvas uploads into run-scoped browser links."""

import hashlib
import json
from pathlib import PurePosixPath

from django.core.exceptions import PermissionDenied, ValidationError

from astron_console.agents.media import MEDIA_TYPES
from astron_console.publishing.public_files import (
    hide_workflow_file_references,
    is_workflow_file_reference,
    workflow_file_data,
)

from .protocol import iter_nodes


def run_input_references(run):
    if run.kind == "published":
        return
    for field, value in run.inputs.items():
        for index, ref in enumerate(value if isinstance(value, list) else [value]):
            if is_workflow_file_reference(ref):
                yield field, index, ref, hashlib.sha256(ref.encode()).hexdigest()[:32]


def input_file_data(run, ref, *, max_age=86400):
    return workflow_file_data(
        ref, ["canvas", run.workflow_id, run.uid, run.space_id], max_age=max_age
    )


def file_metadata(data):
    path = PurePosixPath(data["key"])
    return {
        "name": data.get("name") or path.name,
        "size": data.get("size"),
        "contentType": MEDIA_TYPES.get(path.suffix, "application/octet-stream"),
    }


def run_input_files(run):
    result = {}
    for field, index, ref, file_id in run_input_references(run):
        if field not in result:
            raw = run.inputs[field]
            result[field] = list(raw) if isinstance(raw, list) else [raw]
        try:
            data = input_file_data(run, ref)
            item = {
                **file_metadata(data),
                "inputFileId": file_id,
                "downloadUrl": f"/console-api/workflow/runs/{run.pk}/input-files/{file_id}",
            }
        except ValidationError:
            # Verify the signature again to retain only the original display name.
            try:
                name = file_metadata(input_file_data(run, ref, max_age=None))["name"]
            except PermissionDenied:
                name = "文件"
            item = {"name": name, "unavailable": True}
        except PermissionDenied:
            item = {"name": "文件", "unavailable": True}
        result[field][index] = item
    return result


def node_input_files(run, node_id, values, files, *, output=False):
    """Core traces redact signed URLs. Restore only ports bound to this run's uploads."""
    if not files or not isinstance(values, dict):
        return values
    if node_id.startswith("node-start::") or (run.kind == "node-debug" and not output):
        bindings = {name: name for name in files}
    elif not output or node_id.startswith("node-end::"):
        nodes = iter_nodes(run.graph)
        node = next((n for n in nodes if n.get("id") == node_id), {})
        bindings = {}
        for port in node.get("data", {}).get("inputs", []):
            value = (port.get("schema") or {}).get("value") or {}
            source = value.get("content")
            if (
                value.get("type") == "ref"
                and isinstance(source, dict)
                and str(source.get("nodeId", "")).startswith("node-start::")
            ):
                bindings[port.get("name")] = source.get("name")
    else:
        return values
    result = dict(values)
    for port, field in bindings.items():
        if port in result and field in files:
            result[port] = files[field] if isinstance(run.inputs[field], list) else files[field][0]
    return result


def display_event(run, event, files):
    if not files:
        return event
    event = hide_workflow_file_references(event)
    step = event.get("workflow_step") or {}
    node = step.get("node")
    if not isinstance(node, dict):
        return event
    shown = dict(node)
    for key in ("inputs", "outputs"):
        if key in node:
            shown[key] = node_input_files(
                run, str(node.get("id", "")), node[key], files, output=key == "outputs"
            )
    return {**event, "workflow_step": {**step, "node": shown}}


def display_node_debug(run, data, files):
    # The single-node Core API serializes its input and output fields individually.
    if not files:
        return data
    data = hide_workflow_file_references(data)
    value = data.get("input")
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except ValueError:
            return data
        return {
            **data,
            "input": json.dumps(node_input_files(run, "", parsed, files), ensure_ascii=False),
        }
    return data
