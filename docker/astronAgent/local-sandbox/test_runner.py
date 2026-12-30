"""Exercise the runner request queue with overlapping ASGI requests."""

import asyncio
import copy
import io
import os
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import httpx
import runner


class CommandContainerTests(unittest.TestCase):
    def setUp(self):
        self.manager = Mock(
            attrs={
                "Image": "sha256:trusted-manager-image",
                "Mounts": [
                    {
                        "Destination": "/workspace",
                        "Name": "project_workspace",
                        "Type": "volume",
                    },
                    {
                        "Destination": "/run/sandbox-jobs",
                        "Name": "project_jobs",
                        "Type": "volume",
                    },
                    {"Destination": "/tmp", "Type": "tmpfs"},
                ],
            }
        )
        self.identifier = "a" * 32
        self.job = runner.Job(
            operation="execute",
            kind="agent",
            scope="space-7",
            resourceId="9",
            command="true",
        )
        self.client = Mock()
        self.worker = self.client.containers.create.return_value
        self.cancelled = threading.Event()

    def run_container(self, *, retain_subpath=True):
        def inspection():
            mounts = copy.deepcopy(
                self.client.containers.create.call_args.kwargs["mounts"]
            )
            mounts[0].pop("ReadOnly")
            if not retain_subpath:
                mounts[0]["VolumeOptions"].pop("Subpath")
            self.worker.attrs = {
                "HostConfig": {"Mounts": mounts},
                "State": {"ExitCode": 0},
            }
            self.worker.status = "exited"

        self.worker.reload.side_effect = inspection
        self.worker.logs.return_value = io.BytesIO(b'{"exitCode":0}')
        return runner.run_command_container(
            self.client, self.manager, self.job, self.identifier, self.cancelled
        )

    def test_command_uses_original_absolute_path_and_only_subpath_mounts(self):
        status, data = self.run_container()
        self.assertEqual((status, data), (200, {"exitCode": 0}))
        options = self.client.containers.create.call_args.kwargs
        self.assertEqual(options["working_dir"], "/workspace/agents/space-7/9")
        self.assertEqual(options["network_mode"], "none")
        self.assertTrue(options["read_only"])
        self.assertEqual(options["cap_drop"], ["ALL"])
        mounts = [
            (
                mount["Target"],
                mount["Source"],
                mount["VolumeOptions"]["Subpath"],
                mount["ReadOnly"],
            )
            for mount in options["mounts"]
        ]
        self.assertEqual(
            mounts,
            [
                (
                    "/workspace/agents/space-7/9",
                    "project_workspace",
                    "agents/space-7/9",
                    False,
                ),
                ("/skills", "project_jobs", self.identifier + "/skills", True),
                (
                    "/run/sandbox-job",
                    "project_jobs",
                    self.identifier + "/control",
                    True,
                ),
            ],
        )
        self.worker.start.assert_called_once()
        self.worker.remove.assert_called_once_with(force=True)

    def test_worker_does_not_start_if_engine_drops_subpath(self):
        with self.assertRaisesRegex(RuntimeError, "scoped command mounts"):
            self.run_container(retain_subpath=False)
        self.worker.start.assert_not_called()
        self.worker.remove.assert_called_once_with(force=True)

    def test_disconnected_worker_is_removed_without_starting(self):
        self.cancelled.set()
        status, _ = self.run_container()
        self.assertEqual(status, 499)
        self.worker.start.assert_not_called()
        self.worker.remove.assert_called_once_with(force=True)


class QueueTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        token_file = Path(workspace.name, "test-token")
        token = "sandbox-queue-test-token-for-runner"
        token_file.write_text(token)
        self.headers = {runner.TOKEN_HEADER: token}
        for patches in (
            patch.dict(
                os.environ, SKILL_SANDBOX_RUNTIME_CREDENTIAL_TOKEN_FILE=str(token_file)
            ),
            patch.multiple(
                runner,
                JOBCONTROL=Path(workspace.name),
                execution_slot=asyncio.Lock(),
                queued_requests=0,
                MAX_QUEUED_REQUESTS=2,
            ),
        ):
            patches.start()
            self.addCleanup(patches.stop)
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=runner.app), base_url="http://runner"
        )
        self.addAsyncCleanup(self.client.aclose)

    async def start_probe(self, label):
        return await self.client.post(
            "/v1/sandbox",
            headers=self.headers,
            json={"operation": "probe", "path": label},
        )

    async def test_overlapping_requests_wait_in_order_and_queue_is_bounded(self):
        started = threading.Event()
        arrivals = []

        def run_test_process(job, _identifier, _cancelled):
            arrivals.append(job.path)
            if job.path == "first":
                started.set()
                subprocess.run(["sleep", "2.1"], check=True)
            return 200, {"status": "ok"}

        with patch.object(runner, "run_job", side_effect=run_test_process):
            first = asyncio.create_task(self.start_probe("first"))
            self.assertTrue(await asyncio.to_thread(started.wait, 3))
            second = asyncio.create_task(self.start_probe("second"))
            while runner.queued_requests < 1:
                await asyncio.sleep(0)
            third = asyncio.create_task(self.start_probe("third"))
            while runner.queued_requests < 2:
                await asyncio.sleep(0)
            fourth = await self.start_probe("fourth")
            self.assertEqual(fourth.status_code, 503)
            results = await asyncio.gather(first, second, third)
            self.assertEqual([response.status_code for response in results], [200] * 3)
        self.assertEqual(arrivals, ["first", "second", "third"])
        self.assertEqual(runner.queued_requests, 0)
        self.assertFalse(runner.execution_slot.locked())

    async def test_disconnected_queued_request_releases_pending_slot(self):
        await runner.execution_slot.acquire()
        frames = asyncio.Queue()
        frames.put_nowait({"type": "http.request", "body": b"{}", "more_body": False})

        class WaitingRequest:
            receive = frames.get

        async def wait():
            async with runner.reserve_execution(WaitingRequest()):
                self.fail("Disconnected work acquired the execution slot")

        waiting = asyncio.create_task(wait())
        while runner.queued_requests < 1:
            await asyncio.sleep(0)
        frames.put_nowait({"type": "http.disconnect"})
        with self.assertRaises(runner.HTTPException) as error:
            await asyncio.wait_for(waiting, 1)
        self.assertEqual(error.exception.status_code, 499)
        self.assertEqual(runner.queued_requests, 0)
        self.assertTrue(runner.execution_slot.locked())
        runner.execution_slot.release()

    async def test_waiting_upload_keeps_later_body_frames_unread(self):
        await runner.execution_slot.acquire()
        receives = []

        class StreamingRequest:
            async def receive(self):
                receives.append(True)
                if len(receives) == 1:
                    return {
                        "type": "http.request",
                        "body": b'{"operation":',
                        "more_body": True,
                    }
                return {"type": "http.request", "body": b'"probe"}', "more_body": False}

        request = StreamingRequest()

        async def upload():
            async with runner.reserve_execution(request) as first_frame:
                return await runner.parse_job(request, first_frame)

        waiting = asyncio.create_task(upload())
        while not receives:
            await asyncio.sleep(0)
        # The remaining frame becomes readable when execution starts.
        await asyncio.sleep(0)
        self.assertEqual(len(receives), 1)
        runner.execution_slot.release()
        job = await asyncio.wait_for(waiting, 1)
        self.assertEqual(job.operation, "probe")
        self.assertEqual(len(receives), 2)


if __name__ == "__main__":
    unittest.main()
