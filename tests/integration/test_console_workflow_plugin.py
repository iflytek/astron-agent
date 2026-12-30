"""Real DAG execution against a controllable Link endpoint."""

import asyncio

from asgiref.sync import async_to_sync, sync_to_async
from astron_console.workflows.models import WorkflowRun
from fixtures import VERSION, ConsoleWorkflowCase, echo_node
from harness import graph_with, read_events


class PluginRunTests(ConsoleWorkflowCase):
    def test_success(self):
        run, _ = self.execute(text="合肥 & 上海? + 7")
        self.assertEqual(run.status, "completed")
        self.assertEqual(run.output, "echo:合肥 & 上海? + 7")
        self.check_requests("合肥 & 上海? + 7")

    def test_empty_output(self):
        run, _ = self.execute("empty")
        self.assertEqual((run.status, run.output), ("completed", ""))
        self.check_requests("item-7")

    def test_chained_plugins(self):
        graph = graph_with([echo_node(), echo_node("second", "plugin::echo")])
        run, _ = self.run_graph(graph)
        self.assertEqual((run.status, run.output), ("completed", "echo:echo:item-7"))
        self.check_requests("item-7", "echo:item-7")

    def assert_failure(self, mode, code, reason, **options):
        run, frames = self.execute(mode, **options)
        self.assertEqual((run.status, run.output), ("failed", ""))
        for messages in (frames, run.events):
            errors = [frame for frame in messages if frame["code"] != 0]
            self.assertTrue(errors, "Missing plugin error frame")
            self.assertEqual(errors[0]["workflow_step"]["node"]["id"], "plugin::echo")
            self.assertEqual(errors[0]["code"], code)
            self.assertIn(reason, errors[0]["message"])

    def test_plugin_error(self):
        self.assert_failure("error", 21812, "controlled failure")
        self.check_requests("item-7")

    def test_disconnect(self):
        self.assert_failure("disconnect", 21810, "connection error")
        self.check_requests("item-7")

    def test_missing_version_never_executes(self):
        self.link.tools.clear()
        self.assert_failure("missing", 21808, "version is unavailable")
        self.check_requests()

    def test_malformed_result(self):
        self.assert_failure("malformed", 23400, "Plugin node execution failed")
        self.check_requests("item-7")

    def test_node_timeout(self):
        self.assert_failure("success", 22302, "Node execution timeout", text="hold", timeout=2)
        self.check_requests("hold")

    def test_retry_recovers(self):
        run, _ = self.execute("retry", retries=1)
        self.assertEqual((run.status, run.output), ("completed", "echo:item-7"))
        self.check_requests("item-7", "item-7")

    def test_retry_exhausted(self):
        self.assert_failure("error", 21812, "controlled failure", retries=1)
        self.check_requests("item-7", "item-7")

    async def overlap(self, first, second=None):
        # Wait for a real HTTP request, not a guessed delay before the stop call.
        async with asyncio.TaskGroup() as group:
            pending = group.create_task(read_events(first))
            try:
                self.assertTrue(await asyncio.to_thread(self.link.arrived.wait, 5))
                if second is not None:
                    other = await read_events(second)
                    self.assertFalse(pending.done())
                else:
                    run = await WorkflowRun.objects.aget(status="running")
                    stop = await sync_to_async(self.client.post)(f"/workflow/runs/{run.pk}/stop")
                    self.assertEqual(stop.status_code, 200)
                    self.assertEqual(stop.json()["data"]["status"], "cancelled")
            finally:
                self.link.release.set()
        return pending.result(), other if second is not None else None

    def test_stop_wins_over_late_response(self):
        response = self.open_graph(graph_with(echo_node()), "hold")
        events, _ = async_to_sync(self.overlap)(response)
        self.release_request()
        run, _ = self.check_events(events)
        self.assertEqual(run.status, "cancelled")
        self.assertTrue(run.cancel_requested)
        self.check_requests("hold")

    def test_overlapping_runs_finish_in_reverse_order(self):
        first = self.open_graph(graph_with(echo_node()), "hold")
        self.install_tool("V2.2")
        second = self.open_graph(graph_with(echo_node(version="V2.2")), "second")
        a, b = async_to_sync(self.overlap)(first, second)
        first_run, _ = self.check_events(a)
        second_run, _ = self.check_events(b)
        self.assertNotEqual(first_run.context_id, second_run.context_id)
        self.assertEqual((first_run.status, first_run.output), ("completed", "echo:hold"))
        self.assertEqual((second_run.status, second_run.output), ("completed", "echo:second"))
        self.check_requests("hold", "second", versions=[VERSION, "V2.2"])

    def test_client_disconnect_interrupts_running_workflow(self):
        response = self.open_graph(graph_with(echo_node()), "hold")

        async def disconnect():
            async with asyncio.TaskGroup() as group:
                reader = group.create_task(read_events(response))
                self.assertTrue(await asyncio.to_thread(self.link.arrived.wait, 5))
                reader.cancel()
            self.assertTrue(reader.cancelled())

        async_to_sync(disconnect)()
        self.release_request()
        run = WorkflowRun.objects.get()
        self.assertEqual((run.status, run.output), ("interrupted", ""))
        self.assertTrue(run.cancel_requested)
        self.check_requests("hold")
