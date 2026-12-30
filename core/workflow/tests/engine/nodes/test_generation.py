from unittest.mock import AsyncMock

import pytest

from workflow.engine.entities.variable_pool import ParamKey, VariablePool
from workflow.engine.nodes.cache_node import tool_classes
from workflow.engine.nodes.entities.node_run_result import WorkflowNodeExecutionStatus
from workflow.extensions.otlp.trace.span import Span


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "node_type,key", [("image-generation", "prompt"), ("speech-generation", "text")]
)
async def test_generation_passes_trusted_identity_and_returns_structured_file(
    monkeypatch: pytest.MonkeyPatch, node_type: str, key: str
) -> None:
    node = tool_classes[node_type](
        node_id=node_type + "::1",
        alias_name="生成",
        node_type=node_type,
        input_identifier=[key],
        output_identifier=["file"],
        modelId=8,
    )
    pool = VariablePool([])
    pool.system_params.set(
        ParamKey.ConsoleContext, {"run_id": "run", "root_id": "root"}
    )
    pool.system_params.set(ParamKey.GenerationBranch, "root/4/0")
    monkeypatch.setattr(pool, "get_variable", lambda **kw: "test")
    file = {
        "artifactId": 10,
        "contentType": "image/png",
        "downloadUrl": "/console-api/workflow/artifacts/10/content",
    }
    request = AsyncMock(return_value={"status": "completed", "files": [file]})
    monkeypatch.setattr("workflow.infra.console_runtime.request", request)
    result = await node.async_execute(pool, Span(uid="user"))
    assert result.status == WorkflowNodeExecutionStatus.SUCCEEDED
    assert result.outputs == {"file": file}
    action, body = request.call_args.args
    assert action == "generate"
    assert body["input"] == "test" and body["requestId"] == "root/4/0"
    assert body["nodeId"] == node.node_id and "modelId" not in body
    from workflow.engine.entities.msg_or_end_dep_info import MsgOrEndDepInfo

    end = tool_classes["node-end"](
        node_id="node-end::result",
        alias_name="结果",
        node_type="node-end",
        input_identifier=["file"],
        output_identifier=[],
        outputMode=0,
    )
    deps = MsgOrEndDepInfo(node_dep=set(), data_dep=set(), data_dep_path_info={})
    monkeypatch.setattr(
        pool, "get_variable", lambda **kw: result.outputs[kw["key_name"]]
    )
    ended = await end.async_execute(
        pool,
        Span(uid="user"),
        callbacks=AsyncMock(),
        msg_or_end_node_deps={end.node_id: deps},
    )
    assert ended.outputs["file"] == file
