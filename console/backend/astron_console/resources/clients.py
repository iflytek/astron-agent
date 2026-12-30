"""Calls to existing resource services. No Java or anonymous success fallback."""

import logging
from urllib.parse import quote, urlsplit, urlunsplit

import httpx
from django.conf import settings
from django.core.exceptions import ValidationError

from .common import UpstreamError, http_url

logger = logging.getLogger(__name__)

TOOL_CONNECTION_MESSAGES = {
    30203: "工具地址受网络策略限制，请检查业务网段",
    30404: "Link 无法解析工具域名，请检查容器的 DNS",
    30405: "工具拒绝访问，请检查鉴权配置",
    30406: "Link 无法连接工具，请检查服务、端口和网络路由",
    30703: "Link 无法连接 MCP 服务，请检查地址、服务状态和网络路由",
    30709: "MCP 地址受网络策略限制，请检查业务网段",
    30710: "MCP 地址被部署访问策略禁止",
    30711: "Link 无法解析 MCP 域名，请检查容器的 DNS",
    30712: "MCP 服务拒绝访问，请检查鉴权配置",
}


def call(
    setting,
    method,
    path,
    *,
    payload=None,
    params=None,
    headers=None,
    success=(0, "0"),
    failure_messages=None,
):
    base = getattr(settings, setting, "").rstrip("/")
    if not base:
        raise UpstreamError(f"{setting} 未配置")
    http_url(base)
    try:
        with httpx.Client(timeout=60, follow_redirects=False) as client:
            result = client.request(
                method, base + path, json=payload, params=params, headers=headers
            )
            result.raise_for_status()
            body = result.json()
        code = body.get("code", body.get("header", {}).get("code"))
        if code not in success:
            message = body.get("message", body.get("header", {}).get("message"))
            if isinstance(message, str) and failure_messages:
                for (failure_code, prefix), safe_message in failure_messages.items():
                    if code == failure_code and message.startswith(prefix):
                        raise UpstreamError(safe_message)
            if setting == "RESOURCE_TOOL_URL" and code in TOOL_CONNECTION_MESSAGES:
                raise UpstreamError(TOOL_CONNECTION_MESSAGES[code])
            raise UpstreamError(f"{setting} 返回失败")
        return body.get("data", body.get("payload"))
    except (httpx.HTTPError, ValueError, TypeError, AttributeError) as exc:
        logger.warning("Resource upstream %s failed (%s)", setting, type(exc).__name__)
        raise UpstreamError(f"{setting} 请求失败") from None


def normalize_provider(provider):
    provider = (provider or "openai").lower()
    if provider in {"anthropic", "google", "openai"}:
        return provider
    if provider in {"deepseek", "minimax", "zhipu", "qwen", "moonshot", "chatgpt", "doubao"}:
        return "openai"
    raise ValidationError("不支持的模型协议")


def chat_endpoint(provider, endpoint, domain):
    parts = urlsplit(http_url(endpoint))
    path = parts.path.rstrip("/")
    if provider == "google":
        path = path.split("/models/")[0].removesuffix("/v1beta")
        suffix = "/v1beta/models/" + quote(domain, safe="") + ":generateContent"
    else:
        suffix = "/v1/messages" if provider == "anthropic" else "/chat/completions"
        path = path.removesuffix(suffix)
    return urlunsplit((parts.scheme, parts.netloc, path + suffix, "", ""))
