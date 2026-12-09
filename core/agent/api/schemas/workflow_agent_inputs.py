from typing import Any, Dict, List, Literal, Union

from common.utils.model_auth import ModelAuthMode, validate_model_auth
from pydantic import BaseModel, Field, SecretStr, StrictBool, model_validator

from agent.api.schemas.base_inputs import BaseInputs


class CustomCompletionModelConfigInputs(BaseModel):
    domain: str
    api: str
    provider: str = Field(default="")
    api_key: str = Field(default="", repr=False)
    # An omitted mode preserves MaaS lookup for legacy Agent clients.
    auth_mode: ModelAuthMode | None = None

    @model_validator(mode="after")
    def check_credentials(self) -> "CustomCompletionModelConfigInputs":
        validate_model_auth(self.auth_mode, self.provider, self.api, self.api_key)
        return self


class CustomCompletionInstructionInputs(BaseModel):
    reasoning: str = Field(default="")
    answer: str = Field(default="")


class CustomCompletionPluginKnowledgeMatchInputs(BaseModel):
    repo_ids: list[str] = Field(default_factory=list[str])
    doc_ids: list[str] = Field(default_factory=list[str])
    dataset_ids: list[str] = Field(default_factory=list[str])


class CustomCompletionPluginKnowledgeInputs(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    description: str = Field(..., min_length=0, max_length=1024)
    top_k: int = Field(..., ge=1, le=5)
    match: CustomCompletionPluginKnowledgeMatchInputs = Field(
        default_factory=CustomCompletionPluginKnowledgeMatchInputs
    )
    repo_type: int = Field(..., ge=1, le=3)


class CustomCompletionPluginSkillInputs(BaseModel):
    class ResourceInputs(BaseModel):
        path: str = Field(..., min_length=1)
        name: str = Field(default="")
        download_url: str = Field(default="")
        file_ext: str = Field(default="")
        file_size: int = Field(default=0)

    skill_id: str = Field(..., min_length=1)
    name: str = Field(..., min_length=1, max_length=128)
    description: str = Field(default="", min_length=0, max_length=1024)
    download_url: str = Field(default="")
    resources: list[ResourceInputs] = Field(default_factory=list)


class TavilyToolInputs(BaseModel):
    tool_id: str = Field(min_length=1, max_length=30)
    version: str = Field(min_length=1, max_length=100)
    api_key: SecretStr = Field(exclude=True, repr=False)


class CustomCompletionPluginInputs(BaseModel):
    link_grant_token: SecretStr = Field(default=SecretStr(""), exclude=True, repr=False)
    generation_operations: list[Literal["image", "speech"]] = Field(
        default_factory=list, max_length=2
    )
    tavily: list[TavilyToolInputs] = Field(default_factory=list, max_length=100)
    tools: List[Union[str, Dict[str, Any]]] = Field(default_factory=list)
    mcp_server_ids: list[str] = Field(default_factory=list)
    mcp_server_urls: list[str] = Field(default_factory=list)
    workflow_ids: list[str] = Field(default_factory=list)
    knowledge: list[CustomCompletionPluginKnowledgeInputs] = Field(
        default_factory=list[CustomCompletionPluginKnowledgeInputs]
    )
    skills: list[CustomCompletionPluginSkillInputs] = Field(
        default_factory=list[CustomCompletionPluginSkillInputs]
    )


class AgentSandboxInputs(BaseModel):
    enabled: StrictBool = False
    provider: str = Field(default="e2b", min_length=1, max_length=32)


class CustomCompletionInputs(BaseInputs):
    model_config_inputs: CustomCompletionModelConfigInputs = Field(alias="model_config")
    instruction: CustomCompletionInstructionInputs = Field(
        default_factory=CustomCompletionInstructionInputs
    )
    plugin: CustomCompletionPluginInputs = Field(
        default_factory=CustomCompletionPluginInputs
    )
    sandbox: AgentSandboxInputs | None = None
    max_loop_count: int = Field(ge=1)
