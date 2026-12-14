import json
from typing import Any, Literal

from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict, Field, model_validator

from agent.api.schemas.llm_message import MEDIA_LIMIT, LLMMessage
from agent.exceptions.agent_exc import AgentInternalExc


class SavedToolCall(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    id: str = Field(min_length=1, max_length=256)
    name: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    args: dict[str, Any]
    status: Literal["completed", "error", "unknown"]
    content: str = Field(max_length=32100)


class MetaDataInputs(BaseModel):
    """extra inputs"""

    console_context: dict[str, Any] = Field(default_factory=dict)
    caller: str = Field(default="chat_open_api")
    caller_sid: str = Field(default="")
    workflow_id: str = Field(default="")
    run_id: str = Field(default="")
    node_id: str = Field(default="")
    agent_id: str = Field(default="", max_length=128)
    execution_uid: str = Field(default="", max_length=128)
    space_id: int | None = Field(default=None, ge=1)
    source: str = Field(default="", max_length=64)
    session_id: str = Field(default="", max_length=128)
    steering: bool = False
    tool_checkpoint: bool = False
    tool_recovery: list[SavedToolCall] | None = Field(
        default=None, max_length=128, exclude=True, repr=False
    )
    recovery_draft: str = Field(default="", max_length=32000, exclude=True, repr=False)

    @model_validator(mode="after")
    def validate_recovery(self) -> "MetaDataInputs":
        calls = self.tool_recovery
        if calls is None:
            if self.recovery_draft:
                raise ValueError("Draft requires answer recovery")
            return self
        if not (
            self.tool_checkpoint
            and self.caller in {"console-chat", "console-debug"}
            and self.run_id
            and self.run_id == self.console_context.get("run_id")
            and self.run_id == self.console_context.get("root_id")
        ):
            raise ValueError("Invalid answer recovery scope")
        if len({item.id for item in calls}) != len(calls):
            raise ValueError("Duplicate recovered call")
        sizes = [len(json.dumps(item.args, ensure_ascii=False)) for item in calls]
        if (
            any(size > 8000 for size in sizes)
            or sum(sizes) + sum(len(c.content) for c in calls) > 150000
        ):
            raise ValueError("Recovered tool data exceeds budget")
        return self


class BaseInputs(BaseModel):
    uid: str = Field(default="", description="uid", max_length=128)
    messages: list[LLMMessage]
    stream: bool = Field(default=False)
    meta_data: MetaDataInputs = Field(default_factory=MetaDataInputs)

    @model_validator(mode="before")  # type: ignore[misc]
    @classmethod
    def validate_messages_params(cls, values: Any) -> Any:
        if not isinstance(values, dict):
            return values
        messages = values.get("messages", [])
        if isinstance(messages, list) and not messages:
            values.pop("messages", None)
            return values

        next_role = "user"
        for i, message in enumerate(messages):
            if not isinstance(message, dict):
                return values

            if not message.get("content"):
                # Content cannot be empty
                raise RequestValidationError(
                    errors=[
                        {
                            "type": "literal_error",
                            "loc": ("body", "messages", i, "content"),
                            "msg": "'content' cannot be empty",
                        }
                    ]
                )

            if message.get("role") == "system":
                # System role not supported
                raise RequestValidationError(
                    errors=[
                        {
                            "type": "literal_error",
                            "loc": ("body", "messages", i, "role"),
                            "msg": "'role' must be user or assistant",
                        }
                    ]
                )

            if message.get("role") != next_role:
                # Wrong order
                raise RequestValidationError(
                    errors=[
                        {
                            "type": "literal_error",
                            "loc": ("body", "messages", i, "role"),
                            "msg": (
                                "messages role order must alternate "
                                "between user and assistant"
                            ),
                        }
                    ]
                )

            next_role = "assistant" if next_role == "user" else "user"

        if next_role != "assistant":
            # Last message is not user
            raise RequestValidationError(
                errors=[
                    {
                        "type": "literal_error",
                        "loc": ("body", "messages"),
                        "msg": "messages must end with user type content",
                    }
                ]
            )

        return values

    @model_validator(mode="after")
    def validate_media_budget(self) -> "BaseInputs":
        size = 0
        for message in self.messages:
            if isinstance(message.content, list):
                if message.role != "user":
                    raise ValueError("Only user messages accept multimodal inputs")
                for part in message.content:
                    if encoded := part.get("base64"):
                        size += len(encoded) // 4 * 3 - (
                            len(encoded) - len(encoded.rstrip("="))
                        )
        if size > MEDIA_LIMIT:
            raise ValueError("Conversation media exceed the request limit")
        return self

    def get_last_message_content(self) -> str:
        """
        Safely get the content of the last message.

        Returns:
            str: Content of the last message

        Raises:
            AgentInternalExc: If messages list is empty
        """
        if not self.messages:
            raise AgentInternalExc(
                "Messages list is empty, cannot get last message content"
            )
        return self.messages[-1].text

    def get_last_message_content_safe(self, default: str = "") -> str:
        """
        Safely get the content of the last message with a default value.

        Args:
            default: Default value to return if messages list is empty

        Returns:
            str: Content of the last message or default value
        """
        if not self.messages:
            return default
        return self.messages[-1].text

    def get_chat_history(self) -> list[LLMMessage]:
        """
        Safely get chat history (all messages except the last one).

        Returns:
            list[LLMMessage]: Chat history messages, empty list if no history
        """
        if len(self.messages) <= 1:
            return []
        return self.messages[:-1]

    def get_chat_history_safe(self) -> list[LLMMessage]:
        """
        Safely get chat history with additional safety checks.

        Returns:
            list[LLMMessage]: Chat history messages, always returns a list
        """
        return self.get_chat_history()
