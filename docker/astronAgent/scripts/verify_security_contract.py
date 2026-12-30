#!/usr/bin/env python3
"""Verify rendered Compose security and internal-credential contracts."""

import argparse
import copy
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from urllib.parse import urlsplit
from typing import (
    Any,
    Callable,
    List,
    Mapping,
    MutableMapping,
    Optional,
    Sequence,
    Tuple,
)

SERVICES = ("console-hub", "core-agent", "core-workflow")
CONSUMERS = ("core-agent", "core-workflow")
INTERNAL_CREDENTIAL_INIT = "internal-credentials-init"
INTERNAL_CREDENTIAL_CONSUMERS = (
    "core-tenant",
    "core-agent",
    "core-workflow",
    "console-hub",
)

LEGACY_TENANT_KEY = "7b709739e8da44536127a333c7603a83"
LEGACY_TENANT_SECRET = "NjhmY2NmM2NkZDE4MDFlNmM5ZjcyZjMy"
WORKFLOW_PLACEHOLDER = "CHANGE_ME_WORKFLOW_INTERNAL_API_KEY"

GENERATED_CREDENTIALS = (
    {
        "volume": "link_resource_secrets",
        "init_target": "/secrets/link",
        "consumer_target": "/app/secrets/link",
        "consumers": {
            name: {"LINK_RESOURCE_KEY_FILE": "/app/secrets/link/resource-key"}
            for name in ("core-link", "console-hub")
        },
    },
    {
        "volume": "console_signing_secrets",
        "init_target": "/secrets/console",
        "consumer_target": "/app/secrets/console",
        "consumers": {
            "console-hub": {"CONSOLE_SECRET_KEY_FILE": "/app/secrets/console/secret-key"},
        },
    },
    {
        "volume": "workflow_internal_secrets",
        "init_target": "/secrets/workflow",
        "consumer_target": "/app/secrets/workflow",
        "consumers": {
            "core-agent": {
                "WORKFLOW_INTERNAL_API_KEY_FILE": (
                    "/app/secrets/workflow/workflow-internal-api-key"
                ),
            },
            "core-workflow": {
                "WORKFLOW_INTERNAL_API_KEY_FILE": (
                    "/app/secrets/workflow/workflow-internal-api-key"
                ),
            },
            "console-hub": {
                "WORKFLOW_INTERNAL_API_KEY_FILE": (
                    "/app/secrets/workflow/workflow-internal-api-key"
                ),
            },
        },
    },
    {
        "volume": "tenant_bootstrap_secrets",
        "init_target": "/secrets/tenant",
        "consumer_target": "/app/secrets/tenant",
        "consumers": {
            "core-tenant": {
                "TENANT_KEY_FILE": "/app/secrets/tenant/tenant-key",
                "TENANT_SECRET_FILE": "/app/secrets/tenant/tenant-secret",
            },
            "core-agent": {
                "APP_AUTH_API_KEY_FILE": "/app/secrets/tenant/tenant-key",
                "APP_AUTH_SECRET_FILE": "/app/secrets/tenant/tenant-secret",
            },
            "core-workflow": {
                "TENANT_KEY_FILE": "/app/secrets/tenant/tenant-key",
                "TENANT_SECRET_FILE": "/app/secrets/tenant/tenant-secret",
                "APP_MANAGE_PLAT_KEY_FILE": "/app/secrets/tenant/tenant-key",
                "APP_MANAGE_PLAT_SECRET_FILE": ("/app/secrets/tenant/tenant-secret"),
            },
            "console-hub": {
                "TENANT_SECRET_FILE": "/app/secrets/tenant/tenant-secret",
            },
        },
    },
)

FORBIDDEN_INLINE_CREDENTIALS = {
    "core-tenant": ("TENANT_KEY", "TENANT_SECRET"),
    "core-agent": (
        "APP_AUTH_API_KEY",
        "APP_AUTH_SECRET",
        "WORKFLOW_INTERNAL_API_KEY",
    ),
    "core-workflow": (
        "TENANT_KEY",
        "TENANT_SECRET",
        "APP_MANAGE_PLAT_KEY",
        "APP_MANAGE_PLAT_SECRET",
        "WORKFLOW_INTERNAL_API_KEY",
    ),
    "console-hub": (
        "CONSOLE_SECRET_KEY",
        "TENANT_KEY",
        "TENANT_SECRET",
        "TENANT_INTERNAL_API_KEY",
        "WORKFLOW_INTERNAL_API_KEY",
    ),
}

CREDENTIALS = (
    {
        "volume": "artifact_upload_secrets",
        "target": "/app/secrets/artifact",
        "file_env": "SKILL_SANDBOX_ARTIFACT_UPLOAD_TOKEN_FILE",
        "file_path": "/app/secrets/artifact/artifact-upload-token",
        "init_target": "/secrets/artifact",
    },
    {
        "volume": "sandbox_runtime_credential_secrets",
        "target": "/app/secrets/runtime",
        "file_env": "SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN_FILE",
        "file_path": "/app/secrets/runtime/sandbox-runtime-credential-token",
        "init_target": "/secrets/runtime",
    },
)

INTERNAL_URLS = {
    "SKILL_SANDBOX_ARTIFACT_UPLOAD_URL": (
        "http://console-hub:8080/workflow/artifacts/internal-upload"
    ),
    "SKILL_SANDBOX_RUNTIME_CONFIG_URL": (
        "http://console-hub:8080/skill-sandbox/internal-runtime-config"
    ),
}

HUB_HEALTHCHECK_TEST = [
    "CMD-SHELL",
    "curl --fail --silent --show-error http://localhost:8080/health >/dev/null",
]


class GateError(RuntimeError):
    """A safe-to-print gate error which never contains rendered values."""


def _compose_commands() -> Sequence[Sequence[str]]:
    commands: List[Sequence[str]] = []
    if shutil.which("docker"):
        commands.append(("docker", "compose"))
    if shutil.which("docker-compose"):
        commands.append(("docker-compose",))
    return commands


def _select_compose_command(compose_file: Path) -> Sequence[str]:
    for base_command in _compose_commands():
        completed = subprocess.run(
            list(base_command)
            + ["-f", compose_file.name, "config", "--format", "json"],
            cwd=str(compose_file.parent),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            universal_newlines=True,
            check=False,
        )
        if completed.returncode == 0:
            return base_command
    if not _compose_commands():
        raise GateError("Docker Compose is unavailable")
    # Compose stderr can contain interpolated deployment data. Do not echo it.
    raise GateError(
        "Docker Compose config failed; a Compose implementation supporting "
        "'config --format json' is required"
    )


def _render_compose(compose_file: Path, environment: Optional[Mapping[str, str]] = None) -> Mapping[str, Any]:
    base_command = _select_compose_command(compose_file)
    completed = subprocess.run(
        list(base_command) + ["-f", compose_file.name, "config", "--format", "json"],
        cwd=str(compose_file.parent),
        env={**os.environ, **(environment or {})},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        universal_newlines=True,
        check=False,
    )

    try:
        rendered = json.loads(completed.stdout)
    except (json.JSONDecodeError, TypeError) as exc:
        raise GateError("Docker Compose config did not return valid JSON") from exc
    if not isinstance(rendered, dict):
        raise GateError("Docker Compose config returned an unexpected JSON root")
    return rendered


def validate_zero_configuration(compose_file: Path) -> None:
    """Render without shell overrides or .env, then check connected defaults."""
    command = list(_select_compose_command(compose_file))
    clean_environment = {name: os.environ[name] for name in ("PATH", "HOME") if name in os.environ}
    completed = subprocess.run(
        command + ["--env-file", os.devnull, "-f", str(compose_file), "config", "--format", "json"],
        cwd=str(compose_file.parent), env=clean_environment,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, check=False,
    )
    if completed.returncode or completed.stderr.strip():
        raise GateError("bare Compose config failed or emitted configuration warnings")
    config = json.loads(completed.stdout)
    errors = validate_contract(config)
    if errors:
        raise GateError("bare Compose security contract failed")
    services = config["services"]
    hub = services["console-hub"]["environment"]
    for name in ("CONSOLE_ALLOWED_HOSTS", "CONSOLE_PUBLIC_ORIGIN", "CONSOLE_CSRF_TRUSTED_ORIGINS", "CONSOLE_COOKIE_SECURE"):
        if hub.get(name) != "":
            raise GateError(f"bare Compose {name} must select automatic defaults")
    expected_urls = {
        "KNOWLEDGE_URL": "http://core-knowledge:20010/knowledge",
        "TOOL_URL": "http://core-link:18888",
        "SPARK_DB_URL": "http://core-database:7990",
        "AGENT_URL": "http://core-agent:17870",
        "TENANT_URL": "http://core-tenant:5052",
    }
    if any(hub.get(name) != value for name, value in expected_urls.items()):
        raise GateError("bare Compose Console downstream URLs are incomplete")
    if services["core-tenant"]["environment"]["DATABASE_URL"] != "(mysql:3306)/tenant":
        raise GateError("bare Compose tenant database must use bundled MySQL")
    if services["core-agent"]["environment"]["APP_AUTH_HOST"] != "core-tenant:5052":
        raise GateError("bare Compose Agent authentication must use the tenant port")
    redis_password = services["redis"]["environment"]["REDIS_PASSWORD"]
    mysql_password = services["mysql"]["environment"]["MYSQL_ROOT_PASSWORD"]
    for service in services.values():
        environment = service.get("environment", {})
        if "REDIS_PASSWORD" in environment and environment["REDIS_PASSWORD"] != redis_password:
            raise GateError("bare Compose Redis client credentials disagree")
        if "MYSQL_PASSWORD" in environment and environment["MYSQL_PASSWORD"] != mysql_password:
            raise GateError("bare Compose MySQL client credentials disagree")
        if "OSS_BUCKET_NAME" in environment and not environment["OSS_BUCKET_NAME"]:
            raise GateError("bare Compose object-storage bucket is missing")
        if "REDIS_DATABASE_CONSOLE" in environment and environment["REDIS_DATABASE_CONSOLE"] != "1":
            raise GateError("bare Compose Console Redis database differs from .env.example")
    workflow = services["core-workflow"]["environment"]
    for name in ("KNOWLEDGE_BASE_URL", "PLUGIN_BASE_URL", "MCP_BASE_URL", "WORKFLOW_BASE_URL", "APP_MANAGE_PLAT_BASE_URL", "AGENT_BASE_URL", "PGSQL_BASE_URL", "RPA_BASE_URL"):
        if not urlsplit(workflow[name]).port:
            raise GateError("bare Compose workflow downstream port is missing")
    if workflow["MCP_BASE_URL"] != "http://core-link:18888":
        raise GateError("bare Compose workflow MCP must route through Core Link")
    validate_builtin_tool_routing(services["core-link"]["environment"], "http://core-aitools:18668")


def validate_builtin_tool_routing(environment: Mapping[str, Any], base_url: str) -> None:
    expected = {
        f"{base_url}/aitools/v1/{path}"
        for path in ("smarttts", "image_generate", "image_understanding", "ocr")
    }
    endpoints = environment.get("PRIVATE_ENDPOINT_ALLOW_LIST", "").split(",")
    if environment.get("AITOOLS_BASE_URL") != base_url or len(endpoints) != 4 or set(endpoints) != expected:
        raise GateError("Link built-in catalog URL and four exact private endpoints must agree")


def validate_builtin_tool_overrides(compose_file: Path) -> None:
    for overrides, expected in (
        ({"AITOOLS_BASE_URL": "", "CORE_AITOOLS_PORT": "28668"}, "http://core-aitools:28668"),
        ({"AITOOLS_BASE_URL": "https://aitools.example.org", "CORE_AITOOLS_PORT": "28668"}, "https://aitools.example.org"),
    ):
        config = _render_compose(compose_file, {**overrides, "PRIVATE_ENDPOINT_ALLOW_LIST": ""})
        validate_builtin_tool_routing(config["services"]["core-link"]["environment"], expected)
    explicit = "http://private.example.org:8080/one-exact-path"
    config = _render_compose(compose_file, {"PRIVATE_ENDPOINT_ALLOW_LIST": explicit})
    if config["services"]["core-link"]["environment"].get("PRIVATE_ENDPOINT_ALLOW_LIST") != explicit:
        raise GateError("Link explicit private endpoint configuration must be preserved")


def validate_workflow_mcp_routing(compose_file: Path) -> None:
    """Render overrides without starting containers or printing environment data."""
    cases = (
        ({"MCP_BASE_URL": "", "CORE_LINK_PORT": "28888"}, "http://core-link:28888"),
        (
            {"MCP_BASE_URL": "https://link.example.org", "CORE_LINK_PORT": "28888"},
            "https://link.example.org",
        ),
    )
    for overrides, expected in cases:
        config = _render_compose(compose_file, overrides)
        workflow = config["services"]["core-workflow"]["environment"]
        if workflow.get("MCP_BASE_URL") != expected:
            raise GateError("workflow MCP routing must preserve Link port and explicit URL overrides")


def _mapping(value: Any) -> Mapping[str, Any]:
    return value if isinstance(value, dict) else {}


def _mounts(service: Mapping[str, Any], target: str) -> List[Mapping[str, Any]]:
    volumes = service.get("volumes", [])
    if not isinstance(volumes, list):
        return []
    return [
        volume
        for volume in volumes
        if isinstance(volume, dict) and volume.get("target") == target
    ]


def _safe_token(value: Any, minimum: int, maximum: int) -> bool:
    return (
        isinstance(value, str)
        and minimum <= len(value) <= maximum
        and re.fullmatch(r"[A-Za-z0-9._~-]+", value) is not None
    )


def validate_contract(config: Mapping[str, Any]) -> List[str]:
    """Return field-only contract errors without including configured values."""

    errors: List[str] = []
    services = _mapping(config.get("services"))
    volumes = _mapping(config.get("volumes"))

    runner = _mapping(services.get("local-sandbox-runner"))
    runtime = _mapping(services.get("local-sandbox-runtime"))
    socket_mounts = _mounts(runner, "/var/run/docker.sock")
    if (
        len(socket_mounts) != 1
        or socket_mounts[0].get("type") != "bind"
        or not socket_mounts[0].get("read_only")
    ):
        errors.append("Local Docker sandbox runner: expected read-only Docker socket mount")
    if runner.get("ports") or runtime.get("network_mode") != "none":
        errors.append("Local Docker sandbox: expected private runner and network-isolated runtime")
    for service in (runner, runtime):
        if service.get("profiles") or not service.get("image") or not service.get("read_only"):
            errors.append("Local Docker sandbox: expected default registry service with read-only root")
    for name in ("local_sandbox_workspace", "local_sandbox_jobs"):
        if not isinstance(volumes.get(name), dict):
            errors.append(f"volumes.{name}: missing named sandbox volume")

    for service_name in SERVICES:
        if not isinstance(services.get(service_name), dict):
            errors.append(f"services.{service_name}: missing")
    for service_name in (INTERNAL_CREDENTIAL_INIT,) + INTERNAL_CREDENTIAL_CONSUMERS:
        if not isinstance(services.get(service_name), dict):
            errors.append(f"services.{service_name}: missing")

    for credential in CREDENTIALS:
        volume_name = credential["volume"]
        if not isinstance(volumes.get(volume_name), dict):
            errors.append(f"volumes.{volume_name}: missing named volume")
    for credential in GENERATED_CREDENTIALS:
        volume_name = credential["volume"]
        if not isinstance(volumes.get(volume_name), dict):
            errors.append(f"volumes.{volume_name}: missing named volume")

    resolved_volume_names: List[str] = []
    for credential in CREDENTIALS + GENERATED_CREDENTIALS:
        volume_name = credential["volume"]
        definition = volumes.get(volume_name)
        if isinstance(definition, dict):
            resolved_name = definition.get("name", volume_name)
            if isinstance(resolved_name, str) and resolved_name:
                resolved_volume_names.append(resolved_name)
    if len(resolved_volume_names) == len(CREDENTIALS + GENERATED_CREDENTIALS) and len(
        set(resolved_volume_names)
    ) != len(CREDENTIALS + GENERATED_CREDENTIALS):
        errors.append("volumes.*.name: credential volumes must be independent")

    init_service = _mapping(services.get(INTERNAL_CREDENTIAL_INIT))
    init_environment = _mapping(init_service.get("environment"))
    if init_service.get("network_mode") != "none":
        errors.append(
            f"services.{INTERNAL_CREDENTIAL_INIT}.network_mode: expected none"
        )
    if str(init_service.get("restart", "")).lower() != "no":
        errors.append(f"services.{INTERNAL_CREDENTIAL_INIT}.restart: expected no")

    configured_workflow_key = init_environment.get(
        "CONFIGURED_WORKFLOW_INTERNAL_API_KEY", ""
    )
    if configured_workflow_key and configured_workflow_key != WORKFLOW_PLACEHOLDER:
        if not _safe_token(configured_workflow_key, 32, 128):
            errors.append(
                f"services.{INTERNAL_CREDENTIAL_INIT}.environment."
                "CONFIGURED_WORKFLOW_INTERNAL_API_KEY: invalid"
            )

    configured_tenant_key = init_environment.get("CONFIGURED_TENANT_KEY", "")
    configured_tenant_secret = init_environment.get("CONFIGURED_TENANT_SECRET", "")
    is_exact_legacy_pair = (
        configured_tenant_key == LEGACY_TENANT_KEY
        and configured_tenant_secret == LEGACY_TENANT_SECRET
    )
    if (configured_tenant_key or configured_tenant_secret) and not is_exact_legacy_pair:
        if not (
            _safe_token(configured_tenant_key, 32, 50)
            and _safe_token(configured_tenant_secret, 32, 50)
            and configured_tenant_key != configured_tenant_secret
            and configured_tenant_key != LEGACY_TENANT_KEY
            and configured_tenant_secret != LEGACY_TENANT_SECRET
        ):
            errors.append(
                f"services.{INTERNAL_CREDENTIAL_INIT}.environment."
                "CONFIGURED_TENANT_KEY/CONFIGURED_TENANT_SECRET: invalid pair"
            )

    command = init_service.get("command")
    command_text = "\n".join(command) if isinstance(command, list) else str(command or "")
    for required_fragment in (
        "umask 077",
        "/dev/urandom",
        "workflow-internal-api-key",
        "tenant-bootstrap.properties",
        "api.url.apiKey=%s",
        "api.url.apiSecret=%s",
    ):
        if required_fragment not in command_text:
            errors.append(
                f"services.{INTERNAL_CREDENTIAL_INIT}.command: missing security primitive"
            )
            break

    for credential in GENERATED_CREDENTIALS:
        volume_name = credential["volume"]
        init_target = credential["init_target"]
        init_mounts = _mounts(init_service, init_target)
        init_mount_field = f"services.{INTERNAL_CREDENTIAL_INIT}.volumes[{init_target}]"
        if len(init_mounts) != 1:
            errors.append(f"{init_mount_field}: missing or duplicated")
        else:
            mount = init_mounts[0]
            if mount.get("type") != "volume" or mount.get("source") != volume_name:
                errors.append(
                    f"{init_mount_field}.source/type: unexpected named volume"
                )
            if mount.get("read_only", False) is True:
                errors.append(f"{init_mount_field}.mode: expected rw")

        consumer_target = credential["consumer_target"]
        credential_consumers = _mapping(credential["consumers"])
        for service_name, expected_environment_value in credential_consumers.items():
            service = _mapping(services.get(service_name))
            environment = _mapping(service.get("environment"))
            matching_mounts = _mounts(service, consumer_target)
            mount_field = f"services.{service_name}.volumes[{consumer_target}]"
            if len(matching_mounts) != 1:
                errors.append(f"{mount_field}: missing or duplicated")
            else:
                mount = matching_mounts[0]
                if mount.get("type") != "volume" or mount.get("source") != volume_name:
                    errors.append(f"{mount_field}.source/type: unexpected named volume")
                if mount.get("read_only", False) is not True:
                    errors.append(f"{mount_field}.mode: expected ro")

            expected_environment = _mapping(expected_environment_value)
            for env_name, expected_path in expected_environment.items():
                if environment.get(env_name) != expected_path:
                    errors.append(
                        f"services.{service_name}.environment.{env_name}: missing or unexpected"
                    )

    for service_name, service in services.items():
        if service_name not in (INTERNAL_CREDENTIAL_INIT, "console-hub") and any(
            mount.get("source") == "console_signing_secrets"
            for mount in service.get("volumes", []) if isinstance(mount, dict)
        ):
            errors.append(f"services.{service_name}.volumes: Console signing key must remain private")

    for service_name in INTERNAL_CREDENTIAL_CONSUMERS:
        service = _mapping(services.get(service_name))
        environment = _mapping(service.get("environment"))
        for env_name in FORBIDDEN_INLINE_CREDENTIALS[service_name]:
            if env_name in environment:
                errors.append(
                    f"services.{service_name}.environment.{env_name}: "
                    "must use generated Secret file/property binding"
                )

        init_dependency = _mapping(
            _mapping(service.get("depends_on")).get(INTERNAL_CREDENTIAL_INIT)
        )
        if init_dependency.get("condition") != "service_completed_successfully":
            errors.append(
                f"services.{service_name}.depends_on.{INTERNAL_CREDENTIAL_INIT}: "
                "expected service_completed_successfully"
            )
        if init_dependency.get("required") is False:
            errors.append(
                f"services.{service_name}.depends_on.{INTERNAL_CREDENTIAL_INIT}."
                "required: must not be false"
            )

    for service_name in SERVICES:
        service = _mapping(services.get(service_name))
        environment = _mapping(service.get("environment"))
        if environment.get("LOCAL_SANDBOX_URL") != "http://local-sandbox-runner:8090":
            errors.append(f"services.{service_name}.environment.LOCAL_SANDBOX_URL: missing sandbox URL")
        if "10001" not in [str(group) for group in service.get("group_add", [])]:
            errors.append(f"services.{service_name}.group_add: missing credential read group")

        for credential in CREDENTIALS:
            init_mounts = _mounts(init_service, credential["init_target"])
            if (
                len(init_mounts) != 1
                or init_mounts[0].get("source") != credential["volume"]
                or init_mounts[0].get("read_only", False)
            ):
                errors.append(
                    f"services.{INTERNAL_CREDENTIAL_INIT}.volumes[{credential['init_target']}]: expected rw credential volume"
                )
            env_name = credential["file_env"]
            if env_name.removesuffix("_FILE") in environment:
                errors.append(
                    f"services.{service_name}.environment.{env_name}: expected file-only credential"
                )
            if environment.get(env_name) != credential["file_path"]:
                errors.append(
                    f"services.{service_name}.environment.{env_name}: missing or unexpected"
                )

            target = credential["target"]
            matching_mounts = _mounts(service, target)
            mount_field = f"services.{service_name}.volumes[{target}]"
            if len(matching_mounts) != 1:
                errors.append(f"{mount_field}: missing or duplicated")
                continue

            mount = matching_mounts[0]
            if mount.get("type") != "volume" or mount.get("source") != credential["volume"]:
                errors.append(f"{mount_field}.source/type: unexpected named volume")

            expected_read_only = True
            actual_read_only = mount.get("read_only", False) is True
            if actual_read_only != expected_read_only:
                expected_mode = "ro" if expected_read_only else "rw"
                errors.append(f"{mount_field}.mode: expected {expected_mode}")

    for service_name in CONSUMERS:
        service = _mapping(services.get(service_name))
        environment = _mapping(service.get("environment"))
        for env_name, expected_url in INTERNAL_URLS.items():
            if environment.get(env_name) != expected_url:
                errors.append(
                    f"services.{service_name}.environment.{env_name}: missing or unexpected"
                )

        hub_dependency = _mapping(
            _mapping(service.get("depends_on")).get("console-hub")
        )
        if hub_dependency.get("condition") != "service_healthy":
            errors.append(
                f"services.{service_name}.depends_on.console-hub: expected service_healthy"
            )
        if hub_dependency.get("required") is False:
            errors.append(
                f"services.{service_name}.depends_on.console-hub.required: must not be false"
            )

    hub = _mapping(services.get("console-hub"))
    # Django settings always include internal service names; blank public hosts
    # intentionally select automatic localhost/IP handling.
    allowed_hosts = ["console-hub", "localhost", "127.0.0.1"] + str(
        _mapping(hub.get("environment")).get("CONSOLE_ALLOWED_HOSTS", "")
    ).split(",")
    for service_name in CONSUMERS:
        environment = _mapping(_mapping(services.get(service_name)).get("environment"))
        for name in (*INTERNAL_URLS, "MODEL_RUNTIME_CONFIG_URL"):
            if name in environment and urlsplit(environment[name]).hostname not in allowed_hosts:
                errors.append("services.console-hub.environment.CONSOLE_ALLOWED_HOSTS: missing internal caller host")
    healthcheck = hub.get("healthcheck")
    healthcheck_field = "services.console-hub.healthcheck"
    if not isinstance(healthcheck, dict):
        errors.append(f"{healthcheck_field}: missing")
    else:
        test = healthcheck.get("test")
        test_is_disabled = (
            isinstance(test, str) and test.strip().upper() == "NONE"
        ) or (
            isinstance(test, list)
            and bool(test)
            and str(test[0]).strip().upper() == "NONE"
        )
        if healthcheck.get("disable") is True or test_is_disabled:
            errors.append(f"{healthcheck_field}: disabled")
        elif test != HUB_HEALTHCHECK_TEST:
            errors.append(f"{healthcheck_field}.test: unexpected command or endpoint")

    return errors


def _set_mount_mode(
    config: MutableMapping[str, Any], service_name: str, target: str, read_only: bool
) -> None:
    service = config["services"][service_name]
    for mount in service["volumes"]:
        if isinstance(mount, dict) and mount.get("target") == target:
            mount["read_only"] = read_only
            return
    raise GateError("negative self-test fixture is incomplete")


def _negative_cases() -> Sequence[Tuple[str, Callable[[MutableMapping[str, Any], str], None], str]]:
    def wrong_token_path(config: MutableMapping[str, Any], marker: str) -> None:
        config["services"]["core-agent"]["environment"][
            "SKILL_SANDBOX_ARTIFACT_UPLOAD_TOKEN_FILE"
        ] = marker

    def missing_token_file(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["core-workflow"]["environment"].pop(
            "SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN_FILE", None
        )

    def missing_console_workflow_key(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["console-hub"]["environment"].pop(
            "WORKFLOW_INTERNAL_API_KEY_FILE", None
        )

    def writable_consumer(config: MutableMapping[str, Any], _marker: str) -> None:
        _set_mount_mode(config, "core-workflow", "/app/secrets/artifact", False)

    def missing_console_tenant_key(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["console-hub"]["environment"].pop("TENANT_SECRET_FILE", None)

    def writable_console(config: MutableMapping[str, Any], _marker: str) -> None:
        _set_mount_mode(config, "console-hub", "/app/secrets/runtime", False)

    def missing_read_group(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["console-hub"].pop("group_add", None)


    def wrong_internal_url(config: MutableMapping[str, Any], marker: str) -> None:
        config["services"]["core-agent"]["environment"][
            "SKILL_SANDBOX_RUNTIME_CONFIG_URL"
        ] = marker

    def merged_volumes(config: MutableMapping[str, Any], _marker: str) -> None:
        artifact_name = config["volumes"]["artifact_upload_secrets"].get(
            "name", "artifact_upload_secrets"
        )
        config["volumes"]["sandbox_runtime_credential_secrets"]["name"] = artifact_name

    def missing_credential_init(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"].pop(INTERNAL_CREDENTIAL_INIT, None)

    def networked_credential_init(
        config: MutableMapping[str, Any], _marker: str
    ) -> None:
        config["services"][INTERNAL_CREDENTIAL_INIT]["network_mode"] = "default"

    def readonly_credential_init_volume(
        config: MutableMapping[str, Any], _marker: str
    ) -> None:
        _set_mount_mode(config, INTERNAL_CREDENTIAL_INIT, "/secrets/workflow", True)

    def writable_generated_consumer(
        config: MutableMapping[str, Any], _marker: str
    ) -> None:
        _set_mount_mode(config, "core-agent", "/app/secrets/tenant", False)

    def wrong_generated_file_path(
        config: MutableMapping[str, Any], marker: str
    ) -> None:
        config["services"]["core-workflow"]["environment"][
            "APP_MANAGE_PLAT_SECRET_FILE"
        ] = marker

    def inline_generated_credential(
        config: MutableMapping[str, Any], marker: str
    ) -> None:
        config["services"]["core-agent"]["environment"]["APP_AUTH_SECRET"] = marker

    def missing_credential_init_dependency(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["core-tenant"]["depends_on"].pop(INTERNAL_CREDENTIAL_INIT, None)

    def wrong_credential_init_dependency(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["console-hub"]["depends_on"][INTERNAL_CREDENTIAL_INIT]["condition"] = (
            "service_started"
        )

    def merged_generated_volumes(config: MutableMapping[str, Any], _marker: str) -> None:
        workflow_name = config["volumes"]["workflow_internal_secrets"].get(
            "name", "workflow_internal_secrets"
        )
        config["volumes"]["tenant_bootstrap_secrets"]["name"] = workflow_name

    def missing_hub_app_api_binding(
        config: MutableMapping[str, Any], _marker: str
    ) -> None:
        command = config["services"][INTERNAL_CREDENTIAL_INIT]["command"]
        command[-1] = command[-1].replace("api.url.apiKey=%s", "api.url.otherKey=%s")

    def disabled_healthcheck(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["console-hub"]["healthcheck"] = {"disable": True}

    def missing_hub_dependency(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["core-workflow"]["depends_on"].pop("console-hub", None)

    def optional_hub_dependency(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["core-agent"]["depends_on"]["console-hub"][
            "required"
        ] = False

    def wrong_hub_healthcheck_endpoint(
        config: MutableMapping[str, Any], _marker: str
    ) -> None:
        config["services"]["console-hub"]["healthcheck"]["test"] = [
            "CMD-SHELL",
            "curl --fail --silent --show-error http://localhost:8080/not-health >/dev/null",
        ]

    def noop_hub_healthcheck(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["console-hub"]["healthcheck"]["test"] = [
            "CMD",
            "true",
        ]

    def writable_console_key(config: MutableMapping[str, Any], _marker: str) -> None:
        _set_mount_mode(config, "console-hub", "/app/secrets/console", False)

    def missing_console_key_file(config: MutableMapping[str, Any], _marker: str) -> None:
        config["services"]["console-hub"]["environment"].pop("CONSOLE_SECRET_KEY_FILE", None)

    def inline_console_key(config: MutableMapping[str, Any], marker: str) -> None:
        config["services"]["console-hub"]["environment"]["CONSOLE_SECRET_KEY"] = marker

    return (
        ("writable-console-key", writable_console_key, "services.console-hub.volumes[/app/secrets/console].mode"),
        ("missing-console-key-file", missing_console_key_file, "services.console-hub.environment.CONSOLE_SECRET_KEY_FILE"),
        ("inline-console-key", inline_console_key, "services.console-hub.environment.CONSOLE_SECRET_KEY"),
        (
            "missing-console-workflow-key-file",
            missing_console_workflow_key,
            "services.console-hub.environment.WORKFLOW_INTERNAL_API_KEY_FILE",
        ),
        (
            "missing-console-tenant-secret-file",
            missing_console_tenant_key,
            "services.console-hub.environment.TENANT_SECRET_FILE",
        ),
        (
            "wrong-token-file-path",
            wrong_token_path,
            "services.core-agent.environment.SKILL_SANDBOX_ARTIFACT_UPLOAD_TOKEN_FILE",
        ),
        (
            "missing-token-file",
            missing_token_file,
            "services.core-workflow.environment.SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN_FILE",
        ),
        (
            "writable-consumer-volume",
            writable_consumer,
            "services.core-workflow.volumes[/app/secrets/artifact].mode",
        ),
        (
            "writable-console-volume",
            writable_console,
            "services.console-hub.volumes[/app/secrets/runtime].mode",
        ),
        ("missing-credential-read-group", missing_read_group, "services.console-hub.group_add"),
        (
            "wrong-internal-url",
            wrong_internal_url,
            "services.core-agent.environment.SKILL_SANDBOX_RUNTIME_CONFIG_URL",
        ),
        ("merged-named-volumes", merged_volumes, "volumes.*.name"),
        (
            "missing-credential-init",
            missing_credential_init,
            f"services.{INTERNAL_CREDENTIAL_INIT}",
        ),
        (
            "networked-credential-init",
            networked_credential_init,
            f"services.{INTERNAL_CREDENTIAL_INIT}.network_mode",
        ),
        (
            "readonly-credential-init-volume",
            readonly_credential_init_volume,
            f"services.{INTERNAL_CREDENTIAL_INIT}.volumes[/secrets/workflow].mode",
        ),
        (
            "writable-generated-consumer",
            writable_generated_consumer,
            "services.core-agent.volumes[/app/secrets/tenant].mode",
        ),
        (
            "wrong-generated-file-path",
            wrong_generated_file_path,
            "services.core-workflow.environment.APP_MANAGE_PLAT_SECRET_FILE",
        ),
        (
            "inline-generated-credential",
            inline_generated_credential,
            "services.core-agent.environment.APP_AUTH_SECRET",
        ),
        (
            "missing-credential-init-dependency",
            missing_credential_init_dependency,
            f"services.core-tenant.depends_on.{INTERNAL_CREDENTIAL_INIT}",
        ),
        (
            "wrong-credential-init-dependency",
            wrong_credential_init_dependency,
            f"services.console-hub.depends_on.{INTERNAL_CREDENTIAL_INIT}",
        ),
        (
            "merged-generated-volumes",
            merged_generated_volumes,
            "volumes.*.name",
        ),
        (
            "missing-hub-app-api-binding",
            missing_hub_app_api_binding,
            f"services.{INTERNAL_CREDENTIAL_INIT}.command",
        ),
        (
            "disabled-hub-healthcheck",
            disabled_healthcheck,
            "services.console-hub.healthcheck",
        ),
        (
            "missing-healthy-hub-dependency",
            missing_hub_dependency,
            "services.core-workflow.depends_on.console-hub",
        ),
        (
            "optional-healthy-hub-dependency",
            optional_hub_dependency,
            "services.core-agent.depends_on.console-hub.required",
        ),
        (
            "wrong-hub-healthcheck-endpoint",
            wrong_hub_healthcheck_endpoint,
            "services.console-hub.healthcheck.test",
        ),
        (
            "noop-hub-healthcheck",
            noop_hub_healthcheck,
            "services.console-hub.healthcheck.test",
        ),
    )


def run_negative_self_tests(config: Mapping[str, Any]) -> None:
    marker = "negative-self-test-sensitive-marker"
    for case_name, mutate, expected_field in _negative_cases():
        candidate = copy.deepcopy(config)
        if not isinstance(candidate, dict):
            raise GateError("negative self-test fixture is incomplete")

        # A marker models unrelated sensitive environment data. Validation
        # diagnostics must never serialize it, even when the candidate fails.
        candidate["services"]["console-hub"]["environment"][
            "SKILL_SANDBOX_ARTIFACT_UPLOAD_TOKEN"
        ] = marker
        mutate(candidate, marker)
        errors = validate_contract(candidate)
        if not any(error.startswith(expected_field) for error in errors):
            raise GateError(f"negative self-test did not fail: {case_name}")
        if marker in "\n".join(errors):
            raise GateError(f"negative self-test diagnostics were unsafe: {case_name}")


def exercise_shell_credential_lifecycle(config: Mapping[str, Any]) -> None:
    """Run the rendered initializer logic against an isolated temporary directory."""

    service = _mapping(_mapping(config.get("services")).get(INTERNAL_CREDENTIAL_INIT))
    command = service.get("command")
    if not isinstance(command, list) or len(command) < 3 or not isinstance(command[2], str):
        raise GateError("credential lifecycle shell command is incomplete")

    with tempfile.TemporaryDirectory(prefix="astron-credential-") as temporary:
        root = Path(temporary)
        workflow_directory = root / "workflow"
        tenant_directory = root / "tenant"
        sandbox_files = (
            root / "artifact" / "artifact-upload-token",
            root / "runtime" / "sandbox-runtime-credential-token",
        )
        script = command[2].replace("$$", "$")
        script = script.replace("/secrets/link", str(root / "link"))
        script = script.replace("/secrets/workflow", str(workflow_directory))
        script = script.replace("/secrets/tenant", str(tenant_directory))
        script = script.replace("/secrets/artifact", str(root / "artifact"))
        script = script.replace("/secrets/runtime", str(root / "runtime"))
        script = script.replace("/secrets/console", str(root / "console"))
        console_file = root / "console" / "secret-key"
        # Unprivileged host tests cover bytes/modes, not kernel ownership. The
        # Docker lifecycle below executes the unmodified chown as root and reads
        # the volume from UID/GID 10001; it is required in the Linux CI gate.
        script = 'chown() { [ "$1" = "0:10001" ]; }\n' + script

        def run_initializer(
            environment: Mapping[str, str], should_succeed: bool
        ) -> None:
            completed = subprocess.run(
                ["/bin/sh", "-ec", script],
                cwd=temporary,
                env={
                    **os.environ,
                    "CONFIGURED_CONSOLE_SECRET_KEY": "",
                    "CONFIGURED_ARTIFACT_TOKEN": "",
                    "CONFIGURED_RUNTIME_TOKEN": "",
                    **environment,
                },
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                universal_newlines=True,
                check=False,
            )
            if (completed.returncode == 0) != should_succeed:
                expectation = "succeed" if should_succeed else "fail"
                raise GateError(
                    f"credential shell lifecycle initializer did not {expectation}"
                )

        def read_single_line(path: Path) -> str:
            if not path.is_file() or path.is_symlink():
                raise GateError("credential shell lifecycle file is missing")
            if path.stat().st_mode & 0o777 != 0o444:
                raise GateError("credential shell lifecycle file mode is not read-only")
            lines = path.read_text().splitlines()
            if len(lines) != 1:
                raise GateError("credential shell lifecycle token file is malformed")
            return lines[0]

        def read_properties(path: Path) -> Mapping[str, str]:
            if not path.is_file() or path.is_symlink():
                raise GateError("credential shell lifecycle properties are missing")
            if path.stat().st_mode & 0o777 != 0o444:
                raise GateError("credential shell lifecycle properties are writable")
            result = {}
            for line in path.read_text().splitlines():
                if "=" not in line:
                    raise GateError(
                        "credential shell lifecycle properties are malformed"
                    )
                key, value = line.split("=", 1)
                if not key or key in result:
                    raise GateError(
                        "credential shell lifecycle properties are duplicated"
                    )
                result[key] = value
            return result

        def snapshot() -> Tuple[str, str, str]:
            workflow_key = read_single_line(
                workflow_directory / "workflow-internal-api-key"
            )
            tenant_key = read_single_line(tenant_directory / "tenant-key")
            tenant_secret = read_single_line(tenant_directory / "tenant-secret")
            if not _safe_token(workflow_key, 32, 128):
                raise GateError("credential shell lifecycle workflow key is invalid")
            if not (
                _safe_token(tenant_key, 32, 50)
                and _safe_token(tenant_secret, 32, 50)
                and tenant_key != tenant_secret
                and tenant_key != LEGACY_TENANT_KEY
                and tenant_secret != LEGACY_TENANT_SECRET
            ):
                raise GateError("credential shell lifecycle tenant pair is invalid")
            if workflow_key == WORKFLOW_PLACEHOLDER:
                raise GateError(
                    "credential shell lifecycle reused workflow placeholder"
                )

            workflow_properties = read_properties(
                workflow_directory / "workflow-internal.properties"
            )
            tenant_properties = read_properties(
                tenant_directory / "tenant-bootstrap.properties"
            )
            if workflow_properties != {"workflow.internal-api-key": workflow_key}:
                raise GateError("credential shell lifecycle workflow binding mismatch")
            expected_tenant_properties = {
                "api.url.tenantId": "680ab54f",
                "api.url.tenantKey": tenant_key,
                "api.url.tenantSecret": tenant_secret,
                "api.url.apiKey": tenant_key,
                "api.url.apiSecret": tenant_secret,
                "common.appid": "680ab54f",
                "common.apiKey": tenant_key,
                "common.apiSecret": tenant_secret,
                "maas.appId": "680ab54f",
                "maas.apiKey": tenant_key,
                "maas.apiSecret": tenant_secret,
                "maas.consumerId": "680ab54f",
                "maas.consumerKey": tenant_key,
                "maas.consumerSecret": tenant_secret,
            }
            if tenant_properties != expected_tenant_properties:
                raise GateError("credential shell lifecycle tenant binding mismatch")
            return (
                hashlib.sha256(workflow_key.encode()).hexdigest(),
                hashlib.sha256(tenant_key.encode()).hexdigest(),
                hashlib.sha256(tenant_secret.encode()).hexdigest(),
            )

        empty_environment = {
            "CONFIGURED_WORKFLOW_INTERNAL_API_KEY": "",
            "CONFIGURED_TENANT_KEY": "",
            "CONFIGURED_TENANT_SECRET": "",
        }
        run_initializer(empty_environment, True)
        initial_snapshot = snapshot()
        run_initializer(empty_environment, True)
        if snapshot() != initial_snapshot:
            raise GateError("credential shell lifecycle did not reuse generated values")

        def console_snapshot() -> bytes:
            if (
                console_file.stat().st_mode & 0o777 != 0o440
                or console_file.parent.stat().st_mode & 0o777 != 0o750
            ):
                raise GateError("Console signing key permissions are incorrect")
            value = console_file.read_bytes()
            if len(value.strip()) < 50 or len(value.splitlines()) != 1:
                raise GateError("Console signing key is malformed")
            return value

        first_console = console_snapshot()
        run_initializer(empty_environment, True)
        if console_snapshot() != first_console:
            raise GateError("Console signing key changed on restart")
        run_initializer({**empty_environment, "CONFIGURED_CONSOLE_SECRET_KEY": "X" * 64}, False)
        if console_snapshot() != first_console:
            raise GateError("conflicting Console override changed the signing key")
        console_file.unlink()
        # Import an existing deployment key, including punctuation used by Django.
        existing_key = "existing-deployment-secret-!@#$%^&*()_+" * 2
        override = {**empty_environment, "CONFIGURED_CONSOLE_SECRET_KEY": existing_key}
        run_initializer(override, True)
        imported_console = console_snapshot()
        if imported_console != (existing_key + "\n").encode():
            raise GateError("Console environment signing key was not imported")
        run_initializer(override, True)
        run_initializer(empty_environment, True)
        if console_snapshot() != imported_console:
            raise GateError("imported Console key changed after removing the override")
        for invalid in ("short", "X" * 64 + "\nY"):
            console_file.unlink(missing_ok=True)
            run_initializer({**empty_environment, "CONFIGURED_CONSOLE_SECRET_KEY": invalid}, False)
            if console_file.exists():
                raise GateError("invalid Console signing key was persisted")
        console_file.symlink_to(sandbox_files[0])
        run_initializer(empty_environment, False)
        console_file.unlink()
        console_file.write_text("corrupt")
        run_initializer(empty_environment, False)
        if console_file.read_text() != "corrupt":
            raise GateError("corrupt Console key was silently rotated")
        console_file.unlink()
        run_initializer(empty_environment, True)

        def sandbox_snapshot() -> Tuple[bytes, ...]:
            for path in sandbox_files:
                if (
                    path.stat().st_mode & 0o777 != 0o440
                    or path.parent.stat().st_mode & 0o777 != 0o750
                ):
                    raise GateError("sandbox credential permissions are incorrect")
            return tuple(path.read_bytes() for path in sandbox_files)

        generated_sandbox = sandbox_snapshot()
        if len(set(generated_sandbox)) != 2 or any(
            len(value.strip()) < 32 for value in generated_sandbox
        ):
            raise GateError("sandbox generated credentials are missing or not independent")
        # Simulate the exact old Java modes and retain bytes including newline.
        retained_sandbox = (b"A" * 64 + b"\n", b"R" * 64 + b"\n")
        for path, value in zip(sandbox_files, retained_sandbox):
            path.chmod(0o600)
            path.write_bytes(value)
            path.parent.chmod(0o700)
        run_initializer(empty_environment, True)
        if sandbox_snapshot() != retained_sandbox:
            raise GateError("sandbox migration changed retained credential bytes")
        run_initializer({**empty_environment, "CONFIGURED_ARTIFACT_TOKEN": "X" * 64}, False)
        if sandbox_snapshot() != retained_sandbox:
            raise GateError("conflicting sandbox override changed retained credentials")

        legacy_files = (
            (workflow_directory / "workflow-internal-api-key", WORKFLOW_PLACEHOLDER),
            (tenant_directory / "tenant-key", LEGACY_TENANT_KEY),
            (tenant_directory / "tenant-secret", LEGACY_TENANT_SECRET),
        )
        for path, value in legacy_files:
            path.chmod(0o600)
            path.write_text(f"{value}\n")
        legacy_environment = {
            "CONFIGURED_WORKFLOW_INTERNAL_API_KEY": WORKFLOW_PLACEHOLDER,
            "CONFIGURED_TENANT_KEY": LEGACY_TENANT_KEY,
            "CONFIGURED_TENANT_SECRET": LEGACY_TENANT_SECRET,
        }
        run_initializer(legacy_environment, True)
        snapshot()

        workflow_override = "W" * 64
        tenant_key_override = "K" * 48
        tenant_secret_override = "S" * 48
        override_environment = {
            "CONFIGURED_WORKFLOW_INTERNAL_API_KEY": workflow_override,
            "CONFIGURED_TENANT_KEY": tenant_key_override,
            "CONFIGURED_TENANT_SECRET": tenant_secret_override,
        }
        override_snapshot = (
            hashlib.sha256(workflow_override.encode()).hexdigest(),
            hashlib.sha256(tenant_key_override.encode()).hexdigest(),
            hashlib.sha256(tenant_secret_override.encode()).hexdigest(),
        )
        run_initializer(override_environment, True)
        if snapshot() != override_snapshot:
            raise GateError("credential shell lifecycle did not persist overrides")
        run_initializer(empty_environment, True)
        if snapshot() != override_snapshot:
            raise GateError("credential shell lifecycle did not reuse overrides")

        invalid_environment = {
            "CONFIGURED_WORKFLOW_INTERNAL_API_KEY": "",
            "CONFIGURED_TENANT_KEY": tenant_key_override,
            "CONFIGURED_TENANT_SECRET": "",
        }
        run_initializer(invalid_environment, False)
        if snapshot() != override_snapshot:
            raise GateError("incomplete tenant pair changed persisted credentials")

        mixed_legacy_environment = {
            "CONFIGURED_WORKFLOW_INTERNAL_API_KEY": "",
            "CONFIGURED_TENANT_KEY": LEGACY_TENANT_KEY,
            "CONFIGURED_TENANT_SECRET": tenant_secret_override,
        }
        run_initializer(mixed_legacy_environment, False)
        if snapshot() != override_snapshot:
            raise GateError("mixed legacy tenant pair changed persisted credentials")


def _run_quiet(
    command: Sequence[str],
    cwd: Path,
    environment: Optional[Mapping[str, str]] = None,
) -> subprocess.CompletedProcess[str]:
    merged_environment = os.environ.copy()
    if environment:
        merged_environment.update(environment)
    return subprocess.run(
        list(command),
        cwd=str(cwd),
        env=merged_environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        universal_newlines=True,
        check=False,
        timeout=180,
    )


def _credential_environment(
    workflow_key: str = "", tenant_key: str = "", tenant_secret: str = ""
) -> Mapping[str, str]:
    return {
        "CONSOLE_SECRET_KEY": "",
        "WORKFLOW_INTERNAL_API_KEY": workflow_key,
        "TENANT_KEY": tenant_key,
        "TENANT_SECRET": tenant_secret,
        "SKILL_SANDBOX_ARTIFACT_UPLOAD_TOKEN": "",
        "SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN": "",
    }


_SNAPSHOT_SCRIPT = r"""
safe_token() {
  value="$1"
  min_length="$2"
  max_length="$3"
  [ "${#value}" -ge "$min_length" ] || return 1
  [ "${#value}" -le "$max_length" ] || return 1
  case "$value" in *[!A-Za-z0-9._~-]*) return 1 ;; esac
}

workflow_file=/secrets/workflow/workflow-internal-api-key
workflow_properties=/secrets/workflow/workflow-internal.properties
tenant_key_file=/secrets/tenant/tenant-key
tenant_secret_file=/secrets/tenant/tenant-secret
tenant_properties=/secrets/tenant/tenant-bootstrap.properties

for file in \
  "$workflow_file" "$workflow_properties" "$tenant_key_file" \
  "$tenant_secret_file" "$tenant_properties"
do
  [ -f "$file" ] && [ ! -L "$file" ] || exit 20
  [ "$(stat -c '%a' "$file")" = 444 ] || exit 21
done

workflow_key="$(sed -n '1p' "$workflow_file")"
tenant_key="$(sed -n '1p' "$tenant_key_file")"
tenant_secret="$(sed -n '1p' "$tenant_secret_file")"
safe_token "$workflow_key" 32 128 || exit 22
safe_token "$tenant_key" 32 50 || exit 23
safe_token "$tenant_secret" 32 50 || exit 24
[ "$tenant_key" != "$tenant_secret" ] || exit 25
[ "$workflow_key" != 'CHANGE_ME_WORKFLOW_INTERNAL_API_KEY' ] || exit 26
[ "$tenant_key" != '7b709739e8da44536127a333c7603a83' ] || exit 27
[ "$tenant_secret" != 'NjhmY2NmM2NkZDE4MDFlNmM5ZjcyZjMy' ] || exit 28

grep -Fqx "workflow.internal-api-key=$workflow_key" "$workflow_properties" || exit 29
grep -Fqx 'api.url.tenantId=680ab54f' "$tenant_properties" || exit 30
grep -Fqx "api.url.tenantKey=$tenant_key" "$tenant_properties" || exit 31
grep -Fqx "api.url.tenantSecret=$tenant_secret" "$tenant_properties" || exit 32
grep -Fqx "api.url.apiKey=$tenant_key" "$tenant_properties" || exit 33
grep -Fqx "api.url.apiSecret=$tenant_secret" "$tenant_properties" || exit 34
grep -Fqx 'common.appid=680ab54f' "$tenant_properties" || exit 35
grep -Fqx "common.apiKey=$tenant_key" "$tenant_properties" || exit 36
grep -Fqx "common.apiSecret=$tenant_secret" "$tenant_properties" || exit 37
grep -Fqx 'maas.appId=680ab54f' "$tenant_properties" || exit 38
grep -Fqx "maas.apiKey=$tenant_key" "$tenant_properties" || exit 39
grep -Fqx "maas.apiSecret=$tenant_secret" "$tenant_properties" || exit 40
grep -Fqx 'maas.consumerId=680ab54f' "$tenant_properties" || exit 41
grep -Fqx "maas.consumerKey=$tenant_key" "$tenant_properties" || exit 42
grep -Fqx "maas.consumerSecret=$tenant_secret" "$tenant_properties" || exit 43

token_hash() {
  printf '%s' "$1" | sha256sum | cut -d ' ' -f 1
}
token_hash "$workflow_key"
token_hash "$tenant_key"
token_hash "$tenant_secret"
"""


def exercise_credential_lifecycle(compose_file: Path) -> None:
    """Exercise generated credential volumes without starting the full stack."""

    compose_command = list(_select_compose_command(compose_file))
    project_name = f"astroncredentialtest{uuid.uuid4().hex[:12]}"
    prefix = compose_command + [
        "--project-name",
        project_name,
        "-f",
        compose_file.name,
    ]
    cwd = compose_file.parent

    def run_initializer(environment: Mapping[str, str], should_succeed: bool) -> None:
        completed = _run_quiet(
            prefix + ["run", "--rm", "--no-deps", INTERNAL_CREDENTIAL_INIT],
            cwd,
            environment,
        )
        if (completed.returncode == 0) != should_succeed:
            expectation = "succeed" if should_succeed else "fail"
            raise GateError(
                f"credential lifecycle initializer did not {expectation} as expected"
            )

    def run_volume_script(script: str, user: str = "0:0") -> subprocess.CompletedProcess[str]:
        return _run_quiet(
            prefix
            + [
                "run",
                "--rm",
                "--no-deps",
                "--user",
                user,
                "--entrypoint",
                "/bin/sh",
                INTERNAL_CREDENTIAL_INIT,
                "-ec",
                script,
            ],
            cwd,
            _credential_environment(),
        )

    def snapshot() -> Tuple[str, str, str]:
        completed = run_volume_script(_SNAPSHOT_SCRIPT)
        if completed.returncode != 0:
            raise GateError("credential lifecycle volume validation failed")
        hashes = [
            line.strip()
            for line in completed.stdout.splitlines()
            if re.fullmatch(r"[0-9a-f]{64}", line.strip())
        ]
        if len(hashes) != 3:
            raise GateError("credential lifecycle snapshot was incomplete")
        return hashes[0], hashes[1], hashes[2]

    empty_environment = _credential_environment()
    try:
        run_initializer(empty_environment, True)
        sandbox_read = r"""
for directory in /secrets/artifact /secrets/runtime; do
  [ "$(stat -c '%u:%g:%a' "$directory")" = '0:10001:750' ] || exit 50
done
for file in /secrets/artifact/artifact-upload-token /secrets/runtime/sandbox-runtime-credential-token; do
  [ "$(stat -c '%u:%g:%a' "$file")" = '0:10001:440' ] || exit 51
  [ -r "$file" ] && [ ! -w "$file" ] || exit 52
  [ "$(wc -c < "$file")" -ge 32 ] || exit 53
  sha256sum "$file" | cut -d ' ' -f 1
done
"""

        def sandbox_snapshot() -> str:
            # Actual kernel access checks for Console and a different consumer UID.
            console = run_volume_script(sandbox_read, "10001:10001")
            consumer = run_volume_script(sandbox_read, "20002:10001")
            if console.returncode or consumer.returncode or console.stdout != consumer.stdout:
                raise GateError("sandbox credentials are not readable by non-root consumers")
            hashes = console.stdout.splitlines()
            if len(hashes) != 2 or hashes[0] == hashes[1]:
                raise GateError("sandbox credentials are not independent")
            return console.stdout

        console_read = r"""
[ "$(stat -c '%u:%g:%a' /secrets/console)" = '0:10001:750' ] || exit 54
file=/secrets/console/secret-key
[ "$(stat -c '%u:%g:%a' "$file")" = '0:10001:440' ] || exit 55
[ -r "$file" ] && [ ! -w "$file" ] || exit 56
[ "$(wc -c < "$file")" -ge 50 ] || exit 57
sha256sum "$file" | cut -d ' ' -f 1
"""
        def console_snapshot() -> str:
            completed = run_volume_script(console_read, "10001:10001")
            if completed.returncode or not re.fullmatch(r"[0-9a-f]{64}\n", completed.stdout):
                raise GateError("Console signing key must be readable only through its restricted group")
            outsider = run_volume_script("test ! -r /secrets/console/secret-key", "20002:20002")
            if outsider.returncode:
                raise GateError("Console signing key is readable outside its group")
            return completed.stdout

        first_console = console_snapshot()
        first_sandbox = sandbox_snapshot()
        first_snapshot = snapshot()
        run_initializer(empty_environment, True)
        if snapshot() != first_snapshot:
            raise GateError("generated credentials were not reused on restart")
        if console_snapshot() != first_console:
            raise GateError("Console signing key changed on restart")
        run_initializer({**empty_environment, "CONSOLE_SECRET_KEY": "X" * 64}, False)
        if console_snapshot() != first_console:
            raise GateError("Console conflicting override changed the signing key")
        if sandbox_snapshot() != first_sandbox:
            raise GateError("sandbox generated credentials changed on restart")

        # Reproduce the old Java root-owned 0700/0600 volume state exactly.
        seeded = run_volume_script("""
chmod 0600 /secrets/artifact/artifact-upload-token /secrets/runtime/sandbox-runtime-credential-token
printf '%s\\n' 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' > /secrets/artifact/artifact-upload-token
printf '%s\\n' 'RRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRR' > /secrets/runtime/sandbox-runtime-credential-token
chown -R 0:0 /secrets/artifact /secrets/runtime
chmod 0700 /secrets/artifact /secrets/runtime
""")
        if seeded.returncode:
            raise GateError("old sandbox volume fixture setup failed")
        run_initializer(empty_environment, True)
        expected_sandbox = (
            "\n".join(hashlib.sha256(value * 64 + b"\n").hexdigest() for value in (b"A", b"R"))
            + "\n"
        )
        if sandbox_snapshot() != expected_sandbox:
            raise GateError("sandbox migration changed old token bytes")
        run_initializer(
            {**empty_environment, "SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN": "X" * 64}, False
        )
        if sandbox_snapshot() != expected_sandbox:
            raise GateError("sandbox conflict changed old token bytes")

        seed_legacy = f"""
umask 077
mkdir -p /secrets/workflow /secrets/tenant
printf '%s\\n' '{WORKFLOW_PLACEHOLDER}' > /secrets/workflow/workflow-internal-api-key
printf '%s\\n' '{LEGACY_TENANT_KEY}' > /secrets/tenant/tenant-key
printf '%s\\n' '{LEGACY_TENANT_SECRET}' > /secrets/tenant/tenant-secret
"""
        seeded = run_volume_script(seed_legacy)
        if seeded.returncode != 0:
            raise GateError("credential lifecycle legacy fixture setup failed")
        run_initializer(
            _credential_environment(
                WORKFLOW_PLACEHOLDER, LEGACY_TENANT_KEY, LEGACY_TENANT_SECRET
            ),
            True,
        )
        rotated_snapshot = snapshot()
        legacy_hashes = (
            hashlib.sha256(WORKFLOW_PLACEHOLDER.encode()).hexdigest(),
            hashlib.sha256(LEGACY_TENANT_KEY.encode()).hexdigest(),
            hashlib.sha256(LEGACY_TENANT_SECRET.encode()).hexdigest(),
        )
        if rotated_snapshot == legacy_hashes:
            raise GateError("published legacy credentials were not rotated")

        workflow_override = "W" * 64
        tenant_key_override = "K" * 48
        tenant_secret_override = "S" * 48
        override_environment = _credential_environment(
            workflow_override, tenant_key_override, tenant_secret_override
        )
        expected_override_hashes = (
            hashlib.sha256(workflow_override.encode()).hexdigest(),
            hashlib.sha256(tenant_key_override.encode()).hexdigest(),
            hashlib.sha256(tenant_secret_override.encode()).hexdigest(),
        )
        run_initializer(override_environment, True)
        if snapshot() != expected_override_hashes:
            raise GateError("explicit credential overrides were not persisted")
        run_initializer(empty_environment, True)
        if snapshot() != expected_override_hashes:
            raise GateError("persisted credential overrides were not reused")

        run_initializer(_credential_environment("", tenant_key_override, ""), False)
        if snapshot() != expected_override_hashes:
            raise GateError("an incomplete tenant override changed persisted data")

        run_initializer(
            _credential_environment("", LEGACY_TENANT_KEY, tenant_secret_override),
            False,
        )
        if snapshot() != expected_override_hashes:
            raise GateError("a mixed legacy tenant override changed persisted data")
    finally:
        _run_quiet(
            prefix + ["down", "--volumes", "--remove-orphans"],
            cwd,
            empty_environment,
        )


def _parse_args(argv: Sequence[str]) -> argparse.Namespace:
    default_compose_file = (
        Path(__file__).resolve().parent.parent / "docker-compose.yaml"
    )
    parser = argparse.ArgumentParser(
        description="Verify sandbox credential and health contracts in rendered Compose JSON."
    )
    parser.add_argument(
        "--compose-file",
        type=Path,
        default=default_compose_file,
        help="Compose entrypoint (default: docker-compose.yaml next to scripts/)",
    )
    parser.add_argument(
        "--exercise-credential-lifecycle",
        action="store_true",
        help=(
            "Use a temporary Compose project to verify generation, reuse, "
            "legacy rotation, explicit overrides, and invalid-pair rejection"
        ),
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = _parse_args(argv if argv is not None else sys.argv[1:])
    compose_file = args.compose_file.expanduser().resolve()
    if not compose_file.is_file():
        print("security contract gate: FAIL: compose file is missing", file=sys.stderr)
        return 1

    try:
        validate_zero_configuration(compose_file)
        validate_workflow_mcp_routing(compose_file)
        validate_builtin_tool_overrides(compose_file)
        config = _render_compose(compose_file)
        errors = validate_contract(config)
        if errors:
            for error in errors:
                print(f"security contract gate: FAIL: {error}", file=sys.stderr)
            return 1
        run_negative_self_tests(config)
        public_hosts = "public.example.org,198.51.100.8"
        public_config = _render_compose(compose_file, {"CONSOLE_ALLOWED_HOSTS": public_hosts})
        if public_config["services"]["console-hub"]["environment"]["CONSOLE_ALLOWED_HOSTS"] != public_hosts:
            raise GateError("configured public hosts were not preserved")
        tenant_config = _render_compose(compose_file, {
            "CORE_TENANT_PORT": "15052", "TENANT_URL": "",
        })
        if tenant_config["services"]["console-hub"]["environment"].get("TENANT_URL") != "http://core-tenant:15052":
            raise GateError("Console tenant URL must follow CORE_TENANT_PORT")
        override_config = _render_compose(compose_file, {
            "TENANT_URL": "https://tenant.example.org", "CORE_TENANT_PORT": "15052",
        })
        if override_config["services"]["console-hub"]["environment"].get("TENANT_URL") != "https://tenant.example.org":
            raise GateError("explicit Console tenant URL was not preserved")
        exercise_shell_credential_lifecycle(config)
        if args.exercise_credential_lifecycle:
            exercise_credential_lifecycle(compose_file)
    except GateError as exc:
        print(f"security contract gate: FAIL: {exc}", file=sys.stderr)
        return 1
    except Exception:
        # Never serialize an unexpected object which could include rendered env.
        print(
            "security contract gate: FAIL: internal validation error", file=sys.stderr
        )
        return 1

    print(
        "security contract gate: PASS "
        f"(5 services, 5 independent credential volumes, "
        f"{len(_negative_cases())} negative cases, bare Compose, shell lifecycle exercised"
        + (
            ", credential lifecycle exercised"
            if args.exercise_credential_lifecycle
            else ""
        )
        + ")"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
