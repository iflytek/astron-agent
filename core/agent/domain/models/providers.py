"""Official provider integrations owned by a single Agent request."""

import asyncio
import os
import re
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

import httpx
from common.utils.model_auth import (
    AnonymousModelAuth,
    ModelAuthMode,
    validate_model_auth,
)
from langchain_core.language_models import BaseChatModel


@dataclass
class ModelHandle:
    model: BaseChatModel
    name: str
    provider: str
    http_client: httpx.AsyncClient | None = None
    async_close: Callable[[], Awaitable[None]] | None = field(default=None, repr=False)
    sync_close: Callable[[], None] | None = field(default=None, repr=False)
    _closed: bool = field(default=False, init=False, repr=False)

    async def aclose(self) -> None:
        """Close official SDK transports, including cancellation/build failure."""
        if self._closed:
            return
        self._closed = True
        try:
            if self.async_close is not None:
                await self.async_close()
        finally:
            try:
                if self.sync_close is not None:
                    self.sync_close()
            finally:
                if self.http_client is not None:
                    await self.http_client.aclose()


def _create_anthropic_model(options: dict[str, Any], endpoint: str) -> BaseChatModel:
    from langchain_anthropic import ChatAnthropic

    if "stop" in options:
        stop = options.pop("stop")
        options["stop_sequences"] = [stop] if isinstance(stop, str) else stop
    endpoint = re.sub(r"/v1/messages$", "", endpoint)
    if endpoint:
        options["base_url"] = endpoint
    # ChatAnthropic owns its pooled transports and has no per-instance
    # http_async_client constructor parameter.
    return ChatAnthropic(**options)


def _google_model_endpoint(endpoint: str) -> tuple[str, str | None]:
    endpoint_path = endpoint.partition("?")[0]
    version_match = re.search(r"/(v1(?:beta)?)(?:/|$)", endpoint_path)
    api_suffix = re.search(
        r"/v1(?:beta)?(?:/models/[^/]+)?(?::(?:stream)?[Gg]enerateContent)?$",
        endpoint_path,
    )
    if api_suffix:
        endpoint = endpoint_path[: api_suffix.start()]
    return endpoint, version_match.group(1) if version_match else None


async def create_provider_model(
    *,
    model_name: str,
    base_url: str,
    provider: str,
    api_key: str,
    http_client: httpx.AsyncClient,
    auth_mode: ModelAuthMode = "api_key",
    parameters: dict[str, Any] | None = None,
    timeout: float | None = None,
    max_retries: int = 2,
) -> ModelHandle:
    """Configure SDK adapters rather than normalizing provider HTTP/SSE by hand."""
    from langchain_google_genai import ChatGoogleGenerativeAI
    from langchain_openai import ChatOpenAI

    anonymous_sync_client = None
    try:
        normalized = provider.strip().lower() or "openai"
        validate_model_auth(auth_mode, normalized, base_url, api_key)
        timeout = timeout or int(os.getenv("DEFAULT_LLM_TIMEOUT", "90"))
        max_tokens = os.getenv("DEFAULT_LLM_MAX_TOKEN")
        options: dict[str, Any] = {
            "model": model_name,
            "api_key": api_key,
            "timeout": timeout,
            "max_retries": max_retries,
        }
        if max_tokens:
            options["max_tokens"] = int(max_tokens)
        options.update(parameters or {})
        endpoint = base_url.rstrip("/")
        if normalized == "anthropic":
            anthropic_model = _create_anthropic_model(options, endpoint)
            await http_client.aclose()
            return ModelHandle(anthropic_model, model_name, normalized)
        elif normalized == "google":
            stop = options.get("stop")
            options["stop"] = [stop] if isinstance(stop, str) else stop
            endpoint, api_version = _google_model_endpoint(endpoint)
            options.pop("timeout")
            google_model = ChatGoogleGenerativeAI(
                **options,
                vertexai=False,
                base_url=endpoint or None,
                api_version=api_version,
                timeout=timeout,
            )
            await http_client.aclose()
            assert google_model.client is not None
            return ModelHandle(
                google_model,
                model_name,
                normalized,
                async_close=google_model.client.aio.aclose,
                sync_close=google_model.client.close,
            )
        elif normalized == "openai":
            if "response_format" in options:
                options["model_kwargs"] = {
                    "response_format": options.pop("response_format")
                }
            endpoint = re.sub(r"/(?:chat/)?completions$", "", endpoint)
            if auth_mode == "none":
                # The SDK requires a non-empty constructor value. Both transports
                # explicitly discard it together with ambient credentials.
                http_client.auth = AnonymousModelAuth()
                anonymous_sync_client = httpx.Client(
                    auth=AnonymousModelAuth(), trust_env=False
                )
                options.update(
                    api_key="unused",
                    http_client=anonymous_sync_client,
                    openai_proxy=None,
                )
            model = ChatOpenAI(
                **options,
                base_url=endpoint or None,
                http_async_client=http_client,
                use_responses_api=False,
                stream_usage=True,
            )
        else:
            raise ValueError("Unsupported Agent model provider")
        return ModelHandle(
            model,
            model_name,
            normalized,
            http_client,
            sync_close=model.root_client.close,
        )
    except BaseException:
        if anonymous_sync_client is not None:
            anonymous_sync_client.close()
        await asyncio.shield(http_client.aclose())
        raise
