"""Console → Workflow → Database DML API → disposable MySQL 8."""

import os
import subprocess
from ast import literal_eval

from astron_console.knowledge.models import Database
from harness import IntegrationCase, graph_with, service
from mysql_fixture import mysql_server


class DatabaseTests(IntegrationCase):
    @classmethod
    def sql(cls, statement):
        # Use an independent native client so an uncommitted write cannot pass.
        return subprocess.check_output(
            [
                "mysql",
                "--no-defaults",
                "--protocol=TCP",
                "-h127.0.0.1",
                "-P" + cls.db["MYSQL_PORT"],
                "-u" + cls.db["MYSQL_USER"],
                "--batch",
                "--skip-column-names",
                cls.db["MYSQL_DATABASE"],
            ],
            input=statement,
            text=True,
            timeout=5,
            env={"PATH": os.environ["PATH"], "MYSQL_PWD": cls.db["MYSQL_PASSWORD"]},
        ).strip()

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.db = cls.enterClassContext(mysql_server())
        cls.sql("""
            CREATE TABLE database_meta (id BIGINT PRIMARY KEY, uid VARCHAR(64));
            CREATE TABLE schema_meta (database_id BIGINT, schema_name VARCHAR(64));
            INSERT INTO database_meta VALUES (71, 'integration-user');
            INSERT INTO schema_meta VALUES (71, 'integration_test');
            CREATE TABLE tickets (id BIGINT PRIMARY KEY, uid VARCHAR(128), title VARCHAR(100));
        """)
        url = cls.enterClassContext(service("database", {**cls.db, "DB_TYPE": "mysql"}))
        cls.start_workflow(TEST_BACKEND="database", PGSQL_BASE_URL=url)

    def setUp(self):
        super().setUp()
        self.sql(
            "TRUNCATE tickets; INSERT INTO tickets VALUES "
            "(1,'integration-user','seed'), (2,'other','seed')"
        )
        Database.objects.create(db_id=71, name="tickets", uid=self.user.pk, app_id="dbapp")

    def execute(self, sql, text="seed"):
        node = {
            "id": "database::tickets",
            "data": {
                "nodeParam": {"dbId": 71, "mode": 0, "sql": sql},
                "inputs": [
                    {
                        "name": "title",
                        "schema": {
                            "type": "string",
                            "value": {
                                "type": "ref",
                                "content": {"nodeId": "START", "name": "AGENT_USER_INPUT"},
                            },
                        },
                    }
                ],
                "outputs": [
                    {"name": "outputList", "schema": {"type": "array", "items": {"type": "object"}}}
                ],
            },
        }
        return self.run_graph(graph_with(node, "outputList", "array"), text, app_id="dbapp")

    # The End node interpolates an array into text using Python list notation.
    def test_read(self):
        run, _ = self.execute("SELECT title FROM tickets WHERE title = {{title}}")
        self.assertEqual(run.status, "completed", run.events[-1:])
        self.assertEqual(literal_eval(run.output), [{"title": "seed"}])

    def test_write(self):
        run, _ = self.execute("INSERT INTO tickets (title) VALUES ({{title}})", "O'Brien")
        self.assertEqual(run.status, "completed", run.events[-1:])
        rows = literal_eval(run.output)
        self.assertEqual(len(rows), 1)
        self.assertEqual(
            self.sql("SELECT id, uid, title FROM tickets WHERE id > 2"),
            f"{rows[0]['id']}\tdbapp:integration-user\tO'Brien",
        )

    def test_missing_table(self):
        run, frames = self.execute("SELECT title FROM missing_table WHERE title = {{title}}")
        self.assertEqual((run.status, run.output), ("failed", ""))
        for stream in (frames, run.events):
            self.assertEqual(stream[-1]["workflow_step"]["node"]["id"], "database::tickets")
            self.assertEqual(stream[-1]["code"], 21000)
        self.assertEqual(self.sql("SELECT COUNT(*) FROM tickets"), "2")
