"""Run the durable automation worker independently from ASGI web workers."""

import time

from django.core.management.base import BaseCommand
from django.db import close_old_connections

from astron_console.resources.generation import purge_expired_trials
from astron_console.workflows.automation import (
    claim_due,
    claim_pending,
    execute_claim,
    reap_abandoned,
)
from astron_console.workflows.models import WorkflowAuthoringTurn


class Command(BaseCommand):
    help = "Execute due workflow automations using durable database claims"

    def add_arguments(self, parser):
        parser.add_argument("--once", action="store_true")

    def handle(self, *args, **options):
        next_cleanup = 0.0
        while True:
            close_old_connections()
            if time.monotonic() >= next_cleanup:
                WorkflowAuthoringTurn.remove_expired()
                purge_expired_trials()
                next_cleanup = time.monotonic() + 60
            reap_abandoned()
            claim_due()
            record_id = claim_pending()
            if record_id:
                execute_claim(record_id)
            if options["once"]:
                return
            if not record_id:
                time.sleep(1)
