from django.urls import include, path

from astron_console.resources import generation

from . import (
    conversations,
    files,
    internal,
    resource_resolution,
    steering,
    super_conversations,
    super_definitions,
    tool_checkpoints,
)

urlpatterns = [
    path("agents/<int:agent_id>/sessions/<str:session_id>/generate", generation.agent_turn),
    path(
        "super-agents/<int:agent_id>/sessions/<str:session_id>/generate",
        generation.agent_turn,
        {"super_agent": True},
    ),
    path("", include("astron_console.agents.definition_urls")),
    path("super-agents", super_definitions.collection),
    path("super-agents/candidates", super_definitions.candidates),
    path("super-agents/models", super_definitions.models),
    path("super-agents/<int:agent_id>", super_definitions.item),
    path("super-agents/<int:agent_id>/files", files.upload, {"super_agent": True}),
    path("super-agents/<int:agent_id>/files/<str:file_id>", files.download, {"super_agent": True}),
    path("super-agents/<int:agent_id>/sessions", super_conversations.sessions),
    path("super-agents/<int:agent_id>/sessions/<str:session_id>", super_conversations.session_item),
    path(
        "super-agents/<int:agent_id>/sessions/<str:session_id>/messages",
        super_conversations.messages,
    ),
    path(
        "super-agents/<int:agent_id>/sessions/<str:session_id>/stream",
        super_conversations.execute,
    ),
    path("super-agents/<int:agent_id>/runs/<str:run_id>/stop", super_conversations.stop),
    path("super-agents/<int:agent_id>/runs/<str:run_id>/summarize", super_conversations.summarize),
    path("agents/internal/resolve", internal.resolve),
    path("agents/internal/runs/<str:run_id>/steering", steering.boundary),
    path("agents/internal/runs/<str:run_id>/tools", tool_checkpoints.boundary),
    path("agents/artifacts/internal-upload", files.internal_upload),
    path("agents/<int:agent_id>/resources", resource_resolution.resources),
    path("agents/<int:agent_id>/sessions", conversations.sessions),
    path("agents/<int:agent_id>/sessions/<str:session_id>", conversations.session_item),
    path("agents/<int:agent_id>/sessions/<str:session_id>/messages", conversations.messages),
    path("agents/<int:agent_id>/sessions/<str:session_id>/stream", conversations.execute),
    path(
        "agents/<int:agent_id>/sessions/<str:session_id>/runs/<str:run_id>/steering", steering.steer
    ),
    path("agents/<int:agent_id>/runs/<str:run_id>/stop", conversations.stop),
    path("agents/<int:agent_id>/files", files.upload),
    path("agents/<int:agent_id>/files/<str:file_id>", files.download),
    path("agents/<int:agent_id>/sandbox-files", files.sandbox_files),
    path("agents/<int:agent_id>/sandbox-files/download", files.sandbox_files, {"download": True}),
    path("agents/<int:agent_id>/sandbox-files/file", files.delete_sandbox_file),
]
