"""Published Super Agent configuration and its authorized member resources."""

from django.core.exceptions import PermissionDenied, ValidationError
from django.http import Http404

from astron_console.agents.definitions import definition, get_scoped_agent
from astron_console.agents.resource_resolution import refs, snapshot_references
from astron_console.agents.super_definitions import config_for, model_unavailability
from astron_console.workflows.authorization import EXECUTE, get_workflow
from astron_console.workflows.execution_context import freeze_dependencies
from astron_console.workflows.protocol import to_protocol

SUPER_AGENT_KIND = "super-agent"
RESOURCE_LISTS = ("tools", "skills", "mcpServerIds", "repoIds", "workflows")


def approved_refs(frozen):
    return {
        "modelId": frozen.get("modelId"),
        **{key: sorted({str(value) for value in refs(frozen.get(key))}) for key in RESOURCE_LISTS},
    }


def check_workflows(scope, dependencies):
    for flow_id, fixed in dependencies["workflows"].items():
        workflow = get_workflow(scope, flow_id, EXECUTE)
        to_protocol(fixed["graph"], workflow, scope)


def authorized_member(scope, frozen, allowed):
    if not isinstance(allowed, dict) or not isinstance(allowed.get("refs"), dict):
        raise PermissionDenied("成员没有渠道执行授权")
    original = allowed["refs"]
    current = approved_refs(frozen)
    if current["modelId"] != original.get("modelId") or any(
        not set(current[key]).issubset(original.get(key, [])) for key in RESOURCE_LISTS
    ):
        raise PermissionDenied("成员使用了发布时未授权的资源")
    approved = allowed.get("dependencies")
    if not isinstance(approved, dict) or not all(
        isinstance(approved.get(key), dict) for key in ("agents", "workflows")
    ):
        raise PermissionDenied("成员的发布依赖已失效")
    dependencies = freeze_dependencies(
        scope, agent_config=frozen, previous=approved, reachable_only=True
    )
    if any(
        approved[kind].get(identity) != fixed
        for kind, entries in dependencies.items()
        for identity, fixed in entries.items()
    ):
        raise PermissionDenied("成员使用了发布时未授权的执行依赖")
    check_workflows(scope, dependencies)
    return dependencies


def draft(agent):
    config = config_for(agent)
    return {
        "botName": agent.bot_name or "",
        "botDesc": agent.bot_desc or "",
        "avatar": agent.avatar or "",
        "modelId": agent.model_id,
        "members": config.get("members", []),
        "timeoutSeconds": config.get("timeoutSeconds"),
    }


def member_definition(scope, agent_id, *, adopt_legacy_mcp=False):
    member = get_scoped_agent(scope, agent_id)
    return snapshot_references(
        scope, definition(member), adopt_legacy_mcp=adopt_legacy_mcp, check_ready=True
    )


def snapshot(scope, agent):
    config = draft(agent)
    if reason := model_unavailability(scope, config["modelId"]):
        raise ValidationError(f"路由模型不可用（{reason}）")
    if not config["members"]:
        raise ValidationError("请至少配置一个成员 Agent")
    access = {}
    for member in config["members"]:
        agent_id = member["agentId"]
        if not member["responsibility"]:
            raise ValidationError(f"请填写成员 Agent {agent_id} 的分工")
        try:
            frozen = member_definition(scope, agent_id, adopt_legacy_mcp=True)
            dependencies = freeze_dependencies(scope, agent_config=frozen)
            check_workflows(scope, dependencies)
        except (Http404, PermissionDenied, ValidationError) as exc:
            reason = exc.messages[0] if isinstance(exc, ValidationError) else "成员或资源不可用"
            raise ValidationError(f"成员 Agent {agent_id} 无法发布（{reason}）") from exc
        access[str(agent_id)] = {"refs": approved_refs(frozen), "dependencies": dependencies}
    return {**config, "memberAccess": access}


def member_status(scope, config):
    result = []
    for reference in config["members"]:
        agent_id = reference["agentId"]
        name = f"Agent {agent_id}"
        try:
            member = get_scoped_agent(scope, agent_id)
            name = member.bot_name or name
            frozen = member_definition(scope, agent_id)
            authorized_member(scope, frozen, config["memberAccess"].get(str(agent_id)))
        except (Http404, PermissionDenied, ValidationError) as exc:
            reason = exc.messages[0] if isinstance(exc, ValidationError) else str(exc)
            result.append(
                {
                    **reference,
                    "name": name,
                    "available": False,
                    "unavailableReason": reason or "成员或资源不可用",
                }
            )
        else:
            result.append({**reference, "name": name, "available": True, "unavailableReason": ""})
    return result


def validate_members(scope, config):
    for member in member_status(scope, config):
        if not member["available"]:
            raise ValidationError(
                f"成员 {member['name']} 无法发布（{member['unavailableReason']}）"
            )
