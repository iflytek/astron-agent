import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ClarificationPreview from '../src/pages/workflow/components/natural-language-authoring/clarification.tsx';
import {
  display,
  presentChange,
} from '../src/pages/workflow/components/natural-language-authoring/change-fields.ts';

import { linearWorkflowSteps } from '../src/pages/workflow/components/natural-language-authoring/workflow-path.ts';

test('workflow preview follows connections even when the end node was created first', () => {
  const node = (id, label) => ({ id, data: { label } });
  const nodes = [
    node('a', '接收主题和要求'),
    node('c', '输出文案'),
    node('b', '撰写小红书文案'),
  ];
  const edges = [
    { source: 'b', target: 'c' },
    { source: 'a', target: 'b' },
  ];
  assert.deepEqual(linearWorkflowSteps({ nodes, edges }), [
    '接收主题和要求',
    '撰写小红书文案',
    '输出文案',
  ]);
  assert.deepEqual(linearWorkflowSteps(), []);
  assert.deepEqual(
    linearWorkflowSteps({
      nodes,
      edges: [edges[0], { source: 'b', target: 'a' }],
    }),
    []
  );
  assert.deepEqual(
    linearWorkflowSteps({
      nodes,
      edges: [edges[0], { source: 'c', target: 'b' }],
    }),
    []
  );
});

function change(oldParams, newParams) {
  const node = nodeParam => ({ data: { label: '业务节点', nodeParam } });
  return presentChange(
    {
      kind: 'node',
      action: 'changed',
      id: 'node',
      label: '业务节点',
      before: node(oldParams),
      after: node(newParams),
    },
    id => id
  );
}

test('text template and retrieval settings are visible without opening raw JSON', () => {
  let diff = change({ prompt: 'Hi {{name}}' }, { prompt: 'Hello {{name}}' });
  assert.deepEqual(diff.fields, ['prompt']);
  assert.equal(diff.after.prompt, 'Hello {{name}}');
  diff = change({ topN: 3, score: 0 }, { topN: 6, score: 0.75 });
  assert.deepEqual(diff.fields, ['topN', 'score']);
  assert.equal(display(diff.before.score), '0');
  assert.equal(diff.rebind, false);
});

test('resource names shared by different bindings remain distinguishable', () => {
  const knowledge = suffix => ({
    repoId: ['core-' + suffix],
    repoList: [{ id: suffix, coreRepoId: 'core-' + suffix, name: '政策' }],
  });
  for (const [key, before, after] of [
    [
      'model',
      { modelId: 1, modelName: '通用' },
      { modelId: 2, modelName: '通用' },
    ],
    ['knowledge', knowledge('one'), knowledge('two')],
    [
      'tool',
      { toolName: '查询', pluginId: 'one', operationId: 'query', version: '1' },
      { toolName: '查询', pluginId: 'two', operationId: 'query', version: '1' },
    ],
  ]) {
    const diff = change(before, after);
    assert.deepEqual(diff.fields, [key]);
    assert.equal(diff.rebind, true);
    assert.notEqual(display(diff.before[key]), display(diff.after[key]));
    assert.match(display(diff.after[key]), /#(2|core-two|two)/);
  }
});

test('a clarification presents its proposed steps before the question and only offers the available choices', () => {
  const turn = {
    kind: 'clarification',
    question: '使用哪个发送工具？',
    outline: ['输入主题', '生成文案', '发送文案'],
    choices: [{ label: '团队邮件', value: 'tool-17' }],
  };
  const render = turn =>
    renderToStaticMarkup(
      createElement(ClarificationPreview, {
        turn,
        disabled: false,
        onChoose() {},
      })
    );
  const proposal = render(turn);
  assert.match(
    proposal,
    /<ol><li>输入主题<\/li><li>生成文案<\/li><li>发送文案<\/li><\/ol>[\s\S]*使用哪个发送工具/
  );
  assert.match(proposal, /团队邮件/);
  assert.equal(proposal.match(/<button\b/g)?.length, 1);
  assert.doesNotMatch(proposal, /tool-17/);
  const legacy = render({ kind: 'clarification', question: turn.question });
  assert.match(legacy, /使用哪个发送工具/);
  assert.doesNotMatch(legacy, /<ol>|<button\b/);
});
