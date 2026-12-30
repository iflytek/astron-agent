"""Explicit chat trials and observations scoped to the model configuration tested."""

import json
import logging

import httpx
from asgiref.sync import async_to_sync
from django.core.exceptions import ValidationError
from django.db import transaction
from django.http import Http404
from django.utils import timezone

from astron_console.agents.media import MEDIA_LIMIT, media_block, verified_media_type
from astron_console.http import api_endpoint

from .clients import normalize_provider
from .common import UpstreamError, number, owned, scope_for, text, upstream_errors
from .models import Model, OfficialModel

logger = logging.getLogger(__name__)
READ = "ModelController_list_POST"
CAPABILITIES = (
    "imageInput",
    "audioInput",
    "textOutput",
    "imageOutput",
    "speechOutput",
    "reasoning",
    "reasoningSummary",
)


def capabilities(row):
    result = dict.fromkeys(CAPABILITIES, "unknown")
    if isinstance(row, OfficialModel):
        if row.is_think:
            result["reasoning"] = "supported"
        return result
    if row.operation != "chat":
        result = dict.fromkeys(CAPABILITIES, "unsupported")
        result["imageOutput" if row.operation == "image" else "speechOutput"] = (
            "supported" if row.verified_at else "unknown"
        )
        return result
    result.update(row.capability_evidence)
    result.update(imageOutput="unsupported", speechOutput="unsupported")
    if row.verified_at:
        result["textOutput"] = "supported"
    if (row.provider or "").lower() == "anthropic":
        result["audioInput"] = "unsupported"
    return result


def trial_messages(request, provider):
    values = request.payload
    uploads = request.FILES.getlist("files")
    if "messages" in values:
        try:
            turns = (
                json.loads(values["messages"])
                if isinstance(values["messages"], str)
                else values["messages"]
            )
        except ValueError:
            raise ValidationError("试用消息格式无效") from None
    else:
        uploads.extend(request.FILES.getlist("file"))
        turns = [
            {
                "role": "user",
                "text": values.get("message"),
                "fileIndexes": list(range(len(uploads))),
            }
        ]
    if not isinstance(turns, list) or not 1 <= len(turns) <= 11 or len(turns) % 2 != 1:
        raise ValidationError("试用会话最多6轮，请开始新的试用")
    if sum(upload.size for upload in uploads) > MEDIA_LIMIT:
        raise ValidationError("本次试用图片和音频合计不能超过19 MiB")
    messages = []
    observed = {"textOutput": "supported"}
    used = 0
    for pos, turn in enumerate(turns):
        role = "assistant" if pos % 2 else "user"
        if not isinstance(turn, dict) or turn.get("role") != role:
            raise ValidationError("试用消息必须交替包含用户问题及模型回复")
        value = text(turn, "text", required=True, limit=64000 if pos % 2 else 32000)
        indexes = turn.get("fileIndexes", [])
        if (
            not isinstance(indexes, list)
            or len(indexes) > 10
            or (role == "assistant" and indexes)
            or any(type(i) is not int or i >= len(uploads) for i in indexes)
            or indexes != list(range(used, used + len(indexes)))
        ):
            raise ValidationError("试用附件引用无效，请按发送顺序添加文件")
        used += len(indexes)
        parts = []
        for index in indexes:
            upload = uploads[index]
            mime = verified_media_type(upload)
            if not mime:
                raise ValidationError("模型试用支持 JPEG、PNG、MP3 和 WAV 文件")
            parts.append(media_block(provider, mime, upload.read()))
            observed["imageInput" if mime.startswith("image/") else "audioInput"] = "supported"
        messages.append(
            {"role": role, "content": [{"type": "text", "text": value}, *parts] if parts else value}
        )
    if used != len(uploads):
        raise ValidationError("存在未关联到试用消息的附件")
    return messages, observed


@api_endpoint(["POST"])
@upstream_errors
def trial(request):
    from astron_console.agents.copywriting import UnsupportedInput, completion

    values = request.payload
    source = values.get("source", "personal")
    if source == "official":
        scope_for(request, READ)
        if not OfficialModel.objects.filter(pk=number(values.get("modelId")), is_delete=0).exists():
            raise Http404
        raise ValidationError("此目录条目没有推理凭据，请先添加自己的模型连接")
    if source != "personal":
        raise ValidationError("模型来源无效")
    row, scope = owned(request, Model, values.get("modelId"), READ)
    if row.operation != "chat" or not row.enable or not row.credentials_ready or not row.url:
        raise ValidationError("请选择已启用且配置完整的对话模型")
    provider = normalize_provider(row.provider)
    messages, observed = trial_messages(request, provider)
    payload = {
        "model_config": {
            "provider": provider,
            "domain": row.domain,
            "api": row.url,
            "api_key": row.api_key or "",
            "auth_mode": row.auth_mode,
        },
        "uid": scope.uid,
        "stream": True,
        "timeout": 60,
        "meta_data": {"caller": "console-model-trial"},
        "messages": messages,
    }
    rejected = None
    answer = ""
    try:
        answer = async_to_sync(completion)(payload, max_length=64000, observed=observed)
    except UnsupportedInput as exc:
        rejected = exc.kind + "Input"
        if rejected not in observed:
            raise UpstreamError("模型试用失败，请确认服务支持当前请求") from None
        observed = {rejected: "unsupported"}
    except (httpx.HTTPError, TimeoutError, UpstreamError, ValueError, RuntimeError) as exc:
        logger.warning("Model trial failed model=%s type=%s", row.pk, type(exc).__name__)
        raise UpstreamError("模型试用失败，请检查连接、输入格式和模型可用性") from None
    with transaction.atomic():
        current = Model.objects.select_for_update().filter(pk=row.pk, is_deleted=False).first()
        if current is None:
            raise Http404
        config_fields = (
            "update_time",
            "url",
            "domain",
            "api_key",
            "auth_mode",
            "provider",
            "operation",
            "enable",
        )
        if any(getattr(current, key) != getattr(row, key) for key in config_fields):
            raise ValidationError("模型配置已更新，请重新试用")
        current.capability_evidence = {**current.capability_evidence, **observed}
        if not rejected:
            current.verified_at = timezone.now()
        current.save(update_fields=["capability_evidence", "verified_at"])
    if rejected:
        raise ValidationError("模型明确拒绝了此输入类型，可移除该附件或更换模型")
    return {"answer": answer, "capabilities": capabilities(current)}
