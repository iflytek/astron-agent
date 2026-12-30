"""Security regression tests for connection-bound outbound URL validation."""

import ipaddress
import socket

import pytest
from plugin.link.infra.tool_exector.ssrf_guard import (
    OutboundPolicy,
    OutboundPolicyError,
    create_socket_factory,
    ensure_same_origin,
    validate_resolved_destination,
    validate_resolved_destination_async,
)

SECURITY_SETTINGS = (
    "SEGMENT_BLACK_LIST",
    "IP_BLACK_LIST",
    "IP_WHITE_LIST",
    "DOMAIN_BLACK_LIST",
    "PRIVATE_ENDPOINT_ALLOW_LIST",
)


@pytest.fixture(autouse=True)
def clear_security_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    """Give every test a deterministic, empty outbound policy."""
    for setting in SECURITY_SETTINGS:
        monkeypatch.delenv(setting, raising=False)


def ipv4_addr_info(address: str, port: int = 80) -> tuple:
    """Build the sockaddr tuple supplied to aiohttp socket factories."""
    return (
        socket.AF_INET,
        socket.SOCK_STREAM,
        socket.IPPROTO_TCP,
        "",
        (address, port),
    )


def ipv6_addr_info(address: str, port: int = 80) -> tuple:
    """Build an IPv6 sockaddr tuple supplied to aiohttp socket factories."""
    return (
        socket.AF_INET6,
        socket.SOCK_STREAM,
        socket.IPPROTO_TCP,
        "",
        (address, port, 0, 0),
    )


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1/internal",
        "http://10.0.0.1/internal",
        "http://169.254.169.254/latest/meta-data",
        "http://100.64.0.1/internal",
        "http://[::1]/internal",
        "http://[fc00::1]/internal",
        "http://[::ffff:127.0.0.1]/internal",
    ],
)
def test_literal_restricted_addresses_are_rejected(url: str) -> None:
    policy = OutboundPolicy.from_environment()

    with pytest.raises(OutboundPolicyError):
        policy.validate_url(url)


def test_resolved_hostname_is_rejected_when_every_address_is_restricted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    policy = OutboundPolicy.from_environment()
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda *_args, **_kwargs: (ipv4_addr_info("10.0.0.8", 443),),
    )

    with pytest.raises(OutboundPolicyError):
        validate_resolved_destination("https://public.example/mcp", policy)


def test_resolved_hostname_is_accepted_when_addresses_are_global(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    policy = OutboundPolicy.from_environment()
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda *_args, **_kwargs: (ipv4_addr_info("8.8.8.8", 443),),
    )

    parsed = validate_resolved_destination("https://public.example/mcp", policy)
    assert parsed.hostname == "public.example"


def test_unresolved_hostname_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    policy = OutboundPolicy.from_environment()

    def raise_gaierror(*_args: object, **_kwargs: object) -> None:
        raise socket.gaierror("name not known")

    monkeypatch.setattr(socket, "getaddrinfo", raise_gaierror)

    with pytest.raises(OutboundPolicyError, match="could not be resolved"):
        validate_resolved_destination("https://public.example/mcp", policy)


def test_socket_factory_binds_validation_to_resolved_address() -> None:
    policy = OutboundPolicy.from_environment()
    factory = create_socket_factory(policy, "https://public.example/resource")

    public_socket = factory(ipv4_addr_info("8.8.8.8", 443))
    public_socket.close()
    with pytest.raises(OutboundPolicyError):
        factory(ipv4_addr_info("169.254.169.254", 443))


@pytest.mark.parametrize(
    "address",
    [
        "fec0::1",
        "ff02::1",
        "64:ff9b::a9fe:a9fe",
        "64:ff9b:1::a9fe:a9fe",
        "2002:a9fe:a9fe::1",
    ],
)
def test_special_ipv6_addresses_are_rejected_even_when_is_global_true(
    address: str,
) -> None:
    policy = OutboundPolicy.from_environment()
    factory = create_socket_factory(policy, "https://public.example/resource")

    with pytest.raises(OutboundPolicyError):
        factory(ipv6_addr_info(address, 443))


def test_ip_whitelist_applies_only_to_ip_literal_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("IP_WHITE_LIST", "127.0.0.0/8")
    policy = OutboundPolicy.from_environment()

    literal_factory = create_socket_factory(policy, "http://127.0.0.1/allowed")
    literal_socket = literal_factory(ipv4_addr_info("127.0.0.1"))
    literal_socket.close()

    hostname_factory = create_socket_factory(policy, "http://attacker.example/")
    with pytest.raises(OutboundPolicyError):
        hostname_factory(ipv4_addr_info("127.0.0.1"))


def test_exact_private_endpoint_allow_list_preserves_builtin_tool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    endpoint = "http://core-aitools:18668/aitools/v1/image_generate"
    monkeypatch.setenv("PRIVATE_ENDPOINT_ALLOW_LIST", endpoint)
    policy = OutboundPolicy.from_environment()
    factory = create_socket_factory(policy, endpoint + "?width=1024")
    internal_socket = factory(ipv4_addr_info("10.0.0.8", 18668))
    internal_socket.close()


@pytest.mark.parametrize(
    "address",
    [
        "::1",
        "fe80::1",
        "ff02::1",
        "64:ff9b::a9fe:a9fe",
    ],
)
def test_private_endpoint_allow_list_never_allows_special_ipv6_targets(
    monkeypatch: pytest.MonkeyPatch, address: str
) -> None:
    endpoint = "http://core-aitools:18668/aitools/v1/image_generate"
    monkeypatch.setenv("PRIVATE_ENDPOINT_ALLOW_LIST", endpoint)
    policy = OutboundPolicy.from_environment()
    factory = create_socket_factory(policy, endpoint)

    with pytest.raises(OutboundPolicyError):
        factory(ipv6_addr_info(address, 18668))


def test_private_endpoint_allow_list_does_not_authorize_other_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "PRIVATE_ENDPOINT_ALLOW_LIST",
        "http://core-aitools:18668/aitools/v1/image_generate",
    )
    policy = OutboundPolicy.from_environment()
    factory = create_socket_factory(policy, "http://core-aitools:18668/admin")

    with pytest.raises(OutboundPolicyError):
        factory(ipv4_addr_info("10.0.0.8", 18668))


def test_private_endpoint_allow_list_does_not_ignore_path_params(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(
        "PRIVATE_ENDPOINT_ALLOW_LIST",
        "http://core-aitools:18668/aitools/v1/ocr",
    )
    policy = OutboundPolicy.from_environment()
    for suffix in (";ignored", ";"):
        factory = create_socket_factory(
            policy,
            "http://core-aitools:18668/aitools/v1/ocr" + suffix,
        )

        with pytest.raises(OutboundPolicyError):
            factory(ipv4_addr_info("10.0.0.8", 18668))


def test_private_endpoint_uses_same_idna_normalization_as_aiohttp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Distinct IDNA hostnames must not compare equal across URL parsers."""
    monkeypatch.setenv(
        "PRIVATE_ENDPOINT_ALLOW_LIST",
        "http://fass.de:18668/aitools/v1/ocr",
    )
    policy = OutboundPolicy.from_environment()
    factory = create_socket_factory(
        policy,
        "http://faß.de:18668/aitools/v1/ocr",
    )

    with pytest.raises(OutboundPolicyError):
        factory(ipv4_addr_info("10.0.0.8", 18668))


def test_explicit_network_block_overrides_private_endpoint_allow_list(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    endpoint = "http://core-aitools:18668/aitools/v1/ocr"
    monkeypatch.setenv("PRIVATE_ENDPOINT_ALLOW_LIST", endpoint)
    monkeypatch.setenv("SEGMENT_BLACK_LIST", "10.0.0.0/8")
    blocked_policy = OutboundPolicy.from_environment()
    blocked_factory = create_socket_factory(blocked_policy, endpoint)
    with pytest.raises(OutboundPolicyError):
        blocked_factory(ipv4_addr_info("10.0.0.8", 18668))


def test_ipv4_blacklist_matches_ipv4_mapped_ipv6(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    endpoint = "http://core-aitools:18668/aitools/v1/ocr"
    monkeypatch.setenv("PRIVATE_ENDPOINT_ALLOW_LIST", endpoint)
    monkeypatch.setenv("SEGMENT_BLACK_LIST", "127.0.0.0/8")
    policy = OutboundPolicy.from_environment()
    factory = create_socket_factory(policy, endpoint)

    with pytest.raises(OutboundPolicyError, match="blocked"):
        factory(ipv6_addr_info("::ffff:127.0.0.1", 18668))


def test_invalid_security_configuration_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SEGMENT_BLACK_LIST", "not-a-network")

    with pytest.raises(OutboundPolicyError):
        OutboundPolicy.from_environment()


def test_domain_blacklist_uses_hostname_boundaries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DOMAIN_BLACK_LIST", "blocked.example")
    policy = OutboundPolicy.from_environment()

    with pytest.raises(OutboundPolicyError):
        policy.validate_url("https://api.blocked.example/path")
    policy.validate_url("https://notblocked.example/path")


def test_domain_blacklist_uses_same_idna_normalization_as_aiohttp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DOMAIN_BLACK_LIST", "faß.de")
    policy = OutboundPolicy.from_environment()

    with pytest.raises(OutboundPolicyError, match="hostname is blocked"):
        policy.validate_url("https://faß.de/path")
    policy.validate_url("https://fass.de/path")


@pytest.mark.parametrize(
    "value",
    [
        "not-a-url",
        "file:///tmp/tool",
        "http://user@core-aitools:18668/aitools/v1/ocr",
        "http://core-aitools:18668/aitools/v1/ocr;ignored",
        "http://core-aitools:18668/aitools/v1/ocr?mode=unsafe",
    ],
)
def test_invalid_private_endpoint_configuration_fails_closed(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("PRIVATE_ENDPOINT_ALLOW_LIST", value)

    with pytest.raises(OutboundPolicyError):
        OutboundPolicy.from_environment()


@pytest.mark.parametrize(
    "candidate",
    [
        "http://169.254.169.254/latest/meta-data",
        "//127.0.0.1/internal",
        "http://public.example/resource",
        "https://public.example:444/resource",
        "https://user@public.example/resource",
    ],
)
def test_same_origin_rejects_authority_or_scheme_changes(candidate: str) -> None:
    with pytest.raises(OutboundPolicyError):
        ensure_same_origin("https://public.example/base", candidate)


def test_same_origin_allows_relative_path_result() -> None:
    ensure_same_origin(
        "https://public.example/base",
        "https://public.example/next?value=1",
    )


def test_blocked_policy_errors_set_blocked_flag(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DOMAIN_BLACK_LIST", "blocked.example")
    policy = OutboundPolicy.from_environment()

    with pytest.raises(OutboundPolicyError) as hostname_error:
        policy.validate_url("https://api.blocked.example/path")
    assert hostname_error.value.blocked is True

    with pytest.raises(OutboundPolicyError) as address_error:
        policy.validate_address(
            ipaddress.ip_address("10.0.0.1"),
            allow_private_endpoint=False,
            allow_literal_exception=False,
        )
    assert address_error.value.blocked is False


def test_network_block_sets_blocked_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SEGMENT_BLACK_LIST", "8.8.8.0/24")
    policy = OutboundPolicy.from_environment()
    with pytest.raises(OutboundPolicyError) as error:
        policy.validate_address(
            ipaddress.ip_address("8.8.8.8"),
            allow_private_endpoint=False,
            allow_literal_exception=False,
        )
    assert error.value.blocked is True


@pytest.mark.asyncio
async def test_async_resolved_hostname_is_rejected_when_restricted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    policy = OutboundPolicy.from_environment()
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda *_args, **_kwargs: (ipv4_addr_info("10.0.0.8", 443),),
    )

    with pytest.raises(OutboundPolicyError) as error:
        await validate_resolved_destination_async("https://public.example/mcp", policy)
    assert error.value.blocked is False


@pytest.mark.asyncio
async def test_registered_business_lan_requires_valid_scoped_grant(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Inspect destinations under two scoped requests without making network calls."""
    import hashlib
    import json
    import time
    from contextlib import asynccontextmanager

    import jwt
    from fastapi import HTTPException
    from plugin.link.infra.tool_exector.resource_access import permits, resource_access
    from starlette.requests import Request

    key = "test-deployment-secret-with-32-bytes"
    target = "http://10.71.2.4/business"
    monkeypatch.setenv("LINK_RESOURCE_KEY", key)
    monkeypatch.setenv("TOOL_BUSINESS_NETWORKS", "10.71.2.0/24")
    now = int(time.time())
    claims = {
        "iss": "astron-console",
        "aud": "astron-link",
        "iat": now,
        "exp": now + 60,
        "resources": [
            hashlib.sha256(json.dumps(["http", "POST", target]).encode()).hexdigest()
        ],
    }

    def request(token: str) -> Request:
        return Request(
            {"type": "http", "headers": [(b"x-astron-link-grant", token.encode())]}
        )

    context = asynccontextmanager(resource_access)
    async with context(request(jwt.encode(claims, key, algorithm="HS256"))):
        assert permits("http", "POST", target)
        assert not permits("mcp", target)
        assert not permits("http", "GET", target)
        policy = OutboundPolicy.from_environment(
            registered=permits("http", "POST", target)
        )
        assert policy.validate_url(target).hostname == "10.71.2.4"
        with pytest.raises(OutboundPolicyError):
            policy.validate_url("http://10.73.2.4/test")
    assert not permits("http", "POST", target)
    with pytest.raises(OutboundPolicyError):
        OutboundPolicy.from_environment().validate_url(target)
    with pytest.raises(HTTPException) as error:
        async with context(
            request(jwt.encode({**claims, "exp": now - 1}, key, algorithm="HS256"))
        ):
            pytest.fail("expired registration")
    assert error.value.status_code == 403


@pytest.mark.asyncio
async def test_registered_mcp_uses_checked_ip_and_original_tls_name(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    import httpx
    from plugin.link.infra.tool_exector.ssrf_guard import BoundMcpTransport

    async def resolve(host: str, port: int, **_kwargs: object) -> list[tuple]:
        assert (host, port) == ("tool.business", 443)
        return [ipv4_addr_info("10.71.2.4", 443)]

    async def send(
        _self: httpx.AsyncHTTPTransport, request: httpx.Request
    ) -> httpx.Response:
        assert request.url.host == "10.71.2.4"
        assert request.headers["Host"] == "tool.business"
        assert request.extensions["sni_hostname"] == "tool.business"
        return httpx.Response(200)

    monkeypatch.setenv("TOOL_BUSINESS_NETWORKS", "10.71.2.0/24")
    monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", resolve)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", send)
    endpoint = "https://tool.business/mcp"
    transport = BoundMcpTransport(
        endpoint, OutboundPolicy.from_environment(registered=True)
    )
    async with httpx.AsyncClient(transport=transport) as client:
        assert (await client.get(endpoint)).status_code == 200
        with pytest.raises(OutboundPolicyError, match="origin"):
            await client.get("https://other.business/mcp")
