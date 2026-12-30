import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import * as jsx from 'react/jsx-runtime';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

const { outputText } = ts.transpileModule(
  readFileSync(
    new URL('../src/components/agent-media.tsx', import.meta.url),
    'utf8'
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2020,
    },
  }
);
const exports = {};
const dependencies = {
  react: React,
  '@/utils/http': {
    default: {
      get: async () => ({ data: new Blob(['image'], { type: 'image/png' }) }),
    },
  },
  'react/jsx-runtime': jsx,
  antd: { Button: 'button', Modal: 'dialog' },
  '@ant-design/icons': Object.fromEntries(
    [
      'CloseOutlined',
      'DownloadOutlined',
      'FileImageOutlined',
      'LoadingOutlined',
      'PaperClipOutlined',
      'ReloadOutlined',
    ].map(name => [name, 'i'])
  ),
};
new Function('exports', 'require', outputText)(
  exports,
  key => dependencies[key] || {}
);
const { AgentMedia, attachmentSupport } = exports;
const image = { id: '1', name: 'draft.png', contentType: 'image/png' };

test('unknown or supported input capabilities keep the composer quiet', () => {
  for (const capabilities of [
    undefined,
    { imageInput: 'unknown' },
    { imageInput: 'supported' },
  ])
    assert.deepEqual(attachmentSupport([image], capabilities), {
      blocked: false,
      message: '',
    });
  assert.equal(
    attachmentSupport([image], { imageInput: 'unsupported' }).blocked,
    true
  );
});
test('workflow image drafts render a thumbnail, support expansion and remove one file', async () => {
  const localFile = new Blob(['draft'], { type: 'image/png' });
  let removed = 0;
  let ui;
  await act(async () => {
    ui = create(
      React.createElement(AgentMedia, {
        file: image,
        localFile,
        onRemove: () => {
          removed++;
        },
      })
    );
  });
  const thumbnail = ui.root.findByProps({ 'aria-label': '查看大图 draft.png' });
  assert.match(thumbnail.findByType('img').props.src, /^blob:/);
  act(() => thumbnail.props.onClick());
  assert.equal(ui.root.findByType('dialog').props.open, true);
  act(() => ui.root.findByType('dialog').props.onCancel());
  assert.equal(ui.root.findAllByType('dialog').length, 0);
  act(() =>
    ui.root.findByProps({ 'aria-label': '移除 draft.png' }).props.onClick()
  );
  assert.equal(removed, 1);
  act(() => ui.unmount());
});

test('server-backed image viewer only offers downloads for generated images', async () => {
  const downloadUrl = '/console-api/agents/1/files/1';
  for (const [direction, props, expected] of [
    ['input', { onRemove: () => {} }, false],
    ['input', { preview: true }, false],
    [undefined, {}, false],
    ['output', {}, true],
    [undefined, { preview: true }, true], // Model trial generation results predate direction.
  ]) {
    let ui;
    await act(async () => {
      ui = create(
        React.createElement(AgentMedia, {
          ...props,
          file: { ...image, direction, downloadUrl },
        })
      );
    });
    const thumbnail = ui.root.findByProps({
      'aria-label': '查看大图 draft.png',
    });
    assert.equal(thumbnail.props.disabled, false);
    act(() => thumbnail.props.onClick());
    const modal = ui.root.findByType('dialog');
    assert.equal(
      modal.findAllByProps({ 'aria-label': '下载 draft.png' }).length,
      expected ? 1 : 0
    );
    act(() => ui.unmount());
  }
});
