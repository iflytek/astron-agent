from typing import Any, Callable, Optional

from pydantic import BaseModel, Field, SecretStr


class PluginResponse(BaseModel):
    code: int = Field(default=0)
    sid: str = Field(default="")
    start_time: int = Field(default=0)
    end_time: int = Field(default=0)
    result: Any
    log: list = Field(default_factory=list)


class BasePlugin(BaseModel):
    name: str
    description: str
    schema_template: str
    typ: str
    run: Callable
    run_result: Optional[PluginResponse] = Field(default=None)


def link_headers(grant: SecretStr) -> dict[str, str]:
    value = grant.get_secret_value()
    return {"X-Astron-Link-Grant": value} if value else {}
