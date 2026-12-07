"""Authorize registered destinations for one tool execution."""

import hashlib
import json
import os
import time
from pathlib import Path

import jwt


def grant(resources):
    """Keep URLs and credentials out of the signed routing metadata."""
    if not resources:
        return ""
    key = os.environ.get("LINK_RESOURCE_KEY")
    if not key and (path := os.environ.get("LINK_RESOURCE_KEY_FILE")):
        key = Path(path).read_text().strip()
    if not key:
        return ""
    if len(key.encode()) < 32:
        raise ValueError("LINK_RESOURCE_KEY requires at least 32 bytes")
    digests = {
        hashlib.sha256(json.dumps(list(parts), ensure_ascii=True).encode()).hexdigest()
        for parts in resources
    }
    now = int(time.time())
    return jwt.encode(
        {
            "iss": "astron-console",
            "aud": "astron-link",
            "iat": now,
            "exp": now + 1800,
            "resources": sorted(digests),
        },
        key,
        algorithm="HS256",
    )


def link_request_options(resources):
    value = grant(resources)
    return {"headers": {"X-Astron-Link-Grant": value}} if value else {}
