import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import * as jsx from 'react/jsx-runtime';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

const { outputText } = ts.transpileModule(
  readFileSync(
    new URL('../src/components/media-generation.tsx', import.meta.url),
    'utf8'
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }
);

async function trial(t, getStatus) {
  const requests = [],
    reads = [],
    storage = new Map();
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    'sessionStorage'
  );
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  });
  const target = new EventTarget();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: target,
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else delete globalThis.window;
  });
  const verified = [];
  const input = Object.assign(props => React.createElement('input', props), {
    TextArea: 'textarea',
  });
  const exports = {};
  const modules = {
    react: React,
    'react/jsx-runtime': jsx,
    antd: { Input: input, Button: 'button', Alert: 'aside' },
    uuid: { v4: () => 'paid-request' },
    '@/pages/agents/errors': { errorText: error => error.message },
    '@/store/user-store': read => read({ user: { uid: 'user' } }),
    '@/store/space-store': read => read({ spaceId: 1, enterpriseId: 2 }),
    './agent-media': { AgentMedia: 'output' },
    '@/utils/http': {
      post: async (_path, payload) => {
        requests.push(payload);
        throw { code: 100, message: 'Network disconnected' };
      },
      get: async path => {
        reads.push(path);
        return getStatus();
      },
    },
  };
  new Function('exports', 'require', outputText)(
    exports,
    name => modules[name]
  );
  const form = React.createElement(exports.MediaGeneration, {
    modelId: 42,
    operation: 'image',
    disabled: false,
    onVerified: value => verified.push(value),
  });
  let ui;
  const mount = () =>
    act(async () => {
      ui = create(form);
    });
  const unmount = () => act(async () => ui.unmount());
  const submit = async () => {
    await act(async () =>
      ui.root
        .findByType('textarea')
        .props.onChange({ target: { value: '一座山' } })
    );
    await act(async () =>
      ui.root.findByType('form').props.onSubmit({ preventDefault() {} })
    );
  };
  const online = () =>
    act(async () => target.dispatchEvent(new Event('online')));
  const button = text =>
    ui.root.findAllByType('button').find(item => item.children.includes(text));
  await mount();
  return {
    mount,
    unmount,
    submit,
    reads,
    requests,
    online,
    verified,
    button,
    get ui() {
      return ui;
    },
  };
}

test('lost responses and returning to a trial recover the original generation without verifying a changed connection', async t => {
  let result = { status: 'running', files: [] };
  const trialUI = await trial(t, () => result);
  await trialUI.submit();
  assert.deepEqual(trialUI.reads, [
    '/api/model/42/generation-status/paid-request',
  ]);
  await trialUI.unmount();
  result = {
    status: 'completed',
    modelVerified: false,
    files: [{ id: 'f1', name: 'image.png' }],
  };
  await trialUI.mount();
  assert.equal(
    trialUI.ui.root.findByType('output').props.file.name,
    'image.png'
  );
  assert.deepEqual(trialUI.verified, [false]);
  assert.deepEqual(
    trialUI.reads,
    Array(2).fill('/api/model/42/generation-status/paid-request')
  );
  assert.equal(trialUI.requests.length, 1);
  await trialUI.unmount();
});

test('a five-minute client timeout retains the original request and automatically resumes on reconnect', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let reads = 0;
  const trialUI = await trial(t, () => {
    if (++reads === 1) {
      now += 300001;
      return { status: 'running', files: [] };
    }
    return {
      status: 'unknown',
      message: '服务未能确认上游结果，已停止查询。',
      files: [],
    };
  });
  await trialUI.submit();
  assert.equal(trialUI.button('继续等待').props.type, 'primary');
  await trialUI.online();
  assert.deepEqual(
    trialUI.reads,
    Array(2).fill('/api/model/42/generation-status/paid-request')
  );
  assert.equal(trialUI.button('继续等待'), undefined);
  assert.match(trialUI.ui.root.findByType('aside').props.message, /停止查询/);
  await trialUI.online();
  assert.equal(trialUI.reads.length, 2);
  assert.equal(trialUI.requests.length, 1);
  await trialUI.unmount();
});

test('an offline request can be recovered manually with the same ID', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: false },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete globalThis.navigator;
  });
  let offline = true;
  const trialUI = await trial(t, () => {
    if (offline) throw { code: 100 };
    return { status: 'completed', modelVerified: true, files: [] };
  });
  await trialUI.submit();
  offline = false;
  await act(async () => trialUI.button('继续等待').props.onClick());
  assert.deepEqual(
    trialUI.reads,
    Array(2).fill('/api/model/42/generation-status/paid-request')
  );
  assert.equal(trialUI.requests.length, 1);
  assert.deepEqual(trialUI.verified, [true]);
  await trialUI.unmount();
});
