# Cross-service integration tests

Run from the repository root on Linux with Bash, `uv` and Python 3.11. The
`database` and `all` groups also need the **MySQL 8** server and client binaries
(`mysqld` and `mysql`) on `PATH`, not an existing server. On Ubuntu they are
usually in `/usr/sbin` and `/usr/bin`. No Docker daemon, model account, robot,
external database credentials or running Astron deployment is needed.

```bash
bash tests/integration/run.sh                          # quick contract suite
bash tests/integration/run.sh all                      # all six paths
bash tests/integration/run.sh agent                    # both Agent paths
bash tests/integration/run.sh quick -k test_node_timeout -v 2
bash tests/integration/run.sh all --shuffle=1319
```

The first run downloads locked dependencies. Each service has its own environment
under `tests/integration/.venv/` because their SDK and HTTP client requirements
conflict. After the first full sync, use `UV_OFFLINE=1 bash tests/integration/run.sh all`
to reuse the local cache. A missing required service fails the selected group;
`all` never downgrades to the quick suite. Run `quick` explicitly for a fast check.

## What runs

| Group | Production path under test | Controlled boundary and checks |
| --- | --- | --- |
| `quick` | Console → Workflow → PluginNode → Link client | A local Link substitute records version lookups and encoded calls. Check the production request schema, non-default versions, parameters, retries, cancellation, concurrent runs, disconnects and the node deadline. |
| `link` | Console → Workflow → Link HTTP routes and executor | In-memory tool metadata and a loopback HTTP provider. Check path, query, headers, JSON body, Unicode, unavailable versions and provider errors. |
| `agent` | Console session → Agent → model SDK | Local OpenAI-compatible streaming endpoint. Check history, versioned prompt, model requests, split responses, interruption and provider failure. |
| `agent` | Console → Workflow Agent node → Agent → model SDK | Same controlled provider; verify the pinned Agent version, callback budget, streaming and error propagation. |
| `knowledge` | Console → Workflow → Knowledge → RAGFlow client | A local RAGFlow-compatible provider ranks fixed chunks with deterministic vectors. Check document selection, relevance threshold, empty results and retrieval errors. Embedding is delegated to RAGFlow in production; this does **not** run a real embedding model or external index. |
| `rpa` | Console → Workflow → RPA execution and polling | A local Xiaowu-compatible robot API returns pending, completed or failed tasks. Check dispatch parameters, polling, result and timeout. |
| `database` | Console → Workflow → Database DML API → MySQL | A disposable MySQL instance holds test metadata and rows. Verify parameter binding, user-scoped reads, committed writes via a separate connection, and missing-table errors. |

`IntegrationCase` authenticates a Django test client. For workflow cases, Console
loads a saved graph via `/workflow/chat` in debug mode. A separate Workflow
process runs the production router, DAG and nodes and calls back into Django's
live server. The tests consume SSE through `run-end` and compare it to the
persisted `WorkflowRun` and `ExecutionContext`. A node stop alone is not success.
Console uses its SQLite test database and local cache, separate from the DML
service's MySQL data. This is not a browser test or full deployment smoke test:
service launchers isolate telemetry, Kafka, cache and selected control-plane
lookups. Test credentials and endpoints are local to the run.

### Extending and troubleshooting

- `harness.py` owns subprocesses, ephemeral loopback sockets, Django users,
  graph construction and SSE assertions. Put service-specific initialization
  in `<name>_server.py` and keep assertions in the scenario module. Register
  new groups in `run.sh` and `select_suites.py`.
- `mysql_fixture.py` bootstraps a fresh data directory over a private Unix
  socket, creates a temporary database user, locks the bootstrap account,
  then enables loopback TCP. It never uses the developer's MySQL settings.
  The data directory is removed on teardown. Run as an unprivileged user
  where possible.
- Service readiness has a 60-second deadline. Check child tracebacks if a
  process exits early. The 30-second SSE guard is not a successful timeout:
  the plugin timeout test must reach the tool and report a node error after
  its two-second deadline. Use `-k` to isolate a scenario.

## CI

`.github/workflows/ci.yml` requires the reusable `integration.yml` workflow.
Pull requests affecting shared code, Console, Workflow, tests or CI run all
six groups. Service-specific changes select `quick` plus the affected groups;
unrelated changes return an explicit `unaffected` result without starting
services. Missing diff information falls back to all groups. Pushes covered
by the existing CI triggers, manual runs and the weekly schedule run everything.
Jobs run independently with a 15-minute limit and `fail-fast: false`.
The module-level unit tests remain separate.
