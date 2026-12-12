from typing import Any

from workflow.engine.entities.variable_pool import ParamKey, VariablePool
from workflow.engine.nodes.base_node import BaseNode
from workflow.engine.nodes.entities.node_run_result import (
    NodeRunResult,
    WorkflowNodeExecutionStatus,
)
from workflow.exception.e import CustomException
from workflow.extensions.otlp.log_trace.node_log import NodeLog
from workflow.extensions.otlp.trace.span import Span
from workflow.infra import console_runtime


class GenerationNode(BaseNode):
    modelId: int
    size: str = ""
    voice: str = ""
    format: str = "mp3"

    async def async_execute(
        self,
        variable_pool: VariablePool,
        span: Span,
        event_log_node_trace: NodeLog | None = None,
        **kwargs: Any
    ) -> NodeRunResult:
        inputs = {
            key: variable_pool.get_variable(
                node_id=self.node_id, key_name=key, span=span
            )
            for key in self.input_identifier
        }
        result: dict[str, Any] = dict(
            node_id=self.node_id,
            node_type=self.node_type,
            alias_name=self.alias_name,
            inputs=inputs,
        )
        try:
            context = console_runtime.validate_context(
                variable_pool.system_params.get(ParamKey.ConsoleContext)
            )
            image = self.node_id.startswith("image-generation::")
            response = await console_runtime.request(
                "generate",
                {
                    "runId": context["run_id"],
                    "rootId": context["root_id"],
                    "nodeId": self.node_id,
                    "requestId": variable_pool.system_params.get(
                        ParamKey.GenerationBranch, default="root"
                    ),
                    "input": inputs.get("prompt" if image else "text"),
                    "size": inputs.get("size", self.size),
                    "voice": inputs.get("voice", self.voice),
                    "format": inputs.get("format", self.format),
                },
                timeout=200,
            )
            if response.get("status") != "completed":
                raise console_runtime.error(
                    response.get("message") or "生成请求正在处理中"
                )
            return NodeRunResult(
                **result,
                status=WorkflowNodeExecutionStatus.SUCCEEDED,
                outputs={"file": response["files"][0]}
            )
        except CustomException as error:
            return NodeRunResult(
                **result, status=WorkflowNodeExecutionStatus.FAILED, error=error
            )
