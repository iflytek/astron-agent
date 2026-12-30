"""The Workflow application directory is not the database under test."""

import secrets
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock


def setup():
    from workflow.api.v1.chat import console

    console.session_getter = lambda **_: nullcontext()
    console.app_service.get_info = AsyncMock(
        return_value=SimpleNamespace(api_key=secrets.token_hex(24))
    )
