"""Serve the production Knowledge router without the deployment's OTLP services."""

import sys
from contextlib import asynccontextmanager, nullcontext
from unittest.mock import Mock, patch

import uvicorn
from fastapi import FastAPI
from knowledge.api.v1 import api
from knowledge.infra.ragflow import ragflow_client


@asynccontextmanager
async def lifespan(app):
    try:
        yield
    finally:
        await ragflow_client.cleanup_session()


if __name__ == "__main__":
    app = FastAPI(lifespan=lifespan)
    app.include_router(api.rag_router)
    span = Mock(sid="integration")
    span.start.return_value = nullcontext(span)
    with patch.object(api, "get_span_and_metric", return_value=(span, Mock())):
        uvicorn.run(app, fd=int(sys.argv[1]), access_log=False)
