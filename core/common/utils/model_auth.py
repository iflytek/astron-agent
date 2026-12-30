"""Explicitly anonymous HTTP requests for user-configured OpenAI-compatible models."""

from collections.abc import Generator
from typing import Literal, Optional
from urllib.parse import urlsplit

import httpx

ModelAuthMode = Literal["api_key", "none"]


def validate_model_auth(
    mode: Optional[ModelAuthMode], provider: str, endpoint: str, key: str
) -> None:
    if mode == "api_key" and not key.strip():
        raise ValueError("The model requires an API key")
    if mode == "none":
        url = urlsplit(endpoint)
        if (
            provider != "openai"
            or key
            or url.scheme not in {"http", "https"}
            or not url.hostname
            or url.username is not None
            or url.password is not None
            or url.query
            or url.fragment
        ):
            raise ValueError(
                "Anonymous models require an explicit OpenAI-compatible endpoint without credentials"
            )


class AnonymousModelAuth(httpx.Auth):
    """Supply just the HTTP framing for a JSON inference request.

    Official clients can merge process-wide keys, tenant identifiers and arbitrary
    custom headers even after their constructor is given a different API key.
    """

    requires_request_body = True

    def auth_flow(
        self, request: httpx.Request
    ) -> Generator[httpx.Request, httpx.Response, None]:
        framing = httpx.Request(request.method, request.url, content=request.content)
        # The OpenAI SDK also reads this response-mode flag from the sent request.
        response_mode = request.headers.get("X-Stainless-Raw-Response")
        accepted = request.headers.get("Accept")
        request.headers.clear()
        request.headers.update(framing.headers)
        request.headers["Content-Type"] = "application/json"
        request.headers["Accept"] = (
            "text/event-stream"
            if accepted == "text/event-stream"
            else "application/json"
        )
        if response_mode in ("true", "raw", "stream"):
            request.headers["X-Stainless-Raw-Response"] = response_mode
        yield request
