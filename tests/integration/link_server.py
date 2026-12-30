"""Minimal Link HTTP service using the production execution router.

The database and telemetry edges are replaced with process-local objects so the
integration test still exercises Link's OpenAPI parsing, request assembly,
SSRF policy and provider execution without external infrastructure.
"""

from __future__ import annotations

import json
import os
import sys

import uvicorn
from common.otlp.sid import SidInfo, init_sid
from fastapi import FastAPI
from plugin.link.api.router import router
from plugin.link.domain.models import manager as db_manager
from plugin.link.infra.tool_crud import process as crud_module
from plugin.link.service.community.tools.http import execution_server, management_server
from plugin.link.utils.json_schemas import read_json_schemas

TOOL_ID = os.getenv("TOOL_ID", "tool@echo01")
TOOL_VERSION = os.getenv("TOOL_VERSION", "2026.12")
APP_ID = os.environ["APP_ID"]
PROVIDER_URL = os.environ["PROVIDER_URL"]


class ToolRow:
    """Small ORM-shaped row consumed by the real Link CRUD call sites."""

    def __init__(self, schema: str) -> None:
        self._values = {
            "name": "Echo wire tool",
            "description": "Loopback HTTP echo",
            "tool_id": TOOL_ID,
            "version": TOOL_VERSION,
            "open_api_schema": schema,
        }

    def dict(self) -> dict[str, str]:
        return dict(self._values)


class InMemoryToolCrud:
    def __init__(self, _engine) -> None:
        self.row = ToolRow(_schema())

    def get_tools(self, tool_info, span=None):
        matches = [
            self.row
            for item in tool_info
            if item.get("tool_id") == TOOL_ID
            and item.get("version") == TOOL_VERSION
            and item.get("app_id") == APP_ID
        ]
        return matches


def _schema() -> str:
    return json.dumps(
        {
            "openapi": "3.0.3",
            "info": {"title": "Loopback echo", "version": "2026.12"},
            "servers": [{"url": PROVIDER_URL}],
            "paths": {
                "/echo/{item}": {
                    "parameters": [
                        {
                            "name": "item",
                            "in": "path",
                            "required": True,
                            "schema": {"type": "string"},
                        }
                    ],
                    "post": {
                        "operationId": "echo",
                        "parameters": [
                            {
                                "name": "note",
                                "in": "query",
                                "required": True,
                                "schema": {"type": "string"},
                            },
                            {
                                "name": "X-Trace",
                                "in": "header",
                                "required": True,
                                "schema": {"type": "string"},
                            },
                        ],
                        "requestBody": {
                            "required": True,
                            "content": {
                                "application/json": {
                                    "schema": {
                                        "type": "object",
                                        "required": ["message"],
                                        "properties": {"message": {"type": "string"}},
                                    }
                                }
                            },
                        },
                        "responses": {
                            "200": {
                                "description": "Echo result",
                                "content": {
                                    "application/json": {
                                        "schema": {
                                            "type": "object",
                                            "required": ["answer"],
                                            "properties": {"answer": {"type": "string"}},
                                        }
                                    }
                                },
                            }
                        },
                    },
                }
            },
        },
        ensure_ascii=False,
    )


def app() -> FastAPI:
    # Link's production router is retained. Only persistence is isolated.
    crud_module.ToolCrudOperation = InMemoryToolCrud
    execution_server.ToolCrudOperation = InMemoryToolCrud
    management_server.ToolCrudOperation = InMemoryToolCrud
    db_manager.get_db_engine = lambda: None
    os.environ.setdefault("OTLP_ENABLE", "0")
    os.environ.setdefault("IP_WHITE_LIST", "127.0.0.1/32")
    init_sid(SidInfo(sub="link", location="test", index=1, local_ip="127.0.0.1", local_port="0000"))
    read_json_schemas.load_http_run_schema()
    application = FastAPI()
    application.include_router(router)
    return application


if __name__ == "__main__":
    uvicorn.run(app(), fd=int(sys.argv[1]), access_log=False, log_config=None)
