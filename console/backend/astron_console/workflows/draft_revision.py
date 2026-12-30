"""Optimistic concurrency for graph writers sharing the canvas draft."""

import json
from functools import wraps

from astron_console.accounts.http import response
from astron_console.resources.common import parsed


class DraftConflict(Exception):
    def __init__(self, public_message: str):
        super().__init__(public_message)
        self.public_message = public_message


def handle_conflicts(view):
    @wraps(view)
    def wrapped(*args, **kwargs):
        try:
            return view(*args, **kwargs)
        except DraftConflict as exc:
            return response(message=exc.public_message, status=409)

    return wrapped


def require_revision(workflow, expected, *, mandatory=False):
    if expected is None and not (mandatory or workflow.revision_required):
        return
    if type(expected) is not int or expected != workflow.draft_revision:
        raise DraftConflict("草稿已变更，请保留本地输入，重新加载最新草稿。")


def assign_graph(workflow, graph, expected):
    require_revision(workflow, expected)
    if parsed(workflow.data) != graph:
        workflow.data = json.dumps(graph, ensure_ascii=False)
        workflow.draft_revision += 1
