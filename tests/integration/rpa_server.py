"""Run the production RPA router with a controlled Xiaowu endpoint."""

import sys
from unittest.mock import patch

import uvicorn
from fastapi import FastAPI
from plugin.rpa.api.router import router


class _SidGenerator:
    def gen(self):
        return "integration-sid"


if __name__ == "__main__":
    app = FastAPI()
    app.include_router(router)
    # RPA's tracing setup normally initializes Kafka/OTLP services.  Integration
    # tests exercise the HTTP and task-monitoring contract without those agents.
    with (
        patch("common.otlp.sid.sid_generator2", _SidGenerator()),
        patch("plugin.rpa.service.xiaowu.process.otlp_handle"),
    ):
        uvicorn.run(app, fd=int(sys.argv[1]), access_log=False)
