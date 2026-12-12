"""Authenticate workspace requests and isolate each command in a Docker container."""

import asyncio
import hmac
import json
import logging
import os
import re
import threading
import time
import uuid
from contextlib import asynccontextmanager, closing
from pathlib import Path
from typing import Literal

from docker.errors import DockerException
from docker.types import LogConfig, Mount
from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from starlette.concurrency import run_in_threadpool

import docker

LOGGER = logging.getLogger("uvicorn.error")
TOKEN_HEADER = "X-Skill-Sandbox-Runtime-Credential-Token"
JOBCONTROL = Path("/run/sandbox-jobs")
MAX_REQUEST_BYTES = 141 * 1024 * 1024
MAX_RESPONSE_BYTES = 80 * 1024 * 1024
MAX_OUTPUT_BYTES = 4 * 1024 * 1024
MAX_QUEUED_REQUESTS = 16
QUEUE_TIMEOUT_SECONDS = 60
BODY_TIMEOUT_SECONDS = 30
SCOPE_PATTERN = re.compile(r"space-[1-9][0-9]*|user-[a-f0-9]{24,64}")
ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,255}|~[1-9][0-9]*")
LABEL = "ai.astron-agent.local-sandbox"
CONTROLLER = "/opt/astron-sandbox/execution.py"
USER = "10001:10001"
ALLOWED_MOUNTS = {
    "/workspace": "volume",
    "/run/sandbox-jobs": "volume",
    "/tmp": "tmpfs",
    "/skills": "tmpfs",
}

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
execution_slot = asyncio.Lock()
queued_requests = 0


class FileInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    path: str = Field(min_length=1, max_length=1024)
    content: str


class Job(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    operation: Literal[
        "probe", "list", "list-tree", "read", "write", "delete", "purge", "execute"
    ]
    kind: Literal["agent", "workflow"] | None = None
    scope: str | None = Field(default=None, max_length=69)
    resourceId: str | None = Field(default=None, max_length=255)
    path: str = Field(default="", max_length=1024)
    after: str | None = Field(default=None, max_length=1024)
    command: str | None = Field(default=None, max_length=65536, min_length=1)
    pythonCode: str | None = Field(
        default=None, max_length=2 * 1024 * 1024, min_length=1
    )
    timeout: int = Field(default=60, ge=1, le=600)
    outputLimit: int = Field(default=256 * 1024, ge=1, le=MAX_OUTPUT_BYTES)
    collectArtifacts: Literal[".", "output"] | None = None
    files: list[FileInput] = Field(default_factory=list, max_length=500)
    createOnly: bool = False

    @model_validator(mode="after")
    def validate_operation(self):
        if self.operation != "probe" and (
            not self.kind
            or not self.scope
            or not SCOPE_PATTERN.fullmatch(self.scope)
            or not self.resourceId
            or not ID_PATTERN.fullmatch(self.resourceId)
        ):
            raise ValueError("Invalid workspace identity")
        if self.operation == "execute" and (self.command is None) == (
            self.pythonCode is None
        ):
            raise ValueError("Provide either a shell command or a Python program")
        if self.operation in {"read", "delete"} and not self.path:
            raise ValueError("A workspace path is required")
        if self.createOnly and (self.operation != "write" or len(self.files) != 1):
            raise ValueError("Create-only accepts exactly one file")
        return self


def authenticate(request):
    try:
        expected = (
            Path(os.environ["SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN_FILE"])
            .read_bytes()
            .strip()
        )
    except (KeyError, OSError):
        raise HTTPException(503, "Local sandbox is unavailable") from None
    token = request.headers.get(TOKEN_HEADER, "").encode()
    if len(expected) < 32 or not hmac.compare_digest(token, expected):
        raise HTTPException(403, "Invalid local sandbox credential")


async def parse_job(request, first_frame):
    body = bytearray()
    frame = first_frame
    while True:
        if frame is None:
            frame = await request.receive()
        if frame["type"] == "http.disconnect":
            raise HTTPException(499, "Local sandbox request disconnected")
        chunk = frame.get("body", b"")
        if len(body) + len(chunk) > MAX_REQUEST_BYTES:
            raise HTTPException(413, "Local sandbox request exceeds the size limit")
        body.extend(chunk)
        if not frame.get("more_body", False):
            break
        frame = None
    try:
        return Job.model_validate_json(body)
    except ValidationError:
        raise HTTPException(400, "Invalid local sandbox request") from None


def active_container(client):
    container = client.containers.get(os.environ["LOCAL_SANDBOX_CONTAINER"])
    options = container.attrs["HostConfig"]
    mounts = {mount["Destination"]: mount for mount in container.attrs["Mounts"]}
    if (
        container.status != "running"
        or container.labels.get(LABEL) != "runtime"
        or container.attrs["Config"]["User"] != USER
        or options.get("NetworkMode") != "none"
        or options.get("Privileged")
        or not options.get("ReadonlyRootfs")
        or options.get("PidMode") == "host"
        or not {"/workspace", "/run/sandbox-jobs"} <= mounts.keys()
        or any(
            ALLOWED_MOUNTS.get(path) != mount.get("Type")
            for path, mount in mounts.items()
        )
        or not mounts["/workspace"].get("RW")
        or not mounts["/run/sandbox-jobs"].get("RW")
    ):
        raise RuntimeError("Invalid local execution container")
    return container


def read_output(stream, *, demux=False):
    payload = bytearray()
    with closing(stream):
        for item in stream:
            stdout, stderr = item if demux else (item, None)
            if stderr or len(payload) + len(stdout or b"") > MAX_RESPONSE_BYTES:
                raise RuntimeError("Invalid local execution response")
            payload.extend(stdout or b"")
    result = json.loads(payload)
    if not isinstance(result, dict):
        raise RuntimeError("Invalid local execution response")
    return result


def manager_call(client, container, identifier, phase):
    exec_id = client.api.exec_create(
        container.id, ["python", CONTROLLER, identifier, phase], user=USER
    )["Id"]
    stream = client.api.exec_start(exec_id, stream=True, demux=True)
    envelope = read_output(stream, demux=True)
    status = client.api.exec_inspect(exec_id)
    if status["Running"] or status["ExitCode"] != 0:
        raise RuntimeError("Local execution response is incomplete")
    if envelope["status"] != 200:
        return envelope["status"], envelope["message"]
    return 200, envelope["data"]


def subpath_mount(target, source, subpath, *, read_only=False):
    mount = Mount(target, source, type="volume", read_only=read_only, no_copy=True)
    mount["VolumeOptions"]["Subpath"] = subpath
    return mount


def validate_command_mounts(container, mounts):
    actual = container.attrs["HostConfig"].get("Mounts") or []

    def signature(mount):
        volume = mount.get("VolumeOptions") or {}
        return (
            mount.get("Type"),
            mount.get("Source"),
            mount.get("Target"),
            bool(mount.get("ReadOnly")),
            bool(volume.get("NoCopy")),
            volume.get("Subpath"),
        )

    if sorted(map(signature, actual)) != sorted(map(signature, mounts)):
        raise RuntimeError("Docker did not retain the scoped command mounts")


def run_command_container(client, manager, job, identifier, cancelled):
    sources = {
        mount["Destination"]: mount["Name"]
        for mount in manager.attrs["Mounts"]
        if mount["Type"] == "volume"
    }
    subject = f"{job.kind}s/{job.scope}/{job.resourceId}"
    workspace = f"/workspace/{subject}"
    jobs = sources["/run/sandbox-jobs"]
    mounts = [
        subpath_mount(workspace, sources["/workspace"], subject),
        subpath_mount("/skills", jobs, identifier + "/skills", read_only=True),
        subpath_mount(
            "/run/sandbox-job", jobs, identifier + "/control", read_only=True
        ),
    ]
    worker = client.containers.create(
        manager.attrs["Image"],
        ["python", CONTROLLER, "worker"],
        user=USER,
        working_dir=workspace,
        mounts=mounts,
        labels={LABEL: "command"},
        network_mode="none",
        read_only=True,
        init=True,
        cap_drop=["ALL"],
        security_opt=["no-new-privileges:true"],
        tmpfs={"/tmp": "size=32m,uid=10001,gid=10001,mode=0700,nosuid,nodev"},
        nano_cpus=1_000_000_000,
        mem_limit="512m",
        pids_limit=128,
        log_config=LogConfig(
            type="json-file", config={"max-size": "64m", "max-file": "1"}
        ),
    )
    try:
        worker.reload()
        validate_command_mounts(worker, mounts)
        if cancelled.is_set():
            return 499, "Local sandbox request disconnected"
        worker.start()
        deadline = time.monotonic() + job.timeout + 5
        while worker.status not in {"exited", "dead"}:
            if cancelled.wait(0.1):
                return 499, "Local sandbox request disconnected"
            if time.monotonic() >= deadline:
                return 200, {
                    "exitCode": 124,
                    "stdout": "",
                    "stderr": "",
                    "truncated": False,
                    "timedOut": True,
                }
            worker.reload()
        if worker.attrs["State"]["ExitCode"] != 0:
            raise RuntimeError("Local command result is incomplete")
        return 200, read_output(worker.logs(stream=True, stdout=True, stderr=False))
    finally:
        worker.remove(force=True)


def execute_job(client, manager, job, identifier, cancelled):
    auxiliary = JOBCONTROL / identifier
    auxiliary.mkdir(mode=0o770)
    auxiliary.chmod(0o770)
    try:
        status, data = manager_call(client, manager, identifier, "prepare")
        if status != 200:
            return status, data
        status, data = run_command_container(
            client, manager, job, identifier, cancelled
        )
        if status != 200 or not job.collectArtifacts:
            return status, data
        artifact_status, artifacts = manager_call(
            client, manager, identifier, "collect"
        )
        return (
            (200, {**data, **artifacts})
            if artifact_status == 200
            else (artifact_status, artifacts)
        )
    finally:
        try:
            status, _ = manager_call(client, manager, identifier, "cleanup")
            if status != 200:
                raise RuntimeError("Local command staging cleanup failed")
            auxiliary.rmdir()
        except (DockerException, OSError, RuntimeError, ValueError, KeyError) as exc:
            LOGGER.warning(
                "Local sandbox staging cleanup failed error_type=%s", type(exc).__name__
            )


def run_job(job, identifier, cancelled):
    job_path = JOBCONTROL / f"{identifier}.json"
    cancel_path = JOBCONTROL / f"{identifier}.cancel"
    try:
        (JOBCONTROL / "lock").touch(mode=0o644)
        job_path.touch(mode=0o640, exist_ok=False)
        job_path.write_text(job.model_dump_json(), encoding="utf-8")
        if cancelled.is_set():
            return 499, "Local sandbox request disconnected"
        with closing(docker.from_env(timeout=job.timeout + 35)) as client:
            manager = active_container(client)
            if job.operation == "execute":
                return execute_job(client, manager, job, identifier, cancelled)
            return manager_call(client, manager, identifier, "file")
    except (DockerException, OSError, RuntimeError, ValueError, KeyError) as exc:
        LOGGER.warning(
            "Local sandbox operation=%s error_type=%s",
            job.operation,
            type(exc).__name__,
        )
        return 503, "Local sandbox is unavailable"
    finally:
        job_path.unlink(missing_ok=True)
        cancel_path.unlink(missing_ok=True)


async def watch_disconnect(request, identifier, cancelled):
    await wait_for_disconnect(request)
    cancelled.set()
    (JOBCONTROL / f"{identifier}.cancel").touch()


async def wait_for_disconnect(request):
    while (await request.receive())["type"] != "http.disconnect":
        pass


@asynccontextmanager
async def reserve_execution(request):
    global queued_requests
    if queued_requests >= MAX_QUEUED_REQUESTS:
        raise HTTPException(503, "Local sandbox execution queue is full")
    queued_requests += 1
    queued = True
    acquire = asyncio.create_task(execution_slot.acquire())
    first_frame = None
    receive = asyncio.create_task(request.receive())
    waiting_for_disconnect = False
    try:
        async with asyncio.timeout(QUEUE_TIMEOUT_SECONDS):
            while not acquire.done():
                pending = {acquire, receive} if receive is not None else {acquire}
                done, _ = await asyncio.wait(
                    pending, return_when=asyncio.FIRST_COMPLETED
                )
                if receive not in done:
                    break
                frame = receive.result()
                if waiting_for_disconnect or frame["type"] == "http.disconnect":
                    raise HTTPException(499, "Local sandbox request disconnected")
                # Preserve one ASGI frame and leave the rest of uploads unread.
                first_frame = frame
                if not frame.get("more_body", False):
                    receive = asyncio.create_task(wait_for_disconnect(request))
                    waiting_for_disconnect = True
                else:
                    receive = None
    except TimeoutError:
        raise HTTPException(503, "Local sandbox execution queue timed out") from None
    else:
        queued_requests -= 1
        queued = False
        if receive is not None:
            if receive.done():
                frame = receive.result()
                if waiting_for_disconnect or frame["type"] == "http.disconnect":
                    raise HTTPException(499, "Local sandbox request disconnected")
                first_frame = frame
            receive.cancel()
            await asyncio.gather(receive, return_exceptions=True)
        yield first_frame
    finally:
        if queued:
            queued_requests -= 1
        if receive is not None:
            receive.cancel()
        if acquire.done() and not acquire.cancelled():
            if acquire.result():
                execution_slot.release()
        else:
            acquire.cancel()
        await asyncio.gather(
            *[task for task in (acquire, receive) if task is not None],
            return_exceptions=True,
        )


@app.post("/v1/sandbox")
async def sandbox(request: Request):
    authenticate(request)
    async with reserve_execution(request) as first_frame:
        try:
            async with asyncio.timeout(BODY_TIMEOUT_SECONDS):
                job = await parse_job(request, first_frame)
        except TimeoutError:
            raise HTTPException(408, "Local sandbox request upload timed out") from None
        identifier = uuid.uuid4().hex
        cancelled = threading.Event()
        watcher = asyncio.create_task(watch_disconnect(request, identifier, cancelled))
        worker = asyncio.create_task(
            run_in_threadpool(run_job, job, identifier, cancelled)
        )
        try:
            status, data = await asyncio.shield(worker)
        except asyncio.CancelledError:
            cancelled.set()
            (JOBCONTROL / f"{identifier}.cancel").touch()
            await asyncio.shield(worker)
            raise
        finally:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
            (JOBCONTROL / f"{identifier}.cancel").unlink(missing_ok=True)
        if status != 200:
            raise HTTPException(status, data)
        LOGGER.info(
            "Local sandbox operation=%s kind=%s resource=%s",
            job.operation,
            job.kind,
            job.resourceId,
        )
        return data
