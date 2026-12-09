"""Workflow transport for the Agent service's single-completion API."""

import asyncio
import base64
import copy
import json
import math
import os
import re
from contextlib import aclosing
from typing import Any, AsyncGenerator, Literal
from urllib.parse import urlsplit

import aiohttp
import httpx
from common.otlp.trace.langfuse import (
    AGENT_TRACE_AUDIENCE,
    inject_trusted_langfuse_context,
)
from httpx_sse import aconnect_sse
from yarl import URL

from workflow.engine.entities.file import File
from workflow.engine.nodes.entities.llm_response import LLMResponse
from workflow.exception.e import CustomException
from workflow.exception.errors.err_code import CodeEnum
from workflow.extensions.otlp.log_trace.node_log import NodeLog
from workflow.extensions.otlp.trace.span import Span
from workflow.infra import console_runtime
from workflow.infra.providers.llm.chat_ai import ChatAI
from workflow.utils.credentials import credential_from_env_or_file

_UPLOAD_MEDIA_MIME = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "wav": "audio/wav",
    "mp3": "audio/mpeg",
    "mp4": "video/mp4",
}
_UPLOAD_MEDIA_LIMIT = 19 * 1024 * 1024
_HTTP_URL = re.compile(r"https?://[a-zA-Z0-9.:[\]_-]+/[a-zA-Z0-9._~:/?&=+%#@-]*")


def _request_error(message: str) -> CustomException:
    return CustomException(err_code=CodeEnum.OPEN_AI_REQUEST_ERROR, err_msg=message)


def _http_endpoint(value: str) -> str:
    parsed = urlsplit(value)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise _request_error("Model service endpoint must be an HTTP(S) URL")
    return value.rstrip("/")


def _hide_uploaded_links(text: str) -> str:
    def replace(match: re.Match[str]) -> str:
        matched = match.group()
        url = matched.rstrip(".")
        if File.is_console_input_url(url):
            return "[uploaded file]" + matched[len(url) :]
        return matched

    return _HTTP_URL.sub(replace, text)


def _prepare_message(message: dict[str, Any]) -> None:
    content_type = message.pop("content_type", "text")
    content = message["content"]
    if content_type in {"image", "audio", "video"}:
        message["content"] = [{"type": content_type, "url": content}]
    elif isinstance(content, str):
        message["content"] = _hide_uploaded_links(content)
    elif isinstance(content, list):
        for block in content:
            if (
                isinstance(block, dict)
                and block.get("type") == "text"
                and isinstance(block.get("text"), str)
            ):
                block["text"] = _hide_uploaded_links(block["text"])


def _completion_messages(messages: list, media: list) -> list[dict[str, Any]]:
    """Preserve message order and translate Workflow media to standard blocks."""
    result = copy.deepcopy(messages)
    for message in result:
        _prepare_message(message)
    if media:
        user = next((msg for msg in reversed(result) if msg["role"] == "user"), None)
        if user is None:
            raise _request_error("Multimodal inputs require a user message")
        content = user["content"]
        if isinstance(content, str):
            content = [{"type": "text", "text": content}]
        for item in media:
            if item.get("type") not in {"image", "audio", "video"}:
                raise _request_error("Invalid multimodal input")
            if "base64" in item:
                content.append(item)
            elif item.get("url"):
                content.append({"type": item["type"], "url": item["url"]})
            else:
                raise _request_error("Invalid multimodal input")
        user["content"] = content
    return result


def media_references(
    value: Any, kind: str, context: Any, *, private_only: bool = False
) -> list[dict]:
    """Normalize single and multiple typed file inputs in their original order."""
    if value in (None, ""):
        return []
    files = []
    for item in value if isinstance(value, list) else [value]:
        if isinstance(item, dict) and item.get("artifactId"):
            identity = console_runtime.validate_context(context)
            files.append(
                {
                    "type": kind,
                    "artifactId": item["artifactId"],
                    "runId": identity["run_id"],
                    "rootId": identity["root_id"],
                }
            )
            continue
        url = (item.get("url") or item.get("link")) if isinstance(item, dict) else item
        if (
            not isinstance(url, str)
            or not url
            or (private_only and not File.is_console_input_url(url))
        ):
            raise _request_error("工作流媒体输入缺少有效的文件引用")
        files.append({"type": kind, "url": url})
    return files


def inline_size(block: dict, remaining: int) -> int:
    encoded = block.get("base64")
    if (
        not isinstance(encoded, str)
        or not encoded
        or len(encoded) > 4 * ((remaining + 2) // 3)
    ):
        raise _request_error(
            "Workflow media exceed the model request limit or are empty"
        )
    try:
        size = len(base64.b64decode(encoded, validate=True))
    except ValueError:
        raise _request_error("Invalid workflow media encoding") from None
    if size > remaining:
        raise _request_error("Workflow media exceed the model request limit")
    return size


async def read_uploaded_media(
    client: aiohttp.ClientSession, url: str, remaining: int
) -> bytearray:
    data = bytearray()
    try:
        async with client.get(
            URL(url, encoded=True), allow_redirects=False
        ) as response:
            if response.status != 200:
                raise _request_error("Unable to read the uploaded workflow media")
            async for chunk in response.content.iter_chunked(65536):
                remaining -= len(chunk)
                if remaining < 0:
                    raise _request_error(
                        "Uploaded media exceed the model request limit"
                    )
                data.extend(chunk)
    except (aiohttp.ClientError, TimeoutError):
        raise _request_error("Unable to read the uploaded workflow media") from None
    if not data:
        raise _request_error("Uploaded workflow media is empty")
    return data


class AgentChatAI(ChatAI):
    """One remote inference; no provider fallback or automatic transport retry."""

    remote: bool = True
    provider: Literal["openai", "anthropic", "google"]
    node_id: str = ""

    def token_calculation(self, text: str) -> int:
        raise NotImplementedError("Token usage is supplied by the model service")

    def image_processing(self, image_path: str) -> Any:
        raise NotImplementedError("Media is passed as standard message blocks")

    async def assemble_url(self, span: Span) -> str:
        base_url = _http_endpoint(os.getenv("AGENT_BASE_URL", ""))
        return f"{base_url}/agent/v1/llm/chat/completions"

    def assemble_payload(self, message: list) -> str:
        return json.dumps(message, ensure_ascii=False)

    def decode_message(self, msg: dict) -> tuple[str | None, str, str, dict]:
        choice = msg["choices"][0]
        delta = choice.get("delta") or {}
        return (
            choice.get("finish_reason"),
            delta.get("content") or "",
            delta.get("reasoning_content") or "",
            msg.get("usage") or {},
        )

    def _headers(self) -> dict[str, str]:
        key = credential_from_env_or_file(
            "WORKFLOW_INTERNAL_API_KEY",
            "WORKFLOW_INTERNAL_API_KEY_FILE",
            min_length=32,
            placeholders=("CHANGE_ME_WORKFLOW_INTERNAL_API_KEY",),
        )
        if not key:
            raise _request_error(
                "Workflow internal API authentication is not configured"
            )
        headers = {
            "Content-Type": "application/json",
            "x-consumer-username": self.app_id,
            "X-Workflow-Internal-Key": key,
        }
        headers.update(
            inject_trusted_langfuse_context(
                method="POST", audience=AGENT_TRACE_AUDIENCE, tenant_id=self.app_id
            )
        )
        return headers

    def _request_body(
        self,
        messages: list,
        media: list,
        parameters: dict,
        timeout: float,
        flow_id: str,
        span: Span,
    ) -> dict:
        effective = {"temperature": self.temperature, "max_tokens": self.max_tokens}
        if self.provider in {"anthropic", "google"}:
            effective["top_k"] = self.top_k
        effective.update(parameters)
        return {
            "model_config": {
                "provider": self.provider,
                "domain": self.model_name,
                "api": _http_endpoint(self.model_url),
                "api_key": self.api_key,
                **({"auth_mode": "none"} if self.auth_mode == "none" else {}),
            },
            "messages": _completion_messages(messages, media),
            "parameters": effective,
            "timeout": timeout,
            "uid": self.uid,
            "stream": True,
            "meta_data": {
                "caller": "workflow-llm-node",
                "caller_sid": span.sid,
                "workflow_id": flow_id,
                "run_id": span.sid,
                "node_id": self.node_id,
            },
        }

    @staticmethod
    def _client(timeout: float) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            timeout=httpx.Timeout(timeout, connect=min(30, timeout)),
            follow_redirects=False,
        )

    @staticmethod
    def _upload_client(timeout: float) -> aiohttp.ClientSession:
        return aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=min(timeout, 10)),
            trust_env=False,
        )

    @staticmethod
    def _upload_mime_type(provider: str, url: str, kind: str) -> str:
        extension = urlsplit(url).path.rsplit(".", 1)[-1]
        mime_type = _UPLOAD_MEDIA_MIME.get(extension, "")
        if (
            not mime_type
            or kind != mime_type.split("/", 1)[0]
            or (provider == "anthropic" and kind != "image")
            or (provider == "openai" and kind == "video")
        ):
            raise _request_error(
                "Uploaded media format is unsupported by the model protocol"
            )
        if provider == "openai" and extension == "mp3":
            # Chat Completions requires format=mp3. LangChain uses the MIME subtype.
            return "audio/mp3"
        return mime_type

    @classmethod
    async def inline_uploaded_media(
        cls, media: list, timeout: float, provider: str
    ) -> list:
        if not media:
            return []

        result = []
        remaining = _UPLOAD_MEDIA_LIMIT
        async with cls._upload_client(timeout) as client:
            for item in media:
                if "artifactId" in item:
                    response = await console_runtime.request(
                        "generated-content",
                        {
                            "runId": item["runId"],
                            "rootId": item["rootId"],
                            "artifactId": item["artifactId"],
                            "maxBytes": remaining,
                        },
                    )
                    if response.get("type") != item["type"]:
                        raise _request_error("生成文件与节点输入类型不匹配")
                    item = response
                if "base64" in item:
                    remaining -= inline_size(item, remaining)
                    result.append(item)
                    continue
                url = item.get("url", "")
                if not File.is_console_input_url(url):
                    result.append(item)
                    continue
                kind = item.get("type", "")
                mime_type = cls._upload_mime_type(provider, url, kind)
                data = await read_uploaded_media(client, url, remaining)
                remaining -= len(data)
                result.append(
                    {
                        "type": kind,
                        "base64": base64.b64encode(data).decode("ascii"),
                        "mime_type": mime_type,
                    }
                )
        return result

    async def _events(
        self,
        url: str,
        headers: dict,
        body: dict,
        timeout: float,
    ) -> AsyncGenerator[LLMResponse, None]:
        terminal = None
        received_content = False
        done = False
        async with self._client(timeout) as client:
            async with aconnect_sse(
                client, "POST", url, headers=headers, json=body
            ) as events:
                events.response.raise_for_status()
                async for event in events.aiter_sse():
                    if not event.data:
                        continue
                    if event.data == "[DONE]":
                        done = True
                        break
                    frame = event.json()
                    if not isinstance(frame, dict) or frame.get("code", 0) != 0:
                        raise _request_error("Model completion failed")
                    choices = frame.get("choices")
                    if not isinstance(choices, list) or len(choices) != 1 or terminal:
                        raise _request_error("Invalid model completion stream")
                    choice = choices[0]
                    delta = choice.get("delta") or {}
                    if delta.get("tool_calls"):
                        raise _request_error("Unexpected tool call in model completion")
                    content = delta.get("content") or ""
                    reasoning = delta.get("reasoning_content") or ""
                    if not isinstance(content, str) or not isinstance(reasoning, str):
                        raise _request_error("Invalid model completion content")
                    received_content = received_content or bool(content or reasoning)
                    if choice.get("finish_reason"):
                        terminal = frame
                    else:
                        yield LLMResponse(frame)
        if not done or terminal is None or not received_content:
            raise _request_error(
                "Model completion stream ended without a complete result"
            )
        # Close the HTTP stream before the node sees the terminal frame and stops
        # consuming. Never expose a successful result for a truncated transport.
        yield LLMResponse(terminal)

    async def achat(
        self,
        flow_id: str,
        user_message: list,
        span: Span,
        extra_params: dict = {},
        timeout: float | None = None,
        search_disable: bool = True,
        event_log_node_trace: NodeLog | None = None,
        multimodal_inputs: list = [],
    ) -> AsyncGenerator[LLMResponse, None]:
        budget = float(timeout if timeout is not None else 90)
        if not math.isfinite(budget) or not 0 < budget <= 1800:
            raise _request_error(
                "Model request timeout must be between 0 and 1800 seconds"
            )
        url = await self.assemble_url(span)
        headers = self._headers()
        if event_log_node_trace:
            event_log_node_trace.append_config_data(
                {
                    "model_name": self.model_name,
                    "provider": self.provider,
                    "transport": "agent",
                    "node_id": self.node_id,
                }
            )
        try:
            async with asyncio.timeout(budget + 5):
                media = await self.inline_uploaded_media(
                    multimodal_inputs, budget, self.provider
                )
                body = self._request_body(
                    user_message, media, extra_params, budget, flow_id, span
                )
                async with aclosing(
                    self._events(url, headers, body, budget + 5)
                ) as stream:
                    async for response in stream:
                        yield response
        except CustomException:
            raise
        except httpx.HTTPStatusError as exc:
            raise _request_error(
                f"Model service request failed (HTTP {exc.response.status_code})"
            ) from None
        except (TimeoutError, httpx.TimeoutException):
            raise _request_error("Model service request timed out") from None
        except Exception:
            # Transport/validation errors can contain model keys and request data.
            raise _request_error(
                "Model service returned an invalid or interrupted response"
            ) from None
