import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const compiled = ts.transpileModule(
  readFileSync(new URL('./workflow-media-value.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS } }
).outputText;
const exports = {};
new Function('exports', compiled)(exports);
const { workflowFile, workflowMediaValue } = exports;
const image = {
  artifactId: 31,
  name: 'image.png',
  contentType: 'image/png',
  downloadUrl: '/console-api/workflow/artifacts/31/content?spaceId=7',
};
const audio = {
  artifactId: 32,
  name: 'speech.mp3',
  contentType: 'audio/mpeg',
  downloadUrl: '/console-api/workflow/artifacts/32/content',
};
test('live and reopened structured replies retain ordered files and sibling data', () => {
  const end = {
    output: 'seven four nine',
    attachments: [image, audio],
    counts: { ok: true },
  };
  for (const value of [end, JSON.stringify(end)]) {
    const media = workflowMediaValue(value);
    assert.equal(media.entries[0][1].text, 'seven four nine');
    assert.deepEqual(
      media.entries[1][1].entries.map(([, item]) => item.file.name),
      ['image.png', 'speech.mp3']
    );
    assert.deepEqual(JSON.parse(media.entries[2][1].text), { ok: true });
  }
  for (const plain of ['hello', '["hello"]', { ok: true }, null])
    assert.equal(workflowMediaValue(plain), undefined);
});
test('only accepts matching private input and artifact content endpoints', () => {
  const inputFileId = '1'.repeat(32);
  const url =
    '/console-api/workflow/runs/b33d3ad1-5192-42fc-966a-828b68f48d64/input-files/' +
    inputFileId;
  assert.equal(
    workflowFile({ ...audio, inputFileId, downloadUrl: url }).direction,
    'input'
  );
  assert.equal(
    workflowFile({
      ...image,
      downloadUrl: '/console-api/published/workflow-artifacts/31',
    }).direction,
    'output'
  );
  for (const bad of [
    'https://example.test/image',
    '/console-api/other/31',
    '/console-api/workflow/artifacts/32/content',
    '/console-api/workflow/artifacts/31/content?other=1',
    url,
  ]) {
    assert.equal(workflowFile({ ...image, downloadUrl: bad }), undefined);
  }
});
