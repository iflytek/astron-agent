"""Read authorized conversation attachments into bounded, provider-compatible content blocks."""

import base64
import json
import warnings
import wave
from pathlib import PurePosixPath

from django.core.exceptions import PermissionDenied, ValidationError
from django.http import Http404
from mutagen import MutagenError
from mutagen.mp3 import MPEGInfo
from PIL import Image

from astron_console.knowledge import storage
from astron_console.knowledge.clients import ResourceServiceError

MEDIA_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
}
MEDIA_LIMIT = 19 * 1024 * 1024


def verified_media_type(upload):
    suffix = PurePosixPath(upload.name).suffix.lower()
    mime = MEDIA_TYPES.get(suffix)
    if not mime:
        return None
    if upload.size > MEDIA_LIMIT:
        raise ValidationError("图片和音频总大小不能超过19 MiB")
    try:
        if mime.startswith("image/"):
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(upload, formats=("JPEG", "PNG")) as image:
                    if Image.MIME.get(image.format) != mime:
                        raise ValueError
                    image.verify()
        elif suffix == ".wav":
            with wave.open(upload, "rb") as audio:
                if not audio.getnframes() or not audio.readframes(1):
                    raise ValueError
        else:
            info = MPEGInfo(upload)
            if info.layer != 3 or info.length <= 0:
                raise ValueError
    except (
        OSError,
        EOFError,
        SyntaxError,
        ValueError,
        wave.Error,
        MutagenError,
        Image.DecompressionBombWarning,
        Image.DecompressionBombError,
    ):
        raise ValidationError("文件内容与图片或音频格式不符") from None
    finally:
        upload.seek(0)
    return mime


def media_block(provider, mime, data):
    kind = mime.split("/", 1)[0]
    if provider == "anthropic" and kind == "audio":
        raise ValidationError("该模型协议不支持音频输入，请更换模型或移除音频")
    return {
        "type": kind,
        "mime_type": "audio/mp3" if provider == "openai" and mime == "audio/mpeg" else mime,
        "base64": base64.b64encode(data).decode("ascii"),
    }


class MessageInputs:
    def __init__(self, provider="openai", capabilities=None):
        self.provider = provider
        self.remaining = MEDIA_LIMIT
        self.capabilities = capabilities or {}

    def content(self, question, uploads):
        parts = [{"type": "text", "text": question}]
        has_media = False
        for row in uploads:
            mime = MEDIA_TYPES.get(PurePosixPath(row.name).suffix.lower())
            if not mime:
                name = json.dumps(row.name, ensure_ascii=False)
                parts.append(
                    {
                        "type": "text",
                        "text": f"\n\n<用户上传文件 name={name}>\n{row.text}\n</用户上传文件>",
                    }
                )
                continue
            if mime != row.content_type:
                raise ValidationError(f"附件 {row.name} 格式无效，请重新上传")
            kind = mime.split("/", 1)[0]
            if self.capabilities.get(kind + "Input") == "unsupported":
                raise ValidationError(f"当前模型不支持附件 {row.name}，请移除附件或更换模型")
            if self.provider == "anthropic" and kind == "audio":
                raise ValidationError("该模型协议不支持音频输入，请更换模型或移除音频")
            if row.size > self.remaining:
                raise ValidationError("本次输入及会话历史的图片和音频超过19 MiB，请新建会话")
            try:
                data = storage.read(row.object_key, row.bucket, limit=row.size)
            except ResourceServiceError:
                raise ValidationError(f"附件 {row.name} 无法读取，请移除或重新上传") from None
            if len(data) != row.size or not data:
                raise ValidationError(f"附件 {row.name} 不完整，请重新上传")
            self.remaining -= len(data)
            parts.append(media_block(self.provider, mime, data))
            has_media = True
        text = "".join(part["text"] for part in parts if part["type"] == "text")
        if len(text) > 200000:
            raise ValidationError("本次输入总长度超过200000字符")
        return parts if has_media else text


def config_capabilities(scope, config):
    from astron_console.resources.model_trials import capabilities
    from astron_console.resources.models import Model

    from .definitions import resolve_version
    from .resource_resolution import scoped, select_model

    unavailable = {"imageInput": "unsupported", "audioInput": "unsupported"}
    try:
        models = scoped(
            Model.objects.filter(is_deleted=False, enable=True, operation="chat"),
            scope,
            "ModelController_list_POST",
        )
    except PermissionDenied:
        return unavailable
    states = []

    def collect(definition):
        row = select_model(models, definition.get("modelId"))
        if row.credentials_ready and row.url:
            states.append(capabilities(row))

    try:
        collect(config)
    except (Http404, PermissionDenied, ValidationError):
        return unavailable
    for member in config.get("members", []):
        if not member.get("responsibility"):
            continue
        try:
            selected = resolve_version(scope, member["agentId"])["definition"]
            if "memberAccess" in config:
                from astron_console.publishing.super_release import authorized_member

                authorized_member(
                    scope, selected, config["memberAccess"].get(str(member["agentId"]))
                )
            collect(selected)
        except (Http404, PermissionDenied, ValidationError):
            continue
    return {
        key: next(
            (
                status
                for status in ("supported", "unknown")
                if any(row[key] == status for row in states)
            ),
            "unsupported",
        )
        for key in unavailable
    }


def agent_capabilities(scope, draft, state):
    from .models import AgentVersion

    current = (
        AgentVersion.objects.filter(pk=state.current_version_id, agent_id=state.agent_id).first()
        if state and state.current_version_id
        else None
    )
    return {
        "mediaCapabilities": config_capabilities(scope, draft),
        "chatMediaCapabilities": config_capabilities(scope, current.definition) if current else {},
    }
