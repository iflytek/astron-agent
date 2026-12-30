"""File formats accepted by the input field and all its model consumers."""

from pathlib import PurePosixPath

from django.core.exceptions import PermissionDenied, ValidationError
from django.http import Http404

from astron_console.agents.definitions import resolve_version
from astron_console.agents.resource_resolution import scoped, select_model
from astron_console.resources.clients import normalize_provider
from astron_console.resources.model_trials import capabilities
from astron_console.resources.models import Model

from .protocol import iter_nodes

EXTENSIONS = {
    "image": {"jpg", "jpeg", "png", "bmp"},
    "pdf": {"pdf"},
    "doc": {"doc", "docx"},
    "ppt": {"ppt", "pptx"},
    "excel": {"xls", "xlsx", "csv"},
    "txt": {"txt"},
    "audio": {"wav", "mp3", "flac", "m4a", "aac", "ogg", "wma", "midi"},
    "video": {"mp4", "avi", "mov", "wmv", "flv", "mkv"},
    "subtitle": {"srt", "vtt", "ass", "ssa"},
}
MODEL_FORMATS = {"image": {"jpg", "jpeg", "png"}, "audio": {"wav", "mp3"}, "video": {"mp4"}}


def input_file_type(node_id, port):
    """Read the same model media bindings as Core, including legacy object ports."""
    declared = port.get("fileType")
    if not node_id.startswith(("spark-llm::", "agent::")):
        return declared
    if port.get("name") in ("SYSTEM_IMAGE", "SYSTEM_AUDIO"):
        return "image" if port["name"] == "SYSTEM_IMAGE" else "audio"
    if declared in ("image", "audio", "video"):
        return declared
    value = (port.get("schema") or {}).get("value") or {}
    source = value.get("content")
    if value.get("type") == "ref" and isinstance(source, dict) and source.get("name") == "file":
        producer = str(source.get("nodeId", "")).partition("::")[0]
        return {"image-generation": "image", "speech-generation": "audio"}.get(producer, declared)
    return declared


def model_formats(scope, node, media, fixed_agents):
    params = node["data"].get("nodeParam") or {}
    agent = node["id"].startswith("agent::")
    model_id = params.get("modelId")
    if agent:
        ref = params.get("agentId")
        version = fixed_agents.get(str(ref), {}).get("versionId")
        model_id = resolve_version(scope, ref, version)["definition"].get("modelId")
    models = scoped(
        Model.objects.filter(is_deleted=False, enable=True, operation="chat"),
        scope,
        "ModelController_list_POST",
    )
    row = select_model(models, model_id)
    provider = normalize_provider(row.provider)
    if (media == "video" and (agent or provider != "google")) or capabilities(row).get(
        media + "Input"
    ) == "unsupported":
        return set()
    return MODEL_FORMATS[media]


def input_policy(graph, scope, field, *, node_id="", fixed_agents=None):
    nodes = list(iter_nodes(graph))
    source = (
        next((n for n in nodes if n["id"] == node_id), None)
        if node_id
        else next((n for n in nodes if n["id"].startswith("node-start::")), None)
    )
    if source is None:
        raise ValidationError("工作流缺少此文件输入节点，请保存配置后重试")
    outputs = source["data"].get("inputs" if node_id else "outputs", [])
    port = next((p for p in outputs if p.get("name") == field), None)
    if port is None:
        raise ValidationError("工作流未声明此文件输入，请保存配置后重试")
    kind = input_file_type(source["id"], port)
    categories = port.get("allowedFileType", []) if kind == "file" else [kind]
    formats = set().union(*(EXTENSIONS.get(category, set()) for category in categories))
    message = ""
    for node in nodes:
        if not node["id"].startswith(("spark-llm::", "agent::")):
            continue
        for target in node["data"].get("inputs", []):
            media = input_file_type(node["id"], target)
            if media not in MODEL_FORMATS:
                continue
            if node_id:
                if node["id"] != node_id or target.get("name") != field:
                    continue
            else:
                value = (target.get("schema") or {}).get("value") or {}
                ref = value.get("content")
                if (
                    value.get("type") != "ref"
                    or not isinstance(ref, dict)
                    or ref.get("nodeId") != source["id"]
                    or ref.get("name") != field
                ):
                    continue
            label = node["data"].get("label") or node["id"].split("::")[0]
            try:
                formats &= model_formats(scope, node, media, fixed_agents or {})
            except (ValidationError, Http404, PermissionDenied):
                formats.clear()
                message = f"节点「{label}」的模型不可用，请重新选择模型"
            if not formats:
                message = (
                    message or f"输入「{field}」与节点「{label}」的模型输入不兼容，请调整连线或模型"
                )
                break
        if message:
            break
    return {
        "extensions": sorted(formats),
        "maxMiB": 3 if "image" in categories else 19,
        "error": message or ("" if formats else "该参数未配置文件类型"),
    }


def require_extension(policy, filename):
    suffix = PurePosixPath(filename).suffix.lower().lstrip(".")
    if policy["error"]:
        raise ValidationError(policy["error"])
    if suffix not in policy["extensions"]:
        raise ValidationError("此输入支持 " + "、".join(policy["extensions"]))
    return next(kind for kind, values in EXTENSIONS.items() if suffix in values)


def verify_mp4(upload):
    """Verify the ISO base media container and its video handler before forwarding it."""
    from mutagen.mp4 import AtomError, Atoms

    try:
        atoms = Atoms(upload)
        if (
            not all(tag in atoms for tag in (b"ftyp", b"mdat", b"moov"))
            or not atoms[b"mdat"].datalength
        ):
            raise ValueError
        for track in atoms[b"moov"].findall(b"trak"):
            try:
                handler = track[b"mdia", b"hdlr"]
            except KeyError:
                continue
            if handler.datalength >= 12:
                upload.seek(handler.offset + handler.length - handler.datalength + 8)
                if upload.read(4) == b"vide":
                    return
        raise ValueError
    except (OSError, ValueError, AtomError, RecursionError):
        raise ValidationError("文件内容不是有效的 MP4 视频") from None
    finally:
        upload.seek(0)
