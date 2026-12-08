import base64
import json
from typing import Any, AsyncIterator
from unittest.mock import patch

import httpx
import pytest
from openai import AsyncOpenAI

from agent.api.v1 import model_generation as media

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/WioAAAAASUVORK5CYII="
)


def inputs(operation: str) -> media.GenerationInput:
    return media.GenerationInput.model_validate(
        {
            "operation": operation,
            "input": "test",
            "connection": {
                "provider": "openai",
                "domain": "self-hosted",
                "api": "https://models.example/custom/v1",
                "auth_mode": "none",
            },
        }
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["image", "speech"])
async def test_sdk_operation_url_anonymous_and_binary_response(operation: str) -> None:
    def provider(request: httpx.Request) -> httpx.Response:
        assert "authorization" not in request.headers
        data = json.loads(request.content)
        assert data["model"] == "self-hosted"
        if operation == "image":
            assert request.url.path == "/custom/v1/images/generations"
            assert data["prompt"] == "test"
            return httpx.Response(
                200,
                json={
                    "created": 1,
                    "data": [{"b64_json": base64.b64encode(PNG).decode()}],
                },
            )
        assert request.url.path == "/custom/v1/audio/speech"
        assert data == {
            "model": "self-hosted",
            "input": "test",
            "voice": "alloy",
            "response_format": "mp3",
        }
        return httpx.Response(200, content=b"ID3mock")

    class MockClient(httpx.AsyncClient):
        def __init__(self, **kwargs: Any) -> None:
            super().__init__(transport=httpx.MockTransport(provider), **kwargs)

    with patch.object(media.httpx, "AsyncClient", MockClient):
        response = await media.generate(inputs(operation))
    assert response.body == (PNG if operation == "image" else b"ID3mock")
    assert response.media_type == (
        "image/png" if operation == "image" else "audio/mpeg"
    )


@pytest.mark.asyncio
async def test_seedream_requests_inline_image_from_compatible_gateway() -> None:
    request = inputs("image")
    request.connection.domain = "doubao/doubao-seedream-5.0-flash"
    request.size = "1024x1024"

    def provider(http_request: httpx.Request) -> httpx.Response:
        payload = json.loads(http_request.content)
        assert payload["response_format"] == "b64_json"
        assert payload["size"] == "1024x1024"
        return httpx.Response(
            200,
            json={
                "created": 1,
                "model": request.connection.domain,
                "usage": {"generated_images": 1, "total_tokens": 64},
                "data": [{"b64_json": base64.b64encode(PNG).decode()}],
            },
        )

    async with AsyncOpenAI(
        api_key="test",
        base_url=request.connection.api,
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(provider)),
    ) as client:
        assert await media.image_bytes(client, request) == PNG


@pytest.mark.asyncio
async def test_external_image_url_never_fetched() -> None:
    upstream = httpx.MockTransport(
        lambda _: httpx.Response(
            200,
            json={"created": 1, "data": [{"url": "https://unrelated.example/file"}]},
        )
    )
    async with AsyncOpenAI(
        api_key="test",
        base_url="https://models.example/custom/v1",
        http_client=httpx.AsyncClient(transport=upstream),
    ) as client:
        with pytest.raises(ValueError, match="outside"):
            await media.image_bytes(client, inputs("image"))


@pytest.mark.asyncio
async def test_limits_and_bad_format() -> None:
    async def chunks() -> AsyncIterator[bytes]:
        yield b"123"
        yield b"45"

    with pytest.raises(ValueError, match="too large"):
        await media.bounded_bytes(chunks(), 4)
    with pytest.raises(ValueError):
        media.media_type(b"<html >Error</html>", "speech")
