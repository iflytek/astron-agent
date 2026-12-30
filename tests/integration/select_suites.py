"""Select integration suites from the PR merge diff; prefer running too much to too little."""

import json
import subprocess
import sys

MODULES = {
    "core/agent/": "agent",
    "core/knowledge/": "knowledge",
    "core/plugin/link/": "link",
    "core/plugin/rpa/": "rpa",
    "core/memory/database/": "database",
}
SHARED = (
    "console/backend/",
    "core/workflow/",
    "core/common/",
    "tests/integration/",
    ".github/workflows/integration.yml",
    ".github/workflows/ci.yml",
)
ALL = ["quick", *MODULES.values()]


def select(paths):
    selected = set()
    for path in paths:
        if path.startswith(SHARED):
            return ALL
        for prefix, suite in MODULES.items():
            if path.startswith(prefix):
                selected.update(("quick", suite))
    # Keep an explicit result for the parent CI gate rather than skipping a required job.
    return [suite for suite in ALL if suite in selected] or ["unaffected"]


def suites(base):
    if not base:
        return ALL
    # checkout@v4 checks out the simulated merge for PRs. Compare against its base
    # parent; retaining both names of a rename matters when a file moves out of core.
    diff = subprocess.run(
        ["git", "diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--"],
        stdout=subprocess.PIPE,
    )
    if diff.returncode or not diff.stdout:
        return ALL
    return select(diff.stdout.decode(errors="replace").split("\0"))


if __name__ == "__main__":
    print(json.dumps(suites(sys.argv[1])))
