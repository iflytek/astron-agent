"""Mount production DML handling with a real, disposable MySQL session."""

import os
import sys
from contextlib import asynccontextmanager
from unittest.mock import MagicMock, patch

import uvicorn
from fastapi import FastAPI
from memory.database.api.v1 import exec_dml
from sqlalchemy import URL
from sqlalchemy.ext.asyncio import create_async_engine
from sqlmodel.ext.asyncio.session import AsyncSession


def database_app():
    engine = create_async_engine(
        URL.create(
            "mysql+aiomysql",
            username=os.environ["MYSQL_USER"],
            password=os.environ["MYSQL_PASSWORD"],
            host=os.environ["MYSQL_HOST"],
            port=int(os.environ["MYSQL_PORT"]),
            database=os.environ["MYSQL_DATABASE"],
        )
    )

    async def session():
        async with AsyncSession(engine) as db:
            yield db

    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            await engine.dispose()

    app = FastAPI(lifespan=lifespan)
    app.dependency_overrides[exec_dml.get_session] = session
    app.include_router(exec_dml.exec_dml_router, prefix="/xingchen-db/v1")
    return app


if __name__ == "__main__":
    trace = MagicMock()
    trace.get_span.return_value.return_value.start.return_value.__enter__.return_value.sid = "test"
    with (
        patch.object(exec_dml, "get_otlp_span_service", return_value=trace),
        patch.object(exec_dml, "get_otlp_metric_service"),
    ):
        uvicorn.run(database_app(), fd=int(sys.argv[1]), access_log=False)
