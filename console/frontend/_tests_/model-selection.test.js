import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

function load(file, dependencies) {
  const source = readFileSync(
    new URL('../src/' + file, import.meta.url),
    'utf8'
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const exports = {};
  new Function('require', 'exports', outputText)(
    name =>
      ({ react: React, 'react/jsx-runtime': jsxRuntime, ...dependencies })[
        name
      ] ?? {},
    exports
  );
  return exports;
}

let portId = 0;
const ports = load('components/workflow/nodes/model-ports.ts', {
  uuid: { v4: () => 'generated-' + ++portId },
});

test('single-node debug recovers legacy and generated media without treating arbitrary object refs as files', () => {
  const port = (name, producer, output = 'file', type = 'object') => ({
    name,
    schema: {
      type,
      value: { type: 'ref', content: { nodeId: producer, name: output } },
    },
  });
  for (const node of ['agent::one', 'spark-llm::one']) {
    assert.deepEqual(
      ports.debugInputType(
        node,
        port('SYSTEM_AUDIO', 'node-start::one', 'clip')
      ),
      { fileType: 'audio', type: 'string' }
    );
    assert.deepEqual(
      ports.debugInputType(
        node,
        port('SYSTEM_IMAGE', 'node-start::one', 'images', 'array-object')
      ),
      { fileType: 'image', type: 'array-string' }
    );
    assert.equal(
      ports.debugInputType(node, port('custom', 'speech-generation::one'))
        .fileType,
      'audio'
    );
    assert.equal(
      ports.debugInputType(node, port('custom', 'image-generation::one'))
        .fileType,
      'image'
    );
    assert.equal(
      ports.debugInputType(node, port('metadata', 'code::one')).type,
      'object'
    );
    assert.equal(
      ports.debugInputType(
        node,
        port('filename', 'image-generation::one', 'file.name')
      ).type,
      'object'
    );
  }
  assert.equal(
    ports.debugInputType('code::one', port('SYSTEM_AUDIO', 'node-start::one'))
      .type,
    'object'
  );
});

test('named image and audio ports retain their identity through repeated insertion and model changes', () => {
  const data = { inputs: [], outputs: [] };
  for (const kind of ['image', 'audio', 'image', 'audio']) {
    data.inputs.push(ports.newNodeInput(data.inputs, kind));
  }
  assert.deepEqual(
    data.inputs.map(port => port.name),
    ['image', 'audio', 'image_2', 'audio_2']
  );
  assert.equal(new Set(data.inputs.map(port => port.id)).size, 4);
  data.inputs[0].name = 'portrait';
  data.inputs[0].schema.value.content = {
    nodeId: 'code::source',
    name: 'file',
  };
  const original = structuredClone(data);
  ports.applyModelPorts(data, { multiMode: true }, 'reason');
  assert.deepEqual(data, original);
  for (const nodeId of ['spark-llm::one', 'agent::one']) {
    assert.deepEqual(
      data.inputs.map(port => ports.debugInputType(nodeId, port).fileType),
      ['image', 'audio', 'image', 'audio']
    );
    const image = structuredClone(data.inputs[0]);
    image.schema.value.content.nodeId = 'speech-generation::one';
    assert.equal(ports.debugInputType(nodeId, image).fileType, 'image');
  }
});

test('capability changes preserve bound port IDs, position and values even for legacy names', () => {
  const text = {
    id: 'plain',
    name: 'query',
    schema: { value: { type: 'literal', content: 'keep me' } },
  };
  const image = {
    id: 'old-image',
    name: 'SYSTEM_IMAGE',
    schema: {
      value: { type: 'ref', content: { nodeId: 'upstream', id: 'file' } },
    },
  };
  const reasoning = {
    id: 'old-reasoning',
    name: 'REASONING_CONTENT',
    schema: { type: 'string' },
  };
  const data = { inputs: [text, image], outputs: [reasoning] };
  const before = structuredClone(data);
  for (const selected of [
    { multiMode: true, isThink: true },
    { multiMode: false, isThink: false },
    {},
  ]) {
    ports.applyModelPorts(data, selected, 'reason');
    assert.deepEqual(data, before);
  }
});

test('only explicit capabilities create new model ports and switching models is idempotent', () => {
  const data = { inputs: [{ id: 'old', name: 'query' }], outputs: [] };
  for (const serviceId of ['image_understanding', 'xdeepseekr1']) {
    ports.applyModelPorts(data, { serviceId }, 'reason');
    assert.deepEqual(data, {
      inputs: [{ id: 'old', name: 'query' }],
      outputs: [],
    });
  }
  ports.applyModelPorts(data, { multiMode: true, isThink: true }, 'reason');
  const before = structuredClone(data);
  assert.deepEqual(
    data.inputs.map(item => item.name),
    ['SYSTEM_IMAGE', 'query']
  );
  assert.equal(data.outputs[0].name, 'REASONING_CONTENT');
  ports.applyModelPorts(data, { multiMode: true, isThink: true }, 'reason');
  assert.deepEqual(data, before);
});

test('agent retains missing model ID during load/failure and asks for reselection after a successful list', () => {
  const Picker = load('pages/agents/agent-model-picker.tsx', {
    antd: { Select: 'select' },
  }).default;
  const changes = [];
  const props = {
    modelId: 22,
    modelName: 'former',
    busy: false,
    onChange: value => changes.push(value),
  };
  let tree;
  function render(extra) {
    const element = React.createElement(Picker, { ...props, ...extra });
    act(() => {
      if (tree) tree.update(element);
      else tree = create(element);
    });
    return tree.root.findByType('select').props;
  }
  for (const loading of [true, false]) {
    assert.equal(render({ loading }).value, 22);
    assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  }
  const choice = render({
    loading: false,
    models: [{ id: 23, name: 'replacement' }],
  });
  assert.equal(choice.options[0].disabled, true);
  assert.equal(choice.value, 22);
  assert.match(
    tree.root.findByProps({ role: 'alert' }).children.join(''),
    /重新选择/
  );
  assert.deepEqual(changes, []);
  act(() => choice.onChange(23));
  assert.deepEqual(changes, [23]);
  act(() => tree.unmount());
});

test('workflow picker keeps the stored reference and distinguishes loading, failed and ready catalogs', () => {
  const nodeParam = { llmId: 44, modelName: 'former' };
  const candidates = [{ id: 22, llmId: 44, name: 'different', tag: [] }];
  const calls = [];
  const store = {
    currentFlow: { appId: 'app' },
    setModels: id => calls.push(id),
    getCurrentStore: () => () => () => {},
  };
  function Select(props) {
    return React.createElement('select', props);
  }
  Select.Option = 'option';
  const Picker = load(
    'components/workflow/nodes/components/model-select/index.tsx',
    {
      ahooks: { useMemoizedFn: fn => fn },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: { Button: 'button', Tooltip: 'aside' },
      '../../model-ports': ports,
      '../../model-avatar': { workflowModelAvatar: () => '' },
      '@ant-design/icons': { SlidersOutlined: () => null },
      '@/store/user-store': () => ({}),
      '@/components/workflow/store/use-flows-manager': selector =>
        selector(store),
      '@/components/workflow/hooks/use-node-common': {
        useNodeCommon: () => ({
          models: candidates,
          nodeParam,
          model: ports.selectedWorkflowModel(candidates, nodeParam.modelId),
        }),
      },
      '@/components/workflow/ui': { FlowSelect: Select },
    }
  ).default;
  let tree;
  function render(status, appId = 'app') {
    store.modelCatalog = { appId, status };
    const element = React.createElement(Picker, {
      id: 'spark-llm',
      data: { nodeParam },
    });
    act(() => {
      if (tree)
        tree.update(React.cloneElement(element, { data: { nodeParam } }));
      else tree = create(element);
    });
    return tree.root.findAllByProps({ role: 'alert' });
  }
  assert.equal(render('loading').length, 0);
  assert.equal(render('ready', 'another-app').length, 0);
  assert.match(render('error')[0].children[0], /loadFailed/);
  const retry = tree.root.findAllByType('button').at(-1);
  act(() => retry.props.onClick());
  assert.deepEqual(calls, ['app']);
  assert.match(render('ready')[0].children.join(''), /unavailable/);
  assert.equal(tree.root.findByType('select').props.value, 'former');
  assert.equal(nodeParam.modelId, undefined);
  assert.equal(nodeParam.llmId, 44);
  act(() => tree.unmount());
});

test('workflow model select omits retainedPorts notice while preserving connected media and reasoning ports on switch', () => {
  const zhWorkflow = readFileSync(
    new URL('../src/locales/zh-ZH/workflow.ts', import.meta.url),
    'utf8'
  );
  const enWorkflow = readFileSync(
    new URL('../src/locales/en-En/workflow.ts', import.meta.url),
    'utf8'
  );
  assert.equal(zhWorkflow.includes('retainedPorts'), false);
  assert.equal(enWorkflow.includes('retainedPorts'), false);

  const candidates = [
    {
      id: 10,
      llmId: 100,
      name: 'MultimodalThink',
      domain: 'mm-think',
      serviceId: 'svc-1',
      url: 'https://example.test/v1',
      provider: 'openai',
      multiMode: true,
      isThink: true,
      tag: [],
    },
    {
      id: 11,
      llmId: 101,
      name: 'PlainUndeclared',
      domain: 'plain',
      serviceId: 'svc-2',
      url: 'https://example.test/v1',
      provider: 'openai',
      tag: [],
    },
  ];
  const nodeData = {
    nodeParam: { modelId: 10, llmId: 100, modelName: 'MultimodalThink' },
    inputs: [
      {
        id: 'img-port-1',
        name: 'SYSTEM_IMAGE',
        customParameterType: 'image_understanding',
        fileType: 'image',
        schema: {
          type: 'string',
          value: {
            type: 'ref',
            content: { nodeId: 'node-start::1', id: 'f1', name: 'photo' },
          },
        },
      },
    ],
    outputs: [
      {
        id: 'reason-port-1',
        name: 'REASONING_CONTENT',
        customParameterType: 'deepseekr1',
        schema: { type: 'string' },
      },
      { id: 'out-1', name: 'output', schema: { type: 'string' } },
    ],
  };
  let savedNode = { id: 'spark-llm::1', data: structuredClone(nodeData) };
  let autoSaved = 0;
  const flowStore = {
    setNode: (_id, updater) => {
      savedNode = updater(savedNode);
    },
  };
  const managerStore = {
    currentFlow: { appId: 'app' },
    modelCatalog: { appId: 'app', status: 'ready' },
    setModels: () => {},
    autoSaveCurrentFlow: () => {
      autoSaved += 1;
    },
    getCurrentStore: () => selector => selector(flowStore),
  };
  function Select(props) {
    return React.createElement('select', props);
  }
  Select.Option = 'option';
  const Picker = load(
    'components/workflow/nodes/components/model-select/index.tsx',
    {
      ahooks: { useMemoizedFn: fn => fn },
      lodash: { cloneDeep: value => structuredClone(value) },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: { Button: 'button', Tooltip: 'aside' },
      '../../model-ports': ports,
      '../../model-avatar': { workflowModelAvatar: () => '' },
      '@/components/workflow/nodes/model-settings': {
        readModelSettings: () => [],
        writeModelSetting: () => {},
      },
      '@ant-design/icons': { SlidersOutlined: () => null },
      '@/store/user-store': selector => selector({ user: { uid: 'u1' } }),
      '@/components/workflow/store/use-flows-manager': selector =>
        selector(managerStore),
      '@/components/workflow/hooks/use-node-common': {
        useNodeCommon: () => ({
          models: candidates,
          nodeParam: nodeData.nodeParam,
          model: ports.selectedWorkflowModel(
            candidates,
            nodeData.nodeParam.modelId
          ),
        }),
      },
      '@/components/workflow/ui': { FlowSelect: Select },
    }
  ).default;

  let tree;
  act(() => {
    tree = create(
      React.createElement(Picker, { id: 'spark-llm::1', data: nodeData })
    );
  });
  act(() => {
    tree.root.findByType('select').props.onChange(11);
  });
  act(() => {
    tree.update(
      React.createElement(Picker, { id: 'spark-llm::1', data: savedNode.data })
    );
  });

  assert.equal(tree.root.findAllByProps({ role: 'status' }).length, 0);
  assert.equal(savedNode.data.nodeParam.modelId, 11);
  assert.equal(savedNode.data.inputs[0].id, 'img-port-1');
  assert.deepEqual(savedNode.data.inputs[0].schema.value.content, {
    nodeId: 'node-start::1',
    id: 'f1',
    name: 'photo',
  });
  assert.equal(savedNode.data.outputs[0].id, 'reason-port-1');
  assert.equal(savedNode.data.outputs[0].name, 'REASONING_CONTENT');
  assert.equal(autoSaved, 1);
  act(() => tree.unmount());
});
