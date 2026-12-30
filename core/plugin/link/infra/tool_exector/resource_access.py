"""Request-local authorization for registered HTTP and MCP resources."""

import hashlib
import json
import os
from collections.abc import AsyncIterator
from contextvars import ContextVar
from pathlib import Path

import jwt
from fastapi import HTTPException, Request

_resources: ContextVar[frozenset[str]] = ContextVar(
    "link_resources", default=frozenset()
)


async def resource_access(request: Request) -> AsyncIterator[None]:
    token = request.headers.get("X-Astron-Link-Grant")
    resources: frozenset[str] = frozenset()
    if token:
        key = os.getenv("LINK_RESOURCE_KEY", "")
        if not key and (path := os.getenv("LINK_RESOURCE_KEY_FILE")):
            key = Path(path).read_text().strip()
        try:
            if len(key.encode()) < 32:
                raise ValueError("Missing resource key")
            claims = jwt.decode(
                token,
                key,
                algorithms=["HS256"],
                issuer="astron-console",
                audience="astron-link",
                options={"require": ["exp", "iat", "resources"]},
            )
            resources = frozenset(claims["resources"])
        except (jwt.InvalidTokenError, TypeError, ValueError):
            raise HTTPException(403, "Invalid or expired tool authorization") from None
    marker = _resources.set(resources)
    try:
        yield
    finally:
        _resources.reset(marker)


def permits(*parts: str) -> bool:
    digest = hashlib.sha256(
        json.dumps(list(parts), ensure_ascii=True).encode()
    ).hexdigest()
    return digest in _resources.get()
