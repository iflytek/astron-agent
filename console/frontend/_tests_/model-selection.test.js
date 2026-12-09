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

// Matches the real /workflow/models payload from console/backend/astron_console/workflows/catalog.py (no capabilities field).
function realWorkflowModel(overrides = {}) {
  return {
    id: 42,
    modelId: 42,
    llmId: 42,
    name: 'Unknown model',
    domain: 'local-fixture',
    provider: 'openai',
    serviceId: 'local-fixture',
    llmSource: 0,
    config: '[]',
    isThink: false,
    multiMode: false,
    icon: '',
    avatarEndpoint: '',
    desc: '',
    url: '',
    ...overrides,
  };
}

test('workflow picker keeps the stored reference and distinguishes loading, failed and ready catalogs', () => {
  const nodeParam = { llmId: 44, modelName: 'former' };
  const candidates = [
    realWorkflowModel({ id: 22, modelId: 22, llmId: 44, name: 'different' }),
  ];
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

test('workflow picker omits retained-ports banner and locale key under real /workflow/models shape', () => {
  const nodeParam = { modelId: 42, llmId: 42, modelName: 'Unknown model' };
  const candidates = [
    realWorkflowModel({
      id: 42,
      modelId: 42,
      llmId: 42,
      name: 'Unknown model',
      multiMode: false,
      isThink: false,
    }),
  ];
  assert.equal('capabilities' in candidates[0], false);
  const store = {
    currentFlow: { appId: 'app' },
    modelCatalog: { appId: 'app', status: 'ready' },
    setModels: () => {},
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
          model: candidates[0],
        }),
      },
      '@/components/workflow/ui': { FlowSelect: Select },
    }
  ).default;
  let tree;
  act(() => {
    tree = create(
      React.createElement(Picker, {
        id: 'spark-llm::fixture',
        data: {
          nodeParam,
          inputs: [
            { id: 'img', name: 'SYSTEM_IMAGE', fileType: 'image', schema: {} },
          ],
          outputs: [{ id: 'reason', name: 'REASONING_CONTENT', schema: {} }],
        },
      })
    );
  });
  assert.equal(tree.root.findAllByProps({ role: 'status' }).length, 0);
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  act(() => tree.unmount());

  const zhWorkflow = load('locales/zh-ZH/workflow.ts', {}).default;
  const enWorkflow = load('locales/en-En/workflow.ts', {}).default;
  assert.equal(zhWorkflow.nodes.modelSelect.retainedPorts, undefined);
  assert.equal(enWorkflow.nodes.modelSelect.retainedPorts, undefined);
});

test('workflow inputs omit persistent field capability hints under real /workflow/models shape', () => {
  const inputsList = [
    {
      id: 'query-input',
      name: 'input',
      schema: { type: 'string', value: { type: 'literal', content: 'hi' } },
    },
    {
      id: 'image-input',
      name: 'SYSTEM_IMAGE',
      fileType: 'image',
      schema: {
        type: 'string',
        value: {
          type: 'ref',
          content: {
            nodeId: 'node-start::fixture',
            id: 'img-src',
            name: 'image',
          },
        },
      },
    },
    {
      id: 'audio-input',
      name: 'SYSTEM_AUDIO',
      fileType: 'audio',
      schema: {
        type: 'string',
        value: {
          type: 'ref',
          content: {
            nodeId: 'node-start::fixture',
            id: 'aud-src',
            name: 'audio',
          },
        },
      },
    },
  ];
  const nodeTypes = load('components/workflow/nodes/types.ts', {});
  let activeModel = realWorkflowModel({
    id: 41,
    modelId: 41,
    llmId: 41,
    provider: 'openai',
    multiMode: false,
    isThink: false,
  });
  const Inputs = load('components/workflow/nodes/components/inputs/index.tsx', {
    '../../model-ports': ports,
    '@/components/workflow/nodes/types': nodeTypes,
    antd: {
      Button: 'button',
      Dropdown: ({ children }) => React.createElement('dropdown', {}, children),
      Tooltip: ({ children }) => React.createElement('tooltip', {}, children),
    },
    '@ant-design/icons': {
      DeleteOutlined: 'i',
      PlusOutlined: 'i',
      PictureOutlined: 'i',
      AudioOutlined: 'i',
    },
    'react-i18next': { useTranslation: () => ({ t: key => key }) },
    '@/components/workflow/ui': {
      FlowNodeInput: 'input',
      FlowSelect: 'select',
      FlowCascader: 'cascader',
      FLowCollapse: ({ label, content }) =>
        React.createElement('section', {}, label, content),
    },
    '@/components/workflow/nodes/components/chat-history': {
      __esModule: true,
      default: () => null,
    },
    '@/components/workflow/store/use-flows-manager': selector =>
      selector({
        getCurrentStore: () => () => () => {},
        autoSaveCurrentFlow: () => {},
      }),
    '@/components/workflow/hooks/use-node-common': {
      useNodeCommon: () => ({
        inputs: inputsList,
        handleAddInputLine: () => {},
        handleChangeInputParam: () => {},
        allowAddInput: true,
        nodeType: 'spark-llm',
        model: activeModel,
        references: [],
        isIteratorNode: false,
        isFixedInputsNode: false,
        allowNoInputParams: true,
        canvasesDisabled: false,
        handleRemoveInputLine: () => {},
      }),
    },
    '@/components/workflow/nodes/components/single-input': {
      EnabledChatHistory: () => null,
    },
    '@/components/workflow/nodes/components/validation-indicator': {
      ValidationField: ({ children }) =>
        React.createElement('div', {}, children),
    },
  }).default;

  const collectText = node => {
    if (node == null) return '';
    if (typeof node === 'string' || typeof node === 'number')
      return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    return collectText(node.children);
  };

  for (const provider of ['openai', 'anthropic']) {
    activeModel = realWorkflowModel({
      id: provider === 'openai' ? 41 : 49,
      modelId: provider === 'openai' ? 41 : 49,
      llmId: provider === 'openai' ? 41 : 49,
      provider,
      multiMode: false,
      isThink: false,
    });
    assert.equal('capabilities' in activeModel, false);
    let tree;
    act(() => {
      tree = create(
        React.createElement(Inputs, {
          id: 'spark-llm::fixture',
          data: {
            nodeParam: {
              modelId: activeModel.id,
              llmId: activeModel.llmId,
              source: provider,
            },
            inputs: inputsList,
          },
        })
      );
    });
    assert.equal(tree.root.findAllByProps({ role: 'status' }).length, 0);
    assert.equal(
      collectText(tree.toJSON()).includes('unsupportedInput'),
      false
    );
    act(() => tree.unmount());
  }
});

test('workflow picker switching models under real /workflow/models shape preserves SYSTEM_IMAGE, REASONING_CONTENT port IDs, edges and downstream refs on save', () => {
  const models = [
    realWorkflowModel({
      id: 45,
      modelId: 45,
      llmId: 45,
      name: 'Supported media and reasoning',
      multiMode: true,
      isThink: true,
    }),
    realWorkflowModel({
      id: 41,
      modelId: 41,
      llmId: 41,
      name: 'Text only model',
      multiMode: false,
      isThink: false,
    }),
  ];
  for (const item of models) {
    assert.equal('capabilities' in item, false);
  }

  const graph = {
    nodes: [
      {
        id: 'node-start::fixture',
        data: {
          outputs: [
            { id: 'query-source', name: 'AGENT_USER_INPUT' },
            { id: 'image-source', name: 'image', fileType: 'image' },
          ],
        },
      },
      {
        id: 'spark-llm::fixture',
        data: {
          nodeParam: {
            modelId: 45,
            llmId: 45,
            modelName: 'Supported media and reasoning',
            multiMode: true,
            isThink: true,
            source: 'openai',
          },
          inputs: [
            {
              id: 'query-input',
              name: 'input',
              schema: {
                type: 'string',
                value: {
                  type: 'ref',
                  content: {
                    nodeId: 'node-start::fixture',
                    id: 'query-source',
                    name: 'AGENT_USER_INPUT',
                  },
                },
              },
            },
            {
              id: 'image-input',
              name: 'SYSTEM_IMAGE',
              fileType: 'image',
              schema: {
                type: 'string',
                value: {
                  type: 'ref',
                  content: {
                    nodeId: 'node-start::fixture',
                    id: 'image-source',
                    name: 'image',
                  },
                },
              },
            },
          ],
          outputs: [
            { id: 'answer-output', name: 'output', schema: { type: 'string' } },
            {
              id: 'reason-output',
              name: 'REASONING_CONTENT',
              schema: { type: 'string' },
            },
          ],
        },
      },
      {
        id: 'node-end::fixture',
        data: {
          inputs: [
            {
              id: 'reasoning-reference',
              name: 'output',
              schema: {
                type: 'string',
                value: {
                  type: 'ref',
                  content: {
                    nodeId: 'spark-llm::fixture',
                    id: 'reason-output',
                    name: 'REASONING_CONTENT',
                  },
                },
              },
            },
          ],
        },
      },
    ],
    edges: [
      {
        id: 'start-llm',
        source: 'node-start::fixture',
        target: 'spark-llm::fixture',
      },
      {
        id: 'llm-end',
        source: 'spark-llm::fixture',
        target: 'node-end::fixture',
      },
    ],
  };

  let saveCount = 0;
  const setNode = (nodeId, updater) => {
    graph.nodes = graph.nodes.map(node =>
      node.id === nodeId ? updater(node) : node
    );
  };
  const currentStore = selector => selector({ setNode });
  const managerStore = {
    currentFlow: { appId: 'fixture' },
    modelCatalog: { appId: 'fixture', status: 'ready' },
    canvasesDisabled: false,
    setModels: () => {},
    autoSaveCurrentFlow: () => {
      saveCount += 1;
    },
    getCurrentStore: () => currentStore,
  };
  function Select(props) {
    return React.createElement('select', props);
  }
  Select.Option = 'option';

  const modelSettings = load('components/workflow/nodes/model-settings.ts', {});
  const Picker = load(
    'components/workflow/nodes/components/model-select/index.tsx',
    {
      ahooks: { useMemoizedFn: fn => fn },
      lodash: { cloneDeep: value => structuredClone(value) },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: { Button: 'button', Tooltip: 'aside' },
      '../../model-ports': ports,
      '../../model-avatar': { workflowModelAvatar: () => '' },
      '@/components/workflow/nodes/model-settings': modelSettings,
      '@ant-design/icons': { SlidersOutlined: () => null },
      '@/store/user-store': selector => selector({ user: { uid: 'fixture' } }),
      '@/components/workflow/store/use-flows-manager': selector =>
        selector(managerStore),
      '@/components/workflow/hooks/use-node-common': {
        useNodeCommon: () => {
          const llmNode = graph.nodes[1];
          return {
            currentNode: llmNode,
            models,
            nodeParam: llmNode.data.nodeParam,
            model: ports.selectedWorkflowModel(
              models,
              llmNode.data.nodeParam.modelId
            ),
            handleChangeNodeParam: () => {},
          };
        },
      },
      '@/components/workflow/ui': { FlowSelect: Select },
    }
  ).default;

  let tree;
  act(() => {
    tree = create(
      React.createElement(Picker, {
        id: 'spark-llm::fixture',
        data: graph.nodes[1].data,
      })
    );
  });

  // Switch from model 45 to model 41 (real /workflow/models shape, no capabilities).
  act(() => {
    tree.root.findByType('select').props.onChange(41);
  });
  assert.equal(saveCount, 1);

  const savedLlm = graph.nodes[1];
  const savedEnd = graph.nodes[2];
  assert.equal(savedLlm.data.nodeParam.modelId, 41);
  assert.equal(savedLlm.data.nodeParam.llmId, 41);
  assert.equal(savedLlm.data.nodeParam.multiMode, false);
  assert.equal(savedLlm.data.nodeParam.isThink, false);
  // SYSTEM_IMAGE and REASONING_CONTENT port IDs and bindings remain intact.
  const imagePort = savedLlm.data.inputs.find(
    input => input.name === 'SYSTEM_IMAGE'
  );
  const reasonPort = savedLlm.data.outputs.find(
    output => output.name === 'REASONING_CONTENT'
  );
  assert.equal(imagePort?.id, 'image-input');
  assert.deepEqual(imagePort?.schema.value.content, {
    nodeId: 'node-start::fixture',
    id: 'image-source',
    name: 'image',
  });
  assert.equal(reasonPort?.id, 'reason-output');
  // Edges and downstream reference remain intact.
  assert.deepEqual(
    graph.edges.map(edge => edge.id),
    ['start-llm', 'llm-end']
  );
  assert.deepEqual(savedEnd.data.inputs[0].schema.value.content, {
    nodeId: 'spark-llm::fixture',
    id: 'reason-output',
    name: 'REASONING_CONTENT',
  });

  // Re-render Picker with updated node data: no status or alert banners.
  act(() => {
    tree.update(
      React.createElement(Picker, {
        id: 'spark-llm::fixture',
        data: savedLlm.data,
      })
    );
  });
  assert.equal(tree.root.findAllByProps({ role: 'status' }).length, 0);
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  act(() => tree.unmount());
});
