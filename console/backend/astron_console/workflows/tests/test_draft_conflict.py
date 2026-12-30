import json

from django.test import SimpleTestCase

from astron_console.workflows.draft_revision import DraftConflict, handle_conflicts


class DraftConflictTests(SimpleTestCase):
    def test_conflict_returns_only_public_message(self):
        class DetailedConflict(DraftConflict):
            def __str__(self):
                return "internal diagnostic"

        @handle_conflicts
        def view():
            raise DetailedConflict("Reload the draft.")

        result = view()
        self.assertEqual(result.status_code, 409)
        self.assertEqual(
            json.loads(result.content),
            {"code": 409, "message": "Reload the draft.", "data": None},
        )
