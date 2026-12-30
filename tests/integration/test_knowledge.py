"""Console → Workflow → Knowledge → controlled RAGFlow retrieval over HTTP.

The external RAGFlow service and its embedding provider are not running. The
fixture ranks local passages by cosine similarity of binary word vectors.
"""

import json
import math
import secrets

from astron_console.knowledge.models import Document, Repo
from harness import IntegrationCase, JsonHandler, graph_with, http_server, service


class RetrievalHandler(JsonHandler):
    def do_POST(self):
        if self.path != "/api/v1/retrieval":
            return self.send_error(404)
        if self.headers.get("Authorization") != f"Bearer {self.server.token}":
            return self.send_error(401)
        request = self.json_body()
        self.server.calls.append(request)
        if self.server.fail:
            return self.respond({"code": 102, "message": "index unavailable"})

        query = set(request["question"].lower().split())
        chunks = []
        for content in ("Shipping takes five days", "Returns take fourteen days"):
            words = set(content.lower().split())
            score = len(query & words) / math.sqrt(len(query) * len(words))
            if score >= request["similarity_threshold"]:
                chunks.append(
                    {
                        "document_id": "doc-policy",
                        "document_keyword": "Policies",
                        "content": content,
                        "similarity": score,
                    }
                )
        chunks.sort(key=lambda chunk: chunk["similarity"], reverse=True)
        self.respond({"code": 0, "data": {"chunks": chunks[: request["top_k"]]}})


def knowledge_graph(repo):
    node = {
        "id": "knowledge-base::search",
        "data": {
            "label": "Search policies",
            "nodeParam": {
                "repoId": [repo.core_repo_id],
                "ragType": repo.tag,
                "search_mode": "direct",
                "enableChatHistoryV2": {"isEnabled": False},
                "topN": 1,
                "score": 0.3,
            },
            "inputs": [
                {
                    "name": "query",
                    "schema": {
                        "type": "string",
                        "value": {
                            "type": "ref",
                            "content": {"nodeId": "START", "name": "AGENT_USER_INPUT"},
                        },
                    },
                }
            ],
            "outputs": [{"name": "results", "schema": {"type": "array-object"}}],
        },
    }
    graph = graph_with(node, output="results", output_type="array-object")
    # Variable mode preserves the array as JSON rather than interpolating it into text.
    graph["nodes"][-1]["data"]["nodeParam"]["outputMode"] = 0
    return graph


class KnowledgeRunTests(IntegrationCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.provider = cls.enterClassContext(http_server(RetrievalHandler))
        cls.provider.token = secrets.token_urlsafe(24)
        url = cls.enterClassContext(
            service(
                "knowledge",
                {"RAGFLOW_BASE_URL": cls.provider.url, "RAGFLOW_API_TOKEN": cls.provider.token},
            )
        )
        cls.start_workflow(TEST_BACKEND="knowledge", KNOWLEDGE_BASE_URL=url)

    def execute(self, query, *, fail=False):
        self.provider.calls.clear()
        self.provider.fail = fail
        repo = Repo.objects.create(
            user_id=self.user.pk,
            name="Policies",
            core_repo_id="repo-policy",
            ragflow_dataset_id="dataset-policy",
            tag="Ragflow-RAG",
        )
        Document.objects.create(repo_id=repo.pk, uuid="doc-policy", enabled=1)
        Document.objects.create(repo_id=repo.pk, uuid="doc-disabled", enabled=0)
        run, frames = self.run_graph(knowledge_graph(repo), text=query)
        self.assertEqual(
            self.provider.calls,
            [
                {
                    "question": query,
                    "dataset_ids": ["dataset-policy"],
                    "document_ids": ["doc-policy"],
                    "top_k": 1,
                    "similarity_threshold": 0.3,
                    "vector_similarity_weight": 0.2,
                }
            ],
        )
        return run, frames

    def assert_results(self, query, expected):
        run, frames = self.execute(query)
        self.assertEqual(run.status, "completed")
        self.assertEqual(json.loads(run.output), {"output": expected})
        for messages in (frames, run.events):
            nodes = [frame["workflow_step"]["node"] for frame in messages]
            self.assertIn(
                {"results": expected},
                [node["outputs"] for node in nodes if node["id"] == "knowledge-base::search"],
            )

    def test_ranked_retrieval(self):
        self.assert_results(
            "returns days",
            [
                {
                    "score": 2 / math.sqrt(8),
                    "docId": "doc-policy",
                    "title": "Policies",
                    "content": "Returns take fourteen days",
                    "context": "Returns take fourteen days",
                    "references": {},
                }
            ],
        )

    def test_no_matches(self):
        # Both passages contain "days", but 1/4 is below the configured threshold.
        self.assert_results("payment due business days", [])

    def test_retrieval_error(self):
        run, frames = self.execute("shipping", fail=True)
        self.assertEqual(run.status, "failed")
        self.assertEqual(run.output, "")
        for messages in (frames, run.events):
            errors = [frame for frame in messages if frame["code"] != 0]
            self.assertTrue(errors, "Missing Knowledge error frame")
            error = errors[0]
            self.assertEqual(error["workflow_step"]["node"]["id"], "knowledge-base::search")
            self.assertEqual(error["code"], 20500)
            self.assertIn("10029", error["message"])
            self.assertIn("index unavailable", error["message"])
