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

function change(oldParams, newParams, kind) {
  const node = nodeParam => ({
    nodeType: kind,
    data: { label: '业务节点', nodeParam },
  });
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

test('extended resource changes stay visible even when names or ports match', () => {
  for (const [kind, field, original, changed] of [
    ['agent', 'agent', { agentName: '分析', agentId: 1 }, { agentId: 2 }],
    [
      'flow',
      'childWorkflow',
      { flowId: 'child', version: '1' },
      { version: '2' },
    ],
    [
      'mcp',
      'mcp',
      { mcpServerId: '1', toolName: 'search' },
      { mcpServerId: '2' },
    ],
    [
      'rpa',
      'robot',
      { projectId: 'robot', assistantId: 1, version: 1 },
      { assistantId: 2 },
    ],
    ['database', 'table', { dbId: '1', tableName: 'orders' }, { dbId: '2' }],
  ]) {
    const diff = change(original, { ...original, ...changed }, kind);
    assert.deepEqual(diff.fields, [field]);
    assert.equal(diff.rebind, true);
  }
  assert.equal(
    change({ flowId: 'a' }, { flowId: 'b' }, 'node-variable').rebind,
    false
  );
});

test('iteration policy and extractor field changes have visible before and after values', () => {
  const before = { maxConcurrency: 2, errorStrategy: 'fail_fast' };
  const after = { maxConcurrency: 7, errorStrategy: 'continue' };
  const iteration = change(before, after, 'iteration');
  assert.deepEqual(iteration.fields, ['config']);
  assert.deepEqual(iteration.before.config, before);
  assert.deepEqual(iteration.after.config, after);
  const node = (description, required) => ({
    nodeType: 'extractor-parameter',
    data: {
      outputs: [
        { name: 'date', required, schema: { type: 'string', description } },
      ],
    },
  });
  const extractor = presentChange(
    {
      kind: 'node',
      action: 'changed',
      before: node('创建日期', false),
      after: node('到期日期', true),
    },
    id => id
  );
  assert.deepEqual(extractor.fields, ['outputs']);
  assert.match(display(extractor.before.outputs), /创建日期/);
  assert.match(display(extractor.after.outputs), /到期日期/);
  assert.equal(extractor.after.outputs[0].required, true);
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
