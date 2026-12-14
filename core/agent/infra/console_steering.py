"""Read queued inputs for an independent Console Agent run."""

import os
from typing import Any, TypedDict, cast
from urllib.parse import quote, urlsplit

import httpx

from agent.infra.workflow_internal_auth import (
    WORKFLOW_INTERNAL_API_KEY_HEADER,
    optional_workflow_internal_api_key,
)

MAX_STEERING_INPUTS = 8


class SteeringInput(TypedDict):
    id: str
    message: str


async def _post(run_id: str, path: str, payload: dict[str, Any]) -> dict[str, Any]:
    base = os.getenv("CONSOLE_INTERNAL_BASE_URL", "").rstrip("/")
    parsed = urlsplit(base)
    key = optional_workflow_internal_api_key()
    if (
        not key
        or parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("Console steering is not configured")
    async with httpx.AsyncClient(timeout=5, follow_redirects=False) as client:
        response = await client.post(
            f"{base}/agents/internal/runs/{quote(run_id, safe='')}/{path}",
            headers={WORKFLOW_INTERNAL_API_KEY_HEADER: key},
            json=payload,
        )
        response.raise_for_status()
        return cast(dict[str, Any], response.json())


async def checkpoint_tool(run_id: str, **payload: Any) -> None:
    data = await _post(run_id, "tools", payload)
    if data.get("code") != 0 or (data.get("data") or {}).get("saved") is not True:
        raise ValueError("Console refused tool checkpoint")


async def read_steering(run_id: str, after: int, final: bool) -> list[SteeringInput]:
    data = await _post(run_id, "steering", {"after": after, "final": final})
    messages = (data.get("data") or {}).get("messages")
    if (
        data.get("code") != 0
        or not isinstance(messages, list)
        or after + len(messages) > MAX_STEERING_INPUTS
        or any(
            not isinstance(item, dict)
            or not isinstance(item.get("id"), str)
            or not isinstance(item.get("message"), str)
            for item in messages
        )
    ):
        raise ValueError("Invalid Console steering response")
    return cast(list[SteeringInput], messages)
