"""Generate an image or speech with an explicitly selected OpenAI-compatible model."""

import base64
import logging
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx
from common.utils.model_auth import AnonymousModelAuth
from fastapi import APIRouter, Depends, HTTPException, Response
from openai import APIError, APIStatusError, AsyncOpenAI
from openai.types import Image
from pydantic import BaseModel, ConfigDict, Field

from agent.api.schemas.llm_completion_inputs import CompletionModelConfig
from agent.infra.workflow_internal_auth import require_workflow_internal_api_key

router = APIRouter(dependencies=[Depends(require_workflow_internal_api_key)])
logger = logging.getLogger(__name__)
MAX_MEDIA_BYTES = 20 * 1024 * 1024


class GenerationInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    connection: CompletionModelConfig
    operation: Literal["image", "speech"]
    input: str = Field(min_length=1, max_length=16000)
    voice: str = Field(default="alloy", min_length=1, max_length=128)
    format: Literal["mp3", "wav"] = "mp3"
    size: str | None = Field(default=None, max_length=32)


async def bounded_bytes(chunks: Any, limit: int) -> bytes:
    data = bytearray()
    async for chunk in chunks:
        if len(chunk) + len(data) > limit:
            raise ValueError("Generated file is too large")
        data.extend(chunk)
    return bytes(data)


class GeneratedImages(BaseModel):
    # Compatible gateways report usage and image dimensions in their own formats.
    # Only the official image payload is needed to archive the result.
    data: list[Image] = Field(min_length=1, max_length=1)


async def image_bytes(client: AsyncOpenAI, inputs: GenerationInput) -> bytes:
    config = inputs.connection
    options: dict[str, Any] = {"model": config.domain, "prompt": inputs.input, "n": 1}
    if inputs.size:
        options["size"] = inputs.size
    model_name = config.domain.rsplit("/", 1)[-1].lower()
    if model_name.startswith(("dall-e", "doubao-seedream-", "seedream-")):
        options["response_format"] = "b64_json"
    async with client.images.with_streaming_response.generate(**options) as response:
        data = await bounded_bytes(
            response.iter_bytes(), 4 * MAX_MEDIA_BYTES // 3 + 65536
        )
    item = GeneratedImages.model_validate_json(data).data[0]
    if item.b64_json:
        image = base64.b64decode(item.b64_json, validate=True)
        if len(image) > MAX_MEDIA_BYTES:
            raise ValueError("Generated image is too large")
        return image
    # An external URL in a model response does not grant network access. Fetch
    # only from the explicitly configured origin, with a fresh anonymous client.
    source = urlsplit(config.api)
    url = urlsplit(item.url or "")
    if (
        url.scheme != source.scheme
        or url.netloc != source.netloc
        or url.username is not None
        or url.password is not None
        or url.fragment
    ):
        raise ValueError("Image URL is outside the configured origin")
    try:
        async with httpx.AsyncClient(
            timeout=30, follow_redirects=False, trust_env=False
        ) as files:
            async with files.stream("GET", item.url or "") as result_file:
                result_file.raise_for_status()
                return await bounded_bytes(result_file.aiter_bytes(), MAX_MEDIA_BYTES)
    except httpx.HTTPError:
        raise ValueError("Generated image could not be retrieved") from None


def media_type(data: bytes, operation: str) -> str:
    if operation == "image":
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            return "image/png"
        if data.startswith(b"\xff\xd8\xff"):
            return "image/jpeg"
        if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
            return "image/webp"
    elif data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        return "audio/wav"
    elif data.startswith(b"ID3") or (
        len(data) >= 2 and data[0] == 255 and data[1] & 224 == 224
    ):
        return "audio/mpeg"
    raise ValueError("Unexpected generated file format")


@router.post("/models/generate", response_model=None)  # type: ignore[misc]
async def generate(inputs: GenerationInput) -> Response:
    config = inputs.connection
    if config.provider != "openai":
        raise HTTPException(422, "生成模型需要 OpenAI 兼容协议")
    anonymous = config.auth_mode == "none"
    try:
        async with httpx.AsyncClient(
            auth=AnonymousModelAuth() if anonymous else None,
            timeout=180,
            trust_env=not anonymous,
            follow_redirects=False,
        ) as transport:
            async with AsyncOpenAI(
                api_key="unused" if anonymous else config.api_key,
                base_url=config.api,
                http_client=transport,
                timeout=180,
                max_retries=0,
            ) as client:
                if inputs.operation == "image":
                    data = await image_bytes(client, inputs)
                else:
                    async with client.audio.speech.with_streaming_response.create(
                        model=config.domain,
                        input=inputs.input,
                        voice=inputs.voice,
                        response_format=inputs.format,
                    ) as speech:
                        data = await bounded_bytes(speech.iter_bytes(), MAX_MEDIA_BYTES)
        return Response(data, media_type=media_type(data, inputs.operation))
    except APIStatusError as exc:
        logger.warning(
            "Generation provider rejected operation=%s status=%s",
            inputs.operation,
            exc.status_code,
        )
        raise HTTPException(
            422 if exc.status_code < 500 else 502, "模型服务未能完成请求"
        ) from None
    except ValueError as exc:
        logger.warning("Unreadable generation output error=%s", type(exc).__name__)
        raise HTTPException(424, "模型返回的媒体无法读取") from None
    except (APIError, httpx.HTTPError) as exc:
        logger.warning(
            "Model generation failed operation=%s error=%s",
            inputs.operation,
            type(exc).__name__,
        )
        raise HTTPException(502, "模型生成或读取产物失败，请检查服务和参数") from None
