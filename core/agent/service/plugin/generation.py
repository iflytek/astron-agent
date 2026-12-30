"""Expose only the generation operations bound to this Agent's frozen definition."""

import hashlib
import json
from typing import Any

from agent.service.plugin.base import BasePlugin, PluginResponse
from agent.service.plugin.workflow import _context, _request


def generation_plugin(operation: str, context: dict) -> BasePlugin:
    option = "size" if operation == "image" else "voice"
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "input": {"type": "string", "minLength": 1, "maxLength": 16000},
            option: {"type": "string"},
        },
        "required": ["input"],
        "additionalProperties": False,
    }

    if operation == "speech":
        schema["properties"]["format"] = {"type": "string", "enum": ["mp3", "wav"]}

    async def run(action_input: dict[str, Any], span: Any) -> PluginResponse:
        # Replay an identical operation within one Agent invocation without billing twice.
        key = hashlib.sha256(
            json.dumps(
                [context.get("invocation_id"), operation, action_input], sort_keys=True
            ).encode()
        ).hexdigest()
        response = await _request(
            "agent-generate",
            {
                "context": _context(context),
                "operation": operation,
                "requestId": key,
                **action_input,
            },
            timeout=200,
        )
        return PluginResponse(
            code=0 if response.get("status") == "completed" else 1,
            result={
                "files": response.get("files", []),
                "status": response.get("status"),
                "message": response.get("message", ""),
            },
        )

    return BasePlugin(
        name="generate_image" if operation == "image" else "text_to_speech",
        description=(
            "根据提示词生成图片" if operation == "image" else "将文本转换为语音文件"
        ),
        schema_template=f"tool_parameters:{json.dumps(schema)}",
        typ="builtin",
        run=run,
    )
