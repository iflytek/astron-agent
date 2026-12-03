import test from 'node:test';
import assert from 'node:assert/strict';
import {
  display,
  presentChange,
} from '../src/pages/workflow/components/natural-language-authoring/change-fields.ts';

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
