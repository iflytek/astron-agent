import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

const source = readFileSync(
  new URL(
    '../src/pages/model-management/components/modal-component.tsx',
    import.meta.url
  ),
  'utf8'
);
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
}).outputText;
const translate = key => key;
async function renderForm({ model, initialEndpoint } = {}) {
  const calls = [];
  const Input = props => React.createElement('input', props);
  Input.TextArea = 'textarea';
  const module = { exports: {} };
  const dependencies = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    antd: {
      Input,
      Button: 'button',
      Select: 'select',
      Modal: 'dialog',
      Alert: 'aside',
      Skeleton: 'progress',
      message: { success() {}, warning() {} },
    },
    'react-i18next': { useTranslation: () => ({ t: translate }) },
    i18next: { t: translate },
    uuid: { v4: () => 'param' },
    '@/services/model': {
      getModelDetail: async () => model,
      modelCreate: async value => calls.push(value),
    },
    '@/types/model': {
      ModelProviderType: {
        OPENAI: 'openai',
        ANTHROPIC: 'anthropic',
        GOOGLE: 'google',
      },
      LLMSource: { CUSTOM: 0 },
    },
    '@/components/saved-credential-input': 'input',
    '@/store/space-store': select => select({ spaceId: 1, enterpriseId: 2 }),
    './model-params-table': () => null,
    '@ant-design/icons': { PlusOutlined: () => null },
    '../utils/provider': {
      DEFAULT_MODEL_PROVIDER: 'openai',
      normalizeModelProvider: provider => provider || 'openai',
    },
    '../utils/provider-group': {
      mapProviderToVendor: provider => provider || 'openai',
    },
    '../utils/model-avatar': { getEndpointModelAvatar: url => url },
    '../model-workspace.module.scss': {},
    '@/utils/http-error': { shouldShowRequestError: () => true },
  };
  new Function('require', 'module', 'exports', compiled)(
    key => {
      if (!Object.hasOwn(dependencies, key)) throw Error(key);
      return dependencies[key];
    },
    module,
    module.exports
  );
  let renderer;
  await act(async () => {
    renderer = create(
      React.createElement(module.exports.CreateModal, {
        setCreateModal() {},
        modelId: model ? '12' : undefined,
        initialEndpoint,
        showCategoryForm: false,
      })
    );
  });
  return {
    calls,
    field: name =>
      renderer.root.findAllByProps({ 'aria-label': 'model.' + name }).at(-1),
    save: () =>
      renderer.root
        .findAllByType('button')
        .find(button => button.props.children === 'model.verifyAndSave'),
    image: () => renderer.root.findByType('img').props.src,
    close: () => act(() => renderer.unmount()),
  };
}
const input = (form, key, value) =>
  act(() => form.field(key).props.onChange({ target: { value } }));
const select = (form, key, value) =>
  act(() => form.field(key).props.onChange(value));

test('self-hosted form requires model ID and only sends a key when authentication is selected', async () => {
  const form = await renderForm({
    initialEndpoint: 'https://api.openai.com/v1',
  });
  assert.equal(form.image(), 'https://api.openai.com/v1');
  input(form, 'interfaceAddress', 'http://model.lan/v1');
  assert.equal(form.image(), 'http://model.lan/v1');
  input(form, 'apiKey', 'cloud-key');
  select(form, 'authMode', 'none');
  assert.equal(form.field('apiKey'), undefined);
  assert.equal(form.save().props.disabled, true);
  input(form, 'modelId', ' local-model-id ');
  assert.equal(form.save().props.disabled, false);
  await act(async () => form.save().props.onClick());
  const [body] = form.calls;
  assert.equal(body.modelName, 'local-model-id');
  assert.equal(body.domain, 'local-model-id');
  assert.equal(body.description, '');
  assert.equal(body.authMode, 'none');
  for (const key of ['apiKey', 'apiKeyMasked', 'icon', 'isThink', 'multiMode'])
    assert.equal(key in body, false, key);
  select(form, 'protocol', 'anthropic');
  assert.equal(form.field('authMode'), undefined);
  assert.equal(form.save().props.disabled, true);
  form.close();
});

test('editing retains a masked key for the same origin and requires a replacement for a new origin', async () => {
  const model = {
    id: 12,
    name: 'retained',
    domain: 'test-id',
    url: 'https://example.test/v1',
    apiKey: '********',
    config: '[]',
    tag: ['kept'],
    isThink: true,
    multiMode: true,
  };
  const form = await renderForm({ model });
  input(form, 'interfaceAddress', 'https://example.test:443/v2');
  await act(async () => form.save().props.onClick());
  assert.equal(form.calls[0].authMode, 'api_key');
  assert.equal(form.calls[0].apiKeyMasked, false);
  for (const key of ['apiKey', 'isThink', 'multiMode'])
    assert.equal(key in form.calls[0], false, key);
  assert.deepEqual(form.calls[0].tag, ['kept']);
  input(form, 'interfaceAddress', 'https://proxy.test/v1');
  assert.equal(form.field('apiKey').props.value, '');
  assert.equal(form.save().props.disabled, true);
  input(form, 'apiKey', 'replacement-key');
  await act(async () => form.save().props.onClick());
  assert.equal(form.calls[1].apiKeyMasked, true);
  assert.equal(form.calls[1].apiKey, 'replacement-key');
  form.close();
});
