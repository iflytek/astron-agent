import assert from 'node:assert/strict';
import test from 'node:test';
import { toggleKnowledgeSelection } from '../src/components/workflow/modal/knowledge-selection.js';

import {
  applyRerankId,
  clearRerankIdForNonRagflow,
} from '../src/components/workflow/modal/knowledge-rerank.js';

test('applyRerankId trims and stores a configured model ID', () => {
  const nodeParam = {};

  applyRerankId(nodeParam, 'Ragflow-RAG', '  bge-reranker-v2-m3  ');

  assert.equal(nodeParam.rerankId, 'bge-reranker-v2-m3');
});

test('applyRerankId removes an empty model ID from the workflow DSL', () => {
  const nodeParam = {
    rerankId: 'old-reranker',
  };

  applyRerankId(nodeParam, 'Ragflow-RAG', '   ');

  assert.equal('rerankId' in nodeParam, false);
});

test('applyRerankId removes stale configuration for another RAG strategy', () => {
  const nodeParam = {
    rerankId: 'old-reranker',
  };

  applyRerankId(nodeParam, 'CBG-RAG', 'old-reranker');

  assert.equal('rerankId' in nodeParam, false);
});

test('RAGFlow knowledge changes preserve the configured rerank model', () => {
  const nodeParam = {
    rerankId: 'bge-reranker-v2-m3',
  };

  clearRerankIdForNonRagflow(nodeParam, 'Ragflow-RAG');

  assert.equal(nodeParam.rerankId, 'bge-reranker-v2-m3');
});

test('switching knowledge strategies clears only the new node reranker', () => {
  const node = { data: { nodeParam: { rerankId: 'reranker' } } };
  const repo = { id: '1', coreRepoId: 'dataset', tag: 'CBG-RAG' };
  const next = toggleKnowledgeSelection(node, repo, false);
  assert.equal(next.data.nodeParam.rerankId, undefined);
  assert.equal(node.data.nodeParam.rerankId, 'reranker');
  const same = toggleKnowledgeSelection(
    node,
    { ...repo, tag: 'Ragflow-RAG' },
    false
  );
  assert.equal(same.data.nodeParam.rerankId, 'reranker');
});
