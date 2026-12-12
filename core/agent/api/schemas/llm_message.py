import base64
import binascii
from typing import Any, Literal

from pydantic import BaseModel, field_validator

MEDIA_LIMIT = 19 * 1024 * 1024
MEDIA_MIMES = {
    "image": {"image/png", "image/jpeg"},
    "audio": {"audio/wav", "audio/mp3", "audio/mpeg"},
}


class LLMMessage(BaseModel):
    role: Literal["user", "assistant", "system"]
    content: str | list[dict[str, Any]]

    @field_validator("content")
    @classmethod
    def valid_parts(
        cls, value: str | list[dict[str, Any]]
    ) -> str | list[dict[str, Any]]:
        if isinstance(value, str):
            return value
        size = 0
        if not value or len(value) > 256:
            raise ValueError("Invalid conversation block count")
        for part in value:
            kind = part.get("type")
            if (
                kind == "text"
                and set(part) == {"type", "text"}
                and isinstance(part["text"], str)
            ):
                continue
            if (
                not isinstance(kind, str)
                or set(part) != {"type", "base64", "mime_type"}
                or not isinstance(part["mime_type"], str)
                or part["mime_type"] not in MEDIA_MIMES.get(kind, set())
                or not isinstance(part["base64"], str)
                or not part["base64"]
            ):
                raise ValueError("Invalid conversation media block")
            encoded = part["base64"]
            if len(encoded) > 4 * ((MEDIA_LIMIT - size + 2) // 3):
                raise ValueError("Conversation media size exceeds the request limit")
            try:
                size += len(base64.b64decode(encoded, validate=True))
            except (binascii.Error, ValueError):
                raise ValueError("Invalid media encoding") from None
            if size > MEDIA_LIMIT:
                raise ValueError("Conversation media size exceeds the request limit")
        return value

    @property
    def text(self) -> str:
        if isinstance(self.content, str):
            return self.content
        return "\n".join(
            part["text"] for part in self.content if part["type"] == "text"
        )


def trace_message(message: dict[str, Any]) -> dict[str, Any]:
    if isinstance(message.get("content"), list):
        message["content"] = [
            (
                {key: value for key, value in part.items() if key != "base64"}
                if isinstance(part, dict)
                else part
            )
            for part in message["content"]
        ]
    return message
