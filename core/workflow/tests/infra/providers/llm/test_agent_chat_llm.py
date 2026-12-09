"""The real HTTP/SSE transport against a controlled streaming HTTP server."""

import asyncio
import json
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any, Literal, Protocol
from unittest.mock import Mock

import httpx
import pytest
from yarl import URL

from workflow.engine.nodes.entities.llm_response import LLMResponse
from workflow.engine.nodes.llm.spark_llm_node import SparkLLMNode
from workflow.exception.e import CustomException
from workflow.infra.providers.llm.agent_chat_llm import AgentChatAI


class BytesStream(httpx.AsyncByteStream):
    def __init__(self, data: bytes, *, block: bool = False) -> None:
        self.data = data
        self.block = block
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        # Split across UTF-8 characters, JSON tokens and SSE frame boundaries.
        for offset in range(0, len(self.data), 7):
            yield self.data[offset : offset + 7]
        if self.block:
            await asyncio.Event().wait()

    async def aclose(self) -> None:
        self.closed = True


def frame(content: str = "", finish: str | None = None, **extra: object) -> str:
    return (
        "data: "
        + json.dumps(
            {
                "code": 0,
                "choices": [{"delta": {"content": content}, "finish_reason": finish}],
                **extra,
            },
            ensure_ascii=False,
        )
        + "\r\n\r\n"
    )


def adapter(
    provider: Literal["openai", "anthropic", "google"] = "openai",
) -> AgentChatAI:
    return AgentChatAI(
        provider=provider,
        model_url="https://model.example/v1/chat/completions",
        model_name="any-user-configured-name",
        temperature=0.3,
        app_id="tenant-1",
        api_key="model-secret",
        api_secret="",
        max_tokens=200,
        top_k=4,
        uid="user-1",
        node_id="spark-llm::node-1",
    )


class ConfigureTransport(Protocol):
    """Configure a response body with optional HTTP status and blocking."""

    def __call__(
        self, data: str, status: int = 200, block: bool = False
    ) -> BytesStream:
        """Install and return the controlled response stream."""
        ...


TransportFixture = tuple[ConfigureTransport, list[httpx.Request], list[BytesStream]]


@pytest.fixture
def transport(monkeypatch: pytest.MonkeyPatch) -> TransportFixture:
    monkeypatch.setenv("WORKFLOW_INTERNAL_API_KEY", "i" * 48)
    monkeypatch.delenv("WORKFLOW_INTERNAL_API_KEY_FILE", raising=False)
    monkeypatch.setenv("AGENT_BASE_URL", "http://agent.example")
    requests: list[httpx.Request] = []
    streams: list[BytesStream] = []

    def configure(data: str, status: int = 200, block: bool = False) -> BytesStream:
        stream = BytesStream(data.encode(), block=block)
        streams.append(stream)

        async def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(
                status, headers={"content-type": "text/event-stream"}, stream=stream
            )

        monkeypatch.setattr(
            AgentChatAI,
            "_client",
            staticmethod(
                lambda timeout: httpx.AsyncClient(
                    transport=httpx.MockTransport(handler)
                )
            ),
        )
        return stream

    return configure, requests, streams


def responses(client: AgentChatAI, **kwargs: Any) -> AsyncGenerator[LLMResponse, None]:
    return client.achat(
        "flow-1",
        [
            {"role": "system", "content": "system instruction"},
            {"role": "user", "content": "hello"},
        ],
        Mock(sid="run-1"),
        **kwargs,
    )


@pytest.mark.asyncio
async def test_complete_stream_preserves_parameters_usage_and_closes_before_terminal(
    transport: TransportFixture,
) -> None:
    configure, requests, _ = transport
    usage = {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}
    stream = configure(
        ": heartbeat\r\n\r\n"
        + frame("你好")
        + frame(finish="stop", usage=usage)
        + "data: [DONE]\r\n\r\n"
    )
    results = []
    async for response in responses(
        adapter(), extra_params={"temperature": 0, "max_tokens": 42}
    ):
        results.append(response.msg)
        if response.msg["choices"][0]["finish_reason"]:
            assert stream.closed
    assert results[0]["choices"][0]["delta"]["content"] == "你好"
    assert results[-1]["usage"] == usage
    request = requests[0]
    assert str(request.url) == "http://agent.example/agent/v1/llm/chat/completions"
    assert request.headers["X-Workflow-Internal-Key"] == "i" * 48
    assert request.headers["x-consumer-username"] == "tenant-1"
    body = json.loads(request.content)
    assert body["model_config"]["provider"] == "openai"
    assert body["model_config"]["api_key"] == "model-secret"
    assert body["parameters"] == {"temperature": 0, "max_tokens": 42}
    assert body["messages"][0]["role"] == "system"
    assert body["meta_data"]["node_id"] == "spark-llm::node-1"
    assert len(requests) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "provider,kind,extension,mime_type",
    [
        ("openai", "image", "png", "image/png"),
        ("anthropic", "image", "jpg", "image/jpeg"),
        ("openai", "audio", "mp3", "audio/mp3"),
        ("google", "video", "mp4", "video/mp4"),
    ],
)
async def test_private_workflow_media_reaches_provider_as_inline_content(
    transport: TransportFixture,
    monkeypatch: pytest.MonkeyPatch,
    provider: Literal["openai", "anthropic", "google"],
    kind: str,
    extension: str,
    mime_type: str,
) -> None:
    configure, requests, _ = transport
    configure(frame("answer") + frame(finish="stop") + "data: [DONE]\n\n")
    monkeypatch.setenv("OSS_ENDPOINT", "http://minio:9000")
    private_url = (
        f"http://minio:9000/console/published-workflow-inputs/{'a' * 32}/input.{extension}"
        "?X-Amz-Signature=private"
    )
    downloads: list[str] = []

    async def chunks(_size: int) -> AsyncIterator[bytes]:
        yield b"sample"

    @asynccontextmanager
    async def download(
        url: URL, *, allow_redirects: bool
    ) -> AsyncIterator[SimpleNamespace]:
        assert not allow_redirects
        downloads.append(str(url))
        yield SimpleNamespace(status=200, content=SimpleNamespace(iter_chunked=chunks))

    @asynccontextmanager
    async def upload_client(_timeout: float) -> AsyncIterator[SimpleNamespace]:
        yield SimpleNamespace(get=download)

    monkeypatch.setattr(
        AgentChatAI,
        "_upload_client",
        staticmethod(upload_client),
    )
    external_url = "https://example.com/image.png"
    media = [{"type": kind, "url": private_url}, {"type": "image", "url": external_url}]
    assert [
        item
        async for item in adapter(provider).achat(
            "flow-1",
            [
                {"role": "system", "content": f"Inspect ({private_url})"},
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": f"Compare {private_url} and {external_url}",
                        },
                    ],
                },
            ],
            Mock(sid="run-1"),
            multimodal_inputs=media,
        )
    ]
    assert downloads == [private_url]
    request = json.loads(requests[0].content)
    assert request["messages"][0]["content"] == "Inspect ([uploaded file])"
    assert request["messages"][-1]["content"] == [
        {"type": "text", "text": f"Compare [uploaded file] and {external_url}"},
        {"type": kind, "base64": "c2FtcGxl", "mime_type": mime_type},
        {"type": "image", "url": external_url},
    ]
    assert b"X-Amz-Signature" not in requests[0].content


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data",
    [
        "data: [DONE]\n\n",
        frame("partial"),
        frame("partial") + "data: [DONE]\n\n",
        frame("partial") + frame(finish="stop"),
        frame(finish="stop") + "data: [DONE]\n\n",
        frame("partial") + 'data: {"code": 1, "message": "model-secret"}\n\n',
        frame("partial") + "data: invalid-json\n\n",
        frame("answer")
        + frame(finish="stop")
        + frame("unexpected")
        + "data: [DONE]\n\n",
    ],
)
async def test_failed_or_incomplete_stream_never_yields_success(
    transport: TransportFixture, data: str
) -> None:
    configure, requests, _ = transport
    stream = configure(data)
    output = []
    with pytest.raises(CustomException) as error:
        async for response in responses(adapter()):
            output.append(response.msg)
    assert "model-secret" not in str(error.value)
    assert not any(item["choices"][0]["finish_reason"] for item in output)
    assert stream.closed
    assert len(requests) == 1


@pytest.mark.asyncio
async def test_http_failure_does_not_expose_body_or_retry(
    transport: TransportFixture,
) -> None:
    configure, requests, _ = transport
    stream = configure("model-secret", status=401)
    with pytest.raises(CustomException, match="HTTP 401"):
        _ = [item async for item in responses(adapter())]
    assert stream.closed
    assert len(requests) == 1


@pytest.mark.asyncio
async def test_cancel_closes_active_connection(transport: TransportFixture) -> None:
    configure, _, _ = transport
    stream = configure(frame("partial"), block=True)
    iterator = responses(adapter())
    assert (await anext(iterator)).msg["choices"][0]["delta"]["content"] == "partial"
    pending = asyncio.create_task(anext(iterator))
    await asyncio.sleep(0)
    pending.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pending
    await iterator.aclose()
    assert stream.closed


@pytest.mark.asyncio
async def test_consumer_close_releases_connection(transport: TransportFixture) -> None:
    configure, _, _ = transport
    stream = configure(frame("partial"), block=True)
    iterator = responses(adapter())
    await anext(iterator)
    await iterator.aclose()
    assert stream.closed


@pytest.mark.asyncio
async def test_missing_internal_key_stops_before_network(
    transport: TransportFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, requests, _ = transport
    monkeypatch.delenv("WORKFLOW_INTERNAL_API_KEY")
    with pytest.raises(CustomException, match="authentication"):
        _ = [item async for item in responses(adapter())]
    assert not requests


def test_media_history_and_current_inputs_preserve_order_without_mutation() -> None:
    messages = [
        {"role": "user", "content": "https://example/image", "content_type": "image"},
        {"role": "user", "content": "describe"},
    ]
    body = adapter("google")._request_body(
        messages,
        [{"type": "video", "url": "https://example/video"}],
        {},
        90,
        "f",
        Mock(sid="r"),
    )
    assert body["messages"][0]["content"] == [
        {"type": "image", "url": "https://example/image"}
    ]
    assert body["messages"][1]["content"] == [
        {"type": "text", "text": "describe"},
        {"type": "video", "url": "https://example/video"},
    ]
    assert messages[0]["content_type"] == "image"
    assert body["parameters"]["top_k"] == 4


def test_model_node_always_uses_agent_transport() -> None:
    node = SparkLLMNode(
        input_identifier=[],
        output_identifier=["answer"],
        domain="arbitrary-model",
        appId="app",
        source="openai",
        url="https://model.example/v1",
        apiKey="key",
    )
    client = node._get_chat_ai("user")
    assert isinstance(client, AgentChatAI)
    assert client.remote
    assert client.model_name == "arbitrary-model"


@pytest.mark.asyncio
@pytest.mark.parametrize("generated_first", [True, False])
@pytest.mark.parametrize("extra", [0, 1])
async def test_uploaded_list_and_generated_audio_share_budget(
    monkeypatch: pytest.MonkeyPatch,
    generated_first: bool,
    extra: int,
) -> None:
    from workflow.infra.providers.llm import agent_chat_llm as llm

    monkeypatch.setenv("OSS_ENDPOINT", "http://minio:9000")
    limit = llm._UPLOAD_MEDIA_LIMIT
    private = f"http://minio:9000/console/published-workflow-inputs/{'a' * 32}/input.wav?X-Amz-Signature=test"
    total = limit - 3 + extra

    @asynccontextmanager
    async def download(
        url: URL, *, allow_redirects: bool
    ) -> AsyncIterator[SimpleNamespace]:
        async def chunks(_: int) -> AsyncIterator[bytes]:
            yield b"x" * total

        yield SimpleNamespace(status=200, content=SimpleNamespace(iter_chunked=chunks))

    @asynccontextmanager
    async def upload_client(_: float) -> AsyncIterator[SimpleNamespace]:
        yield SimpleNamespace(get=download)

    monkeypatch.setattr(llm.AgentChatAI, "_upload_client", staticmethod(upload_client))

    async def generated(action: str, body: dict) -> dict:
        assert action == "generated-content"
        assert body["maxBytes"] == (limit if generated_first else limit - total)
        return {"type": "audio", "base64": "SUQz", "mime_type": "audio/mp3"}

    monkeypatch.setattr(llm.console_runtime, "request", generated)
    files: list[Any] = [{"artifactId": 1}, private]
    if not generated_first:
        files.reverse()
    refs = llm.media_references(files, "audio", {"run_id": "r", "root_id": "root"})
    if extra:
        with pytest.raises(CustomException):
            await llm.AgentChatAI.inline_uploaded_media(refs, 10, "openai")
    else:
        blocks = await llm.AgentChatAI.inline_uploaded_media(refs, 10, "openai")
        assert [block["mime_type"] for block in blocks] == (
            ["audio/mp3", "audio/wav"]
            if generated_first
            else ["audio/wav", "audio/mp3"]
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("node_kind", ["spark-llm", "agent"])
async def test_saved_object_references_reach_model_as_ordered_media(
    transport: TransportFixture, monkeypatch: pytest.MonkeyPatch, node_kind: str
) -> None:
    from unittest.mock import AsyncMock

    from workflow.engine.entities.variable_pool import ParamKey, VariablePool
    from workflow.engine.entities.workflow_dsl import Node
    from workflow.engine.node import NodeFactory
    from workflow.engine.nodes.agent.agent_node import AgentNode
    from workflow.extensions.otlp.trace.span import Span
    from workflow.infra import console_runtime

    def ref(name: str, producer: str, output: str = "file") -> dict:
        return {
            "name": name,
            "schema": {
                "type": "object",
                "value": {
                    "type": "ref",
                    "content": {"nodeId": producer, "name": output},
                },
            },
        }

    inputs = [
        ref("SYSTEM_AUDIO", "speech-generation::voice"),
        ref("genericFile", "image-generation::picture"),
        ref("SYSTEM_IMAGE", "variable-aggregation::pass"),
        {**ref("voice_sample", "variable-aggregation::pass"), "fileType": "audio"},
        ref("metadata", "code::transform"),
        ref("caption", "image-generation::picture", "file.name"),
    ]
    definition = Node.model_validate(
        {
            "id": node_kind + "::consumer",
            "data": {
                "nodeMeta": {"nodeType": node_kind, "aliasName": "consumer"},
                "nodeParam": {
                    "appId": "tenant",
                    "agentId": "1",
                    "domain": "configured",
                    "template": "describe",
                },
                "inputs": inputs,
                "outputs": [{"name": "output", "schema": {"type": "string"}}],
            },
        }
    )
    span = Span(uid="test")
    node = NodeFactory.create(definition, span).node_instance
    values = {
        "SYSTEM_AUDIO": {"artifactId": 32, "contentType": "audio/mpeg"},
        "genericFile": {"artifactId": 31, "contentType": "image/png"},
        "SYSTEM_IMAGE": {"artifactId": 33, "contentType": "image/png"},
        "voice_sample": {"artifactId": 34, "contentType": "audio/mpeg"},
        "metadata": {"artifactId": 99, "contentType": "image/png"},
        "caption": "image.png",
    }
    context = {"run_id": "r", "root_id": "root"}
    blocks = [
        {"type": "audio", "mime_type": "audio/mp3", "base64": "SUQz"},
        {"type": "image", "mime_type": "image/png", "base64": "AQID"},
        {"type": "image", "mime_type": "image/png", "base64": "AwIB"},
        {"type": "audio", "mime_type": "audio/mp3", "base64": "SUQz"},
    ]
    reader = AsyncMock(side_effect=blocks)
    monkeypatch.setattr(console_runtime, "request", reader)
    if isinstance(node, AgentNode):
        _, refs = node._user_inputs(values, context)
        assert await AgentChatAI.inline_uploaded_media(refs, 10, "openai") == blocks
    else:
        assert isinstance(node, SparkLLMNode)
        pool = VariablePool([])
        pool.system_params.set(ParamKey.ConsoleContext, context)
        monkeypatch.setattr(
            pool, "get_variable", lambda **kwargs: values[kwargs["key_name"]]
        )
        monkeypatch.setattr(
            node.__class__, "_get_runtime_chat_ai", AsyncMock(return_value=adapter())
        )
        monkeypatch.setattr(node.__class__, "put_llm_content", AsyncMock())
        configure, requests, _ = transport
        configure(frame("recognized", "stop") + "data: [DONE]\r\n\r\n")
        result = await node.async_execute(pool, span)
        assert result.outputs == {"output": "recognized"}, result.error
        sent = json.loads(requests[0].content)["messages"][-1]["content"]
        assert sent == [{"type": "text", "text": "describe"}, *blocks]
    assert [call.args[1]["artifactId"] for call in reader.await_args_list] == [
        32,
        31,
        33,
        34,
    ]
