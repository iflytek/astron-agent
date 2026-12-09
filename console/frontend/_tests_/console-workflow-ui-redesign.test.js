import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import axios from 'axios';
import React from 'react';
import * as jsx from 'react/jsx-runtime';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

const nodeRequire = createRequire(import.meta.url);

function loadTsModule(relativePath, modules) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, name => {
    if (name in modules) return modules[name];
    throw new Error(`Unmocked import: ${name}`);
  });
  return exports;
}

test('ValidationField shows inline invalid class and tooltip icon only when an error exists', () => {
  const { ValidationField } = loadTsModule(
    '../src/components/workflow/nodes/components/validation-indicator.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      antd: {
        Tooltip: ({ title, children }) =>
          React.createElement('tooltip', { title }, children),
      },
      '@ant-design/icons': {
        ExclamationCircleFilled: () => React.createElement('err-icon'),
      },
    }
  );

  const validTree = create(
    React.createElement(
      ValidationField,
      { error: '' },
      React.createElement('input')
    )
  );
  assert.equal(validTree.root.findAllByType('tooltip').length, 0);
  assert.equal(
    validTree.root
      .findByType('div')
      .props.className.includes('workflow-field-invalid'),
    false
  );

  const invalidTree = create(
    React.createElement(
      ValidationField,
      { error: '值不能为空', hasArrow: true },
      React.createElement('input')
    )
  );
  const wrapperClass = invalidTree.root.findByType('div').props.className;
  assert.ok(wrapperClass.includes('workflow-field-invalid'));
  assert.ok(wrapperClass.includes('workflow-field-has-arrow'));
  assert.equal(
    invalidTree.root.findByType('tooltip').props.title,
    '值不能为空'
  );
});

test('useFlowTypeRender returns image and audio icons even when reference input is unlinked', () => {
  const { useFlowTypeRender } = loadTsModule(
    '../src/components/workflow/hooks/use-flow-type-render.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      '@ant-design/icons': {
        PictureOutlined: () => React.createElement('img-icon'),
        AudioOutlined: () => React.createElement('audio-icon'),
      },
    }
  );

  const unlinkedImage = {
    name: 'SYSTEM_IMAGE',
    fileType: 'image',
    schema: { type: 'string', value: { type: 'ref', content: {} } },
  };
  const unlinkedAudio = {
    name: 'audio',
    customParameterType: 'audio_input',
    schema: { type: 'string', value: { type: 'ref', content: {} } },
  };
  const unlinkedText = {
    name: 'input',
    schema: { type: 'string', value: { type: 'ref', content: {} } },
  };

  assert.equal(
    create(useFlowTypeRender(unlinkedImage)).root.findAllByType('img-icon')
      .length,
    1
  );
  assert.equal(
    create(useFlowTypeRender(unlinkedAudio)).root.findAllByType('audio-icon')
      .length,
    1
  );
  assert.equal(useFlowTypeRender(unlinkedText), null);
});

test('publishing page removes top-right market and app-key jump buttons and fixes workflow link', () => {
  const source = readFileSync(
    new URL('../src/pages/publishing/index.tsx', import.meta.url),
    'utf8'
  );
  assert.equal(source.includes('浏览市场'), false);
  assert.equal(source.includes('应用与密钥'), false);
  assert.equal(source.includes('href="/store/agent"'), false);
  assert.equal(source.includes('href="/management/app"'), false);
  assert.equal(source.includes('href="/space/workflows"'), true);
});

test('workflow generation node uses FLowCollapse and Segmented instead of raw native select', () => {
  const source = readFileSync(
    new URL('../src/components/workflow/nodes/generation.tsx', import.meta.url),
    'utf8'
  );
  assert.equal(source.includes('FLowCollapse'), true);
  assert.equal(source.includes('Segmented'), true);
  assert.equal(source.includes('<select'), false);
});

test('ModelTrial blocks Enter-key submission when model is disabled', () => {
  const source = readFileSync(
    new URL(
      '../src/pages/model-management/model-detail/components/model-trial.tsx',
      import.meta.url
    ),
    'utf8'
  );
  assert.match(source, /!model\.enabled[\s\S]*return;/);
});

test('SkillPage delete preserves unrelated open file selection and warns on dirty deletion', () => {
  const source = readFileSync(
    new URL(
      '../src/pages/resource-management/skill-page/index.tsx',
      import.meta.url
    ),
    'utf8'
  );
  assert.equal(source.includes('const deletesSelected'), true);
  assert.equal(source.includes('if (deletesSelected)'), true);
  assert.equal(
    source.includes('当前打开的文件有未保存修改，删除后也会一并丢失'),
    true
  );
});

test('renderFileUpload keeps FlowUpload mounted via hidden attribute to avoid policy refetch flicker', () => {
  const source = readFileSync(
    new URL(
      '../src/components/workflow/nodes/node-common/index.tsx',
      import.meta.url
    ),
    'utf8'
  );
  assert.equal(source.includes('<div hidden={!showDropzone}>'), true);
});

test('copy helpers include copy-to-clipboard fallback for plain HTTP deployments', () => {
  const publishingSource = readFileSync(
    new URL('../src/pages/publishing/index.tsx', import.meta.url),
    'utf8'
  );
  const modelConfigSource = readFileSync(
    new URL(
      '../src/pages/model-management/model-detail/components/model-config-section.tsx',
      import.meta.url
    ),
    'utf8'
  );
  assert.equal(publishingSource.includes("from 'copy-to-clipboard'"), true);
  assert.equal(modelConfigSource.includes("from 'copy-to-clipboard'"), true);
});

test('ModelTrial omits static capability badges, allows unknown attachments, syncs 400 rejections and preserves state on 502 errors', async () => {
  let postBehavior = async () => ({
    answer: 'ok',
    capabilities: { textOutput: 'supported' },
  });
  let postCalls = [];
  let detailCalls = [];
  let detailResponse = {
    modelId: 42,
    llmSource: 0,
    capabilities: { imageInput: 'unsupported' },
  };
  const synced = [];
  const Input = Object.assign(props => React.createElement('input', props), {
    TextArea: 'textarea',
  });
  const { default: ModelTrial } = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-trial.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      axios: { isCancel: () => false },
      'react-router-dom': { Link: 'a' },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: { Alert: 'aside', Button: 'button', Input },
      '@ant-design/icons': Object.fromEntries(
        [
          'CloseOutlined',
          'DeleteOutlined',
          'ExperimentOutlined',
          'PaperClipOutlined',
          'SendOutlined',
        ].map(name => [name, 'i'])
      ),
      '@/types/model': { LLMSource: { OFFICIAL: 1, CUSTOM: 0 } },
      '@/services/model': {
        getModelDetail: async (...args) => {
          detailCalls.push(args);
          return detailResponse;
        },
      },
      '@/utils/http': {
        __esModule: true,
        default: {
          post: (...args) => {
            postCalls.push(args);
            return postBehavior(...args);
          },
        },
      },
      '@/components/media-generation': { MediaGeneration: 'media-gen' },
      '@/components/agent-media': { mediaAccept: '.jpg,.jpeg,.png,.mp3,.wav' },
      '../../model-workspace.module.scss': {
        __esModule: true,
        default: new Proxy({}, { get: (_, k) => String(k) }),
      },
    }
  );

  let tree;
  await act(async () => {
    tree = create(
      React.createElement(ModelTrial, {
        model: {
          id: 42,
          modelId: 42,
          name: 'Unknown media capability',
          llmSource: 0,
          enabled: true,
          operation: 'chat',
          capabilities: {},
        },
        onModelSync: next => synced.push(next),
      })
    );
  });

  const collectText = node => {
    if (node == null) return '';
    if (typeof node === 'string' || typeof node === 'number')
      return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    return collectText(node.children);
  };
  const textOf = () => collectText(tree.toJSON());
  assert.equal(textOf().includes('待验证'), false);
  assert.equal(textOf().includes('文本输出'), false);
  assert.equal(textOf().includes('深度思考'), false);

  const png = new File(['png'], 'fixture.png', { type: 'image/png' });
  const fileInput = tree.root.findByProps({ type: 'file' });
  await act(async () => {
    fileInput.props.onChange({ target: { files: [png], value: 'x' } });
  });
  await act(async () => {
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'ordinary-error' } });
  });
  // Unknown capability shows no warning and keeps send enabled.
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  const sendBtn = () =>
    tree.root
      .findAllByType('button')
      .find(btn => btn.props.children === 'model.trialSend');
  assert.equal(sendBtn().props.disabled, false);

  // Ordinary 502 error displays real server message, suppresses global toast, and does not mutate capabilities.
  postBehavior = async () => {
    throw {
      code: 502,
      message: '模型试用失败，请检查连接、输入格式和模型可用性',
    };
  };
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(postCalls.at(-1)[2]?.suppressErrorToast, true);
  assert.equal(detailCalls.length, 0);
  assert.equal(
    tree.root.findByType('aside').props.message,
    '模型试用失败，请检查连接、输入格式和模型可用性'
  );
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);

  // Explicit 400 rejection with confirmed unsupported capability surfaces accurate modality Alert, syncs capabilities, and blocks send.
  postBehavior = async () => {
    throw {
      code: 400,
      message: '模型明确拒绝了此输入类型，可移除该附件或更换模型',
    };
  };
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(detailCalls.length, 1);
  assert.equal(detailCalls[0][1]?.suppressErrorToast, true);
  assert.ok(detailCalls[0][1]?.signal instanceof AbortSignal);
  assert.equal(synced.length, 1);
  assert.equal(
    tree.root.findByType('aside').props.message,
    'model.trialUnsupportedImage'
  );
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, true);

  // Removing the unsupported attachment clears the error and re-enables send.
  const removeBtn = tree.root.findByProps({
    className: 'attachmentRemove',
  });
  await act(async () => {
    removeBtn.props.onClick();
  });
  assert.equal(tree.root.findAllByType('aside').length, 0);
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, false);

  // Re-attaching an image after synced unsupported capability immediately surfaces the single unsupported alert.
  await act(async () => {
    fileInput.props.onChange({ target: { files: [png], value: 'x' } });
  });
  assert.equal(
    tree.root.findByProps({ role: 'alert' }).children.join(''),
    'model.trialUnsupportedImage'
  );
  assert.equal(sendBtn().props.disabled, true);

  act(() => tree.unmount());
});

test('ModelInfoDisplay renders updateTime once and omits empty description fallback', () => {
  const { default: ModelInfoDisplay } = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-info-display.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      '@ant-design/icons': { ClockCircleOutlined: 'i' },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      i18next: { t: key => key },
      '@/types/model': {
        LLMSource: { OFFICIAL: 1, CUSTOM: 0 },
        ShelfStatus: { WAIT_OFF_SHELF: 1, OFF_SHELF: 2 },
      },
      '../../model-workspace.module.scss': {
        __esModule: true,
        default: new Proxy({}, { get: (_, k) => String(k) }),
      },
      '../../utils/provider': { getModelProviderLabel: () => 'OpenAI' },
      '../../utils/model-avatar': {
        defaultModelAvatar: 'default.svg',
        getModelAvatar: () => 'avatar.svg',
      },
    }
  );
  const tree = create(
    React.createElement(ModelInfoDisplay, {
      modelDetail: {
        name: 'No desc model',
        llmSource: 0,
        provider: 'openai',
        operation: 'chat',
        enabled: true,
        desc: '',
        updateTime: '2026-12-09 00:00:00',
      },
      modelIcon: null,
      modelCategoryTags: [],
      modelScenarioTags: [],
      bottomTexts: ['OpenAI', '2026-12-09 model.updated'],
      llmSource: '0',
    })
  );
  const rendered = JSON.stringify(tree.toJSON());
  assert.equal(rendered.includes('detailDescription'), false);
  assert.equal(rendered.includes('detailSubMeta'), false);
  assert.equal((rendered.match(/2026-12-09/g) || []).length, 1);
  tree.unmount();
});

test('ModelTrial handles mixed image+audio attachments, unknown 400 fallback, single-modality sync, remove-attachment recovery and retry', async () => {
  let postBehavior = async () => ({
    answer: 'Fixture trial response',
    capabilities: { textOutput: 'supported', imageInput: 'supported' },
  });
  let detailResponse = {
    modelId: 42,
    llmSource: 0,
    capabilities: {},
  };
  const synced = [];
  const Input = Object.assign(props => React.createElement('input', props), {
    TextArea: 'textarea',
  });
  const { default: ModelTrial } = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-trial.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      axios: { isCancel: () => false },
      'react-router-dom': { Link: 'a' },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: { Alert: 'aside', Button: 'button', Input },
      '@ant-design/icons': Object.fromEntries(
        [
          'CloseOutlined',
          'DeleteOutlined',
          'ExperimentOutlined',
          'PaperClipOutlined',
          'SendOutlined',
        ].map(name => [name, 'i'])
      ),
      '@/types/model': { LLMSource: { OFFICIAL: 1, CUSTOM: 0 } },
      '@/services/model': {
        getModelDetail: async () => detailResponse,
      },
      '@/utils/http': {
        __esModule: true,
        default: { post: (...args) => postBehavior(...args) },
      },
      '@/components/media-generation': { MediaGeneration: 'media-gen' },
      '@/components/agent-media': { mediaAccept: '.jpg,.jpeg,.png,.mp3,.wav' },
      '../../model-workspace.module.scss': {
        __esModule: true,
        default: new Proxy({}, { get: (_, k) => String(k) }),
      },
    }
  );

  let tree;
  await act(async () => {
    tree = create(
      React.createElement(ModelTrial, {
        model: {
          id: 42,
          modelId: 42,
          name: 'Unknown media capability',
          llmSource: 0,
          enabled: true,
          operation: 'chat',
          capabilities: {},
        },
        onModelSync: (next, meta) => synced.push({ next, meta }),
      })
    );
  });

  const png = new File(['png'], 'fixture.png', { type: 'image/png' });
  const wav = new File(['wav'], 'fixture.wav', { type: 'audio/wav' });
  const fileInput = tree.root.findByProps({ type: 'file' });
  const sendBtn = () =>
    tree.root
      .findAllByType('button')
      .find(btn => btn.props.children === 'model.trialSend');

  await act(async () => {
    fileInput.props.onChange({ target: { files: [png, wav], value: 'x' } });
  });
  await act(async () => {
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'reject-audio' } });
  });

  // 1. 400 with still-unknown capabilities falls back to the unique raw error and keeps Send enabled.
  postBehavior = async () => {
    throw { code: 400, message: '请求参数异常，请检查后重试' };
  };
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(
    tree.root.findByType('aside').props.message,
    '请求参数异常，请检查后重试'
  );
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, false);

  // 2. 400 confirming audioInput=unsupported shows exact audio-removal Alert while leaving imageInput unknown.
  detailResponse = {
    modelId: 42,
    llmSource: 0,
    capabilities: { audioInput: 'unsupported' },
  };
  postBehavior = async () => {
    throw {
      code: 400,
      message: '模型明确拒绝了此输入类型，可移除该附件或更换模型',
    };
  };
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(
    tree.root.findByType('aside').props.message,
    'model.trialUnsupportedAudio'
  );
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, true);
  assert.equal(tree.root.findByType('textarea').props.value, 'reject-audio');

  // 3. Removing only fixture.wav keeps fixture.png and text, clears Alert, and re-enables Send.
  const removeButtons = tree.root.findAllByProps({
    className: 'attachmentRemove',
  });
  assert.equal(removeButtons.length, 2);
  await act(async () => {
    removeButtons[1].props.onClick();
  });
  assert.equal(tree.root.findAllByType('aside').length, 0);
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, false);
  assert.equal(
    tree.root
      .findAllByProps({ className: 'attachmentName' })
      .map(n => n.children.join(''))
      .join(','),
    'fixture.png'
  );
  assert.equal(tree.root.findByType('textarea').props.value, 'reject-audio');

  // 4. Retrying with remaining image attachment succeeds and syncs updated capabilities.
  postBehavior = async () => ({
    answer: 'Fixture trial response',
    capabilities: {
      audioInput: 'unsupported',
      imageInput: 'supported',
      textOutput: 'supported',
    },
  });
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(tree.root.findAllByType('aside').length, 0);
  assert.equal(tree.root.findByType('textarea').props.value, '');
  assert.equal(synced.at(-1).next.capabilities.imageInput, 'supported');

  act(() => tree.unmount());
});

test('ModelDetail guards against cross-model delayed sync, llmSource switches, out-of-order responses, and unmount/remount races', async () => {
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const RouteContext = React.createContext({ id: '42', llmSource: '0' });
  const detailRequests = [];
  let postBehavior = async () => ({
    answer: 'ok',
    capabilities: { textOutput: 'supported' },
  });
  const capturedTrialProps = [];

  const Input = Object.assign(props => React.createElement('input', props), {
    TextArea: 'textarea',
  });
  const modelTrialModule = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-trial.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      axios: { isCancel: err => Boolean(err?.__canceled) },
      'react-router-dom': { Link: 'a' },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: { Alert: 'aside', Button: 'button', Input },
      '@ant-design/icons': Object.fromEntries(
        [
          'CloseOutlined',
          'DeleteOutlined',
          'ExperimentOutlined',
          'PaperClipOutlined',
          'SendOutlined',
        ].map(name => [name, 'i'])
      ),
      '@/types/model': { LLMSource: { OFFICIAL: 1, CUSTOM: 0 } },
      '@/services/model': {
        getModelDetail: (params, options) => {
          const d = deferred();
          detailRequests.push({ params, options, ...d, origin: 'trial' });
          return d.promise;
        },
      },
      '@/utils/http': {
        __esModule: true,
        default: { post: (...args) => postBehavior(...args) },
      },
      '@/components/media-generation': { MediaGeneration: 'media-gen' },
      '@/components/agent-media': { mediaAccept: '.jpg,.jpeg,.png,.mp3,.wav' },
      '../../model-workspace.module.scss': {
        __esModule: true,
        default: new Proxy({}, { get: (_, k) => String(k) }),
      },
    }
  );

  const WrappedModelTrial = props => {
    capturedTrialProps.push(props);
    return React.createElement(modelTrialModule.default, props);
  };

  const { default: ModelDetail } = loadTsModule(
    '../src/pages/model-management/model-detail/index.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      'react-router-dom': {
        useParams: () => ({ id: React.useContext(RouteContext).id }),
        useSearchParams: () => {
          const { llmSource } = React.useContext(RouteContext);
          return [{ get: key => (key === 'llmSource' ? llmSource : null) }];
        },
        useLocation: () => ({ state: null }),
      },
      axios: { isCancel: err => Boolean(err?.__canceled) },
      antd: { Alert: 'alert-box', Button: 'button', Skeleton: 'skeleton' },
      '../model-workspace.module.scss': {
        __esModule: true,
        default: new Proxy({}, { get: (_, k) => String(k) }),
      },
      '@/services/model': {
        getModelDetail: (params, options) => {
          const d = deferred();
          detailRequests.push({ params, options, ...d, origin: 'detail' });
          return d.promise;
        },
      },
      dayjs: () => ({ format: () => '2026-12-09 00:00:00' }),
      './components/model-detail-header': {
        __esModule: true,
        default: () => null,
      },
      './components/model-info-display': {
        __esModule: true,
        default: ({ modelDetail }) =>
          React.createElement('model-info', {
            modelId: modelDetail?.modelId,
            llmSource: modelDetail?.llmSource,
          }),
      },
      './components/model-trial': {
        ...modelTrialModule,
        __esModule: true,
        default: WrappedModelTrial,
      },
      './components/model-config-section': {
        __esModule: true,
        default: () => null,
      },
      '../context/model-context': {
        useOptionalModelContext: () => undefined,
        matchesModelEnabledIdentity: () => false,
      },
      '@/types/model': { LLMSource: { OFFICIAL: 1, CUSTOM: 0 } },
      uuid: { v4: () => 'uuid-1' },
    }
  );

  const makeModel = (id, overrides = {}) => ({
    id,
    modelId: id,
    name: `Model ${id}`,
    llmSource: 0,
    enabled: true,
    operation: 'chat',
    config: '[]',
    updateTime: '2026-12-09T00:00:00Z',
    capabilities: {},
    ...overrides,
  });

  const renderRoute = (id, llmSource) =>
    React.createElement(
      RouteContext.Provider,
      { value: { id, llmSource } },
      React.createElement(ModelDetail)
    );

  let tree;
  await act(async () => {
    tree = create(renderRoute('42', '0'));
  });

  // Load model 42 initially.
  assert.equal(detailRequests.length, 1);
  assert.equal(detailRequests[0].params.modelId, 42);
  await act(async () => {
    detailRequests[0].resolve(makeModel(42, { capabilities: {} }));
    await detailRequests[0].promise;
  });

  const wav = new File(['wav'], 'fixture.wav', { type: 'audio/wav' });
  const sendBtn = () =>
    tree.root
      .findAllByType('button')
      .find(btn => btn.props.children === 'model.trialSend');

  // Trigger 400 on model 42 with WAV; its detail sync GET remains pending (delayed 5s).
  await act(async () => {
    tree.root
      .findByProps({ type: 'file' })
      .props.onChange({ target: { files: [wav], value: 'x' } });
  });
  await act(async () => {
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'reject-audio' } });
  });
  postBehavior = async () => {
    throw {
      code: 400,
      message: '模型明确拒绝了此输入类型，可移除该附件或更换模型',
    };
  };
  let pendingSend;
  await act(async () => {
    pendingSend = sendBtn().props.onClick();
    await Promise.resolve();
    await Promise.resolve();
  });
  const delayedSync42 = detailRequests.find(
    req => req.origin === 'trial' && req.params.modelId === 42
  );
  assert.ok(delayedSync42);
  const staleOnModelSync42 = capturedTrialProps.at(-1).onModelSync;

  // Switch same React route to model 45 (WAV supported) BEFORE model 42's detail sync resolves.
  await act(async () => {
    tree.update(renderRoute('45', '0'));
  });
  assert.equal(delayedSync42.options.signal.aborted, true);

  const load45 = detailRequests.at(-1);
  assert.equal(load45.origin, 'detail');
  assert.equal(load45.params.modelId, 45);
  await act(async () => {
    load45.resolve(
      makeModel(45, {
        capabilities: { imageInput: 'supported', audioInput: 'supported' },
      })
    );
    await load45.promise;
  });

  // Late response from model 42 resolves AND stale onModelSync callback is invoked directly.
  await act(async () => {
    delayedSync42.resolve(
      makeModel(42, { capabilities: { audioInput: 'unsupported' } })
    );
    await pendingSend;
    staleOnModelSync42(
      makeModel(42, { capabilities: { audioInput: 'unsupported' } })
    );
    staleOnModelSync42(
      makeModel(45, { capabilities: { audioInput: 'unsupported' } })
    );
  });

  // Model 45 MUST remain unpolluted: WAV stays supported and sendable.
  assert.deepEqual(capturedTrialProps.at(-1).model.capabilities, {
    imageInput: 'supported',
    audioInput: 'supported',
  });
  await act(async () => {
    tree.root
      .findByProps({ type: 'file' })
      .props.onChange({ target: { files: [wav], value: 'x' } });
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'hello wav' } });
  });
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, false);

  // Out-of-order concurrent onModelSync on same model 45: seq 2 arrives before seq 1; seq 1 must be discarded.
  const activeSync45 = capturedTrialProps.at(-1).onModelSync;
  await act(async () => {
    activeSync45(
      makeModel(45, {
        capabilities: { imageInput: 'supported', audioInput: 'supported' },
      }),
      { requestSeq: 2 }
    );
    activeSync45(
      makeModel(45, {
        capabilities: { imageInput: 'unsupported', audioInput: 'unsupported' },
      }),
      { requestSeq: 1 }
    );
  });
  assert.deepEqual(capturedTrialProps.at(-1).model.capabilities, {
    imageInput: 'supported',
    audioInput: 'supported',
  });

  // Same modelId with different llmSource (0 -> 1) and out-of-order initial GET responses.
  await act(async () => {
    tree.update(renderRoute('45', '1'));
  });
  const load45Official = detailRequests.at(-1);
  assert.equal(load45Official.params.llmSource, 1);

  await act(async () => {
    tree.update(renderRoute('42', '0'));
  });
  const load42Fresh = detailRequests.at(-1);
  assert.equal(load45Official.options.signal.aborted, true);

  // Resolve newer route (42) first, then older route (45 official) late.
  await act(async () => {
    load42Fresh.resolve(makeModel(42, { capabilities: {} }));
    await load42Fresh.promise;
  });
  await act(async () => {
    load45Official.resolve(
      makeModel(45, {
        llmSource: 1,
        capabilities: { audioInput: 'unsupported' },
      })
    );
    await load45Official.promise;
  });
  assert.equal(tree.root.findByType('model-info').props.modelId, 42);
  assert.equal(tree.root.findByType('model-info').props.llmSource, 0);
  assert.deepEqual(capturedTrialProps.at(-1).model.capabilities, {});

  // Leave page (unmount) while a 400 detail sync is pending, then return (remount) to model 42.
  await act(async () => {
    tree.root
      .findByProps({ type: 'file' })
      .props.onChange({ target: { files: [wav], value: 'x' } });
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'reject-audio' } });
  });
  let unmountSend;
  await act(async () => {
    unmountSend = sendBtn().props.onClick();
    await Promise.resolve();
    await Promise.resolve();
  });
  const preUnmountSync = detailRequests.at(-1);
  assert.equal(preUnmountSync.origin, 'trial');
  const preUnmountSyncCallback = capturedTrialProps.at(-1).onModelSync;

  act(() => tree.unmount());
  assert.equal(preUnmountSync.options.signal.aborted, true);

  let remountedTree;
  await act(async () => {
    remountedTree = create(renderRoute('42', '0'));
  });
  const remountLoad = detailRequests.at(-1);
  await act(async () => {
    remountLoad.resolve(makeModel(42, { capabilities: {} }));
    await remountLoad.promise;
  });

  // Resolve pre-unmount delayed sync AFTER returning to model 42.
  await act(async () => {
    preUnmountSync.resolve(
      makeModel(42, { capabilities: { audioInput: 'unsupported' } })
    );
    await unmountSend;
    preUnmountSyncCallback(
      makeModel(42, { capabilities: { audioInput: 'unsupported' } })
    );
  });
  assert.deepEqual(capturedTrialProps.at(-1).model.capabilities, {});

  act(() => remountedTree.unmount());
});

test('ModelTrial blocks history-only unsupported image/audio, deduplicates clear-history button across zh/en locales, preserves draft text/unrelated files, and recovers without auto-resending', async () => {
  const zhModel = loadTsModule('../src/locales/zh-ZH/model.ts', {}).default;
  const enModel = loadTsModule('../src/locales/en-En/model.ts', {}).default;
  const localeFixtures = [
    { name: 'zh', dict: zhModel },
    { name: 'en', dict: enModel },
  ];

  for (const { name: localeName, dict } of localeFixtures) {
    const translate = key => {
      const shortKey = key.startsWith('model.')
        ? key.slice('model.'.length)
        : key;
      return dict[shortKey] ?? key;
    };
    const clearLabel = dict.trialClearHistory;
    const sendLabel = dict.trialSend;
    const postCalls = [];
    let postBehavior = async () => ({
      answer: 'Turn 1 answer',
      capabilities: { textOutput: 'supported' },
    });
    let detailResponse = {
      modelId: 42,
      llmSource: 0,
      capabilities: { imageInput: 'unsupported' },
    };
    const synced = [];
    const Input = Object.assign(props => React.createElement('input', props), {
      TextArea: 'textarea',
    });
    const Alert = ({ message, action, ...rest }) =>
      React.createElement(
        'aside',
        { ...rest, message, action },
        message,
        action
      );

    const { default: ModelTrial } = loadTsModule(
      '../src/pages/model-management/model-detail/components/model-trial.tsx',
      {
        react: React,
        'react/jsx-runtime': jsx,
        axios: { isCancel: () => false },
        'react-router-dom': { Link: 'a' },
        'react-i18next': { useTranslation: () => ({ t: translate }) },
        antd: { Alert, Button: 'button', Input },
        '@ant-design/icons': Object.fromEntries(
          [
            'CloseOutlined',
            'DeleteOutlined',
            'ExperimentOutlined',
            'PaperClipOutlined',
            'SendOutlined',
          ].map(name => [name, 'i'])
        ),
        '@/types/model': { LLMSource: { OFFICIAL: 1, CUSTOM: 0 } },
        '@/services/model': {
          getModelDetail: async () => detailResponse,
        },
        '@/utils/http': {
          __esModule: true,
          default: {
            post: (...args) => {
              postCalls.push(args);
              return postBehavior(...args);
            },
          },
        },
        '@/components/media-generation': { MediaGeneration: 'media-gen' },
        '@/components/agent-media': {
          mediaAccept: '.jpg,.jpeg,.png,.mp3,.wav',
        },
        '../../model-workspace.module.scss': {
          __esModule: true,
          default: new Proxy({}, { get: (_, k) => String(k) }),
        },
      }
    );

    let tree;
    await act(async () => {
      tree = create(
        React.createElement(ModelTrial, {
          model: {
            id: 42,
            modelId: 42,
            name: 'History rejection model',
            llmSource: 0,
            enabled: true,
            operation: 'chat',
            capabilities: {},
          },
          onModelSync: (next, meta) => synced.push({ next, meta }),
        })
      );
    });

    const png = new File(['png'], 'history.png', { type: 'image/png' });
    const wav = new File(['wav'], 'keep.wav', { type: 'audio/wav' });
    const fileInput = () => tree.root.findByProps({ type: 'file' });
    const textarea = () => tree.root.findByType('textarea');
    const sendBtn = () =>
      tree.root
        .findAllByType('button')
        .find(btn => btn.props.children === sendLabel);
    const alertNode = () => tree.root.findByType('aside');
    const allClearBtns = () =>
      tree.root
        .findAllByType('button')
        .filter(btn => btn.props.children === clearLabel);
    const headerClearBtns = () =>
      tree.root
        .findByProps({ className: 'detailCardHeader' })
        .findAllByType('button')
        .filter(btn => btn.props.children === clearLabel);
    const alertClearBtns = () =>
      tree.root
        .findAllByType('aside')
        .flatMap(aside => aside.findAllByType('button'))
        .filter(btn => btn.props.children === clearLabel);

    // Before any history: 0 clear buttons anywhere.
    assert.equal(
      allClearBtns().length,
      0,
      `${localeName}: initial clear count`
    );

    // Step 1: Send PNG into conversation history successfully.
    await act(async () => {
      fileInput().props.onChange({ target: { files: [png], value: 'x' } });
    });
    await act(async () => {
      textarea().props.onChange({ target: { value: 'describe png' } });
    });
    await act(async () => {
      await sendBtn().props.onClick();
    });
    assert.equal(postCalls.length, 1);
    assert.equal(tree.root.findAllByProps({ className: 'chatTurn' }).length, 1);
    assert.equal(textarea().props.value, '');
    // Normal history (not blocked): strictly 1 clear button in header, 0 in Alert.
    assert.equal(
      allClearBtns().length,
      1,
      `${localeName}: normal history total clear count`
    );
    assert.equal(
      headerClearBtns().length,
      1,
      `${localeName}: normal history header clear count`
    );
    assert.equal(
      alertClearBtns().length,
      0,
      `${localeName}: normal history alert clear count`
    );

    // Step 2: Type plain text with NO draft attachments and send; provider rejects historical PNG (400) and detail confirms imageInput=unsupported.
    postBehavior = async () => {
      throw {
        code: 400,
        message: '模型明确拒绝了此输入类型，可移除该附件或更换模型',
      };
    };
    await act(async () => {
      textarea().props.onChange({ target: { value: 'follow-up plain text' } });
    });
    await act(async () => {
      await sendBtn().props.onClick();
    });

    // Assert single inline Alert accurately blames history, offers the ONLY Clear History button across the entire trial section (hidden in header), and blocks repeat submission.
    assert.equal(postCalls.length, 2);
    assert.equal(postCalls[1][2]?.suppressErrorToast, true);
    assert.equal(tree.root.findAllByType('aside').length, 1);
    assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
    assert.equal(alertNode().props.message, dict.trialUnsupportedHistoryImage);
    assert.equal(
      allClearBtns().length,
      1,
      `${localeName}: blocked history total clear count`
    );
    assert.equal(
      headerClearBtns().length,
      0,
      `${localeName}: blocked history header clear count`
    );
    assert.equal(
      alertClearBtns().length,
      1,
      `${localeName}: blocked history alert clear count`
    );
    assert.equal(sendBtn().props.disabled, true);
    assert.equal(textarea().props.value, 'follow-up plain text');
    assert.equal(synced.at(-1).next.capabilities.imageInput, 'unsupported');

    // Attempting to submit again via Enter or direct handler must be blocked and never resend rejected history.
    await act(async () => {
      textarea().props.onPressEnter({
        shiftKey: false,
        nativeEvent: { isComposing: false },
        preventDefault() {},
      });
    });
    assert.equal(postCalls.length, 2);

    // Attach an unrelated WAV while history is still blocked: stays history-only Alert with strictly 1 clear button (in Alert only) and preserves draft WAV + text.
    await act(async () => {
      fileInput().props.onChange({ target: { files: [wav], value: 'x' } });
    });
    assert.equal(tree.root.findAllByType('aside').length, 1);
    assert.equal(alertNode().props.message, dict.trialUnsupportedHistoryImage);
    assert.equal(
      allClearBtns().length,
      1,
      `${localeName}: blocked+wav total clear count`
    );
    assert.equal(
      headerClearBtns().length,
      0,
      `${localeName}: blocked+wav header clear count`
    );
    assert.equal(
      alertClearBtns().length,
      1,
      `${localeName}: blocked+wav alert clear count`
    );
    assert.equal(sendBtn().props.disabled, true);

    // Step 3: Click the single Clear History button inside the Alert.
    const alertClearBtn = alertClearBtns()[0];
    assert.equal(alertClearBtn.props.children, clearLabel);
    await act(async () => {
      alertClearBtn.props.onClick();
    });

    // History is cleared, clear-history button count drops to 0, draft text and unrelated WAV are preserved, NO auto-resend occurred, Alert is cleared, Send is re-enabled.
    assert.equal(tree.root.findAllByProps({ className: 'chatTurn' }).length, 0);
    assert.equal(tree.root.findAllByType('aside').length, 0);
    assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
    assert.equal(
      allClearBtns().length,
      0,
      `${localeName}: post-clear total clear count`
    );
    assert.equal(textarea().props.value, 'follow-up plain text');
    assert.equal(
      tree.root
        .findAllByProps({ className: 'attachmentName' })
        .map(n => n.children.join(''))
        .join(','),
      'keep.wav'
    );
    assert.equal(postCalls.length, 2);
    assert.equal(sendBtn().props.disabled, false);

    // Step 4: Manual resend now succeeds with the preserved draft text and WAV; normal history restores the single header clear button.
    postBehavior = async () => ({
      answer: 'Recovered answer with audio',
      capabilities: {
        imageInput: 'unsupported',
        audioInput: 'supported',
        textOutput: 'supported',
      },
    });
    await act(async () => {
      await sendBtn().props.onClick();
    });
    assert.equal(postCalls.length, 3);
    assert.equal(tree.root.findAllByType('aside').length, 0);
    assert.equal(tree.root.findAllByProps({ className: 'chatTurn' }).length, 1);
    assert.equal(textarea().props.value, '');
    assert.equal(
      allClearBtns().length,
      1,
      `${localeName}: recovered normal history total clear count`
    );
    assert.equal(
      headerClearBtns().length,
      1,
      `${localeName}: recovered normal history header clear count`
    );
    assert.equal(
      alertClearBtns().length,
      0,
      `${localeName}: recovered normal history alert clear count`
    );

    // Step 5: Audio history rejection follows the exact same deduplication and recovery path.
    detailResponse = {
      modelId: 42,
      llmSource: 0,
      capabilities: { imageInput: 'unsupported', audioInput: 'unsupported' },
    };
    postBehavior = async () => {
      throw { code: 400, message: '音频不被支持' };
    };
    await act(async () => {
      textarea().props.onChange({ target: { value: 'follow-up after audio' } });
    });
    await act(async () => {
      await sendBtn().props.onClick();
    });
    assert.equal(alertNode().props.message, dict.trialUnsupportedHistoryAudio);
    assert.equal(
      allClearBtns().length,
      1,
      `${localeName}: audio blocked total clear count`
    );
    assert.equal(
      headerClearBtns().length,
      0,
      `${localeName}: audio blocked header clear count`
    );
    assert.equal(
      alertClearBtns().length,
      1,
      `${localeName}: audio blocked alert clear count`
    );
    assert.equal(sendBtn().props.disabled, true);
    await act(async () => {
      alertClearBtns()[0].props.onClick();
    });
    assert.equal(tree.root.findAllByType('aside').length, 0);
    assert.equal(
      allClearBtns().length,
      0,
      `${localeName}: post-audio-clear total clear count`
    );
    assert.equal(textarea().props.value, 'follow-up after audio');
    assert.equal(sendBtn().props.disabled, false);

    act(() => tree.unmount());
  }
});

test('ModelTrial handles draft+history mixed unsupported attachments with smooth state transitions in both cleanup orders', async () => {
  let postBehavior = async () => ({
    answer: 'Initial turn answer',
    capabilities: { textOutput: 'supported' },
  });
  let detailResponse = {
    modelId: 43,
    llmSource: 0,
    capabilities: { imageInput: 'unsupported' },
  };
  const Input = Object.assign(props => React.createElement('input', props), {
    TextArea: 'textarea',
  });
  const Alert = ({ message, action, ...rest }) =>
    React.createElement('aside', { ...rest, message, action }, message, action);

  const { default: ModelTrial } = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-trial.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      axios: { isCancel: () => false },
      'react-router-dom': { Link: 'a' },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: { Alert, Button: 'button', Input },
      '@ant-design/icons': Object.fromEntries(
        [
          'CloseOutlined',
          'DeleteOutlined',
          'ExperimentOutlined',
          'PaperClipOutlined',
          'SendOutlined',
        ].map(name => [name, 'i'])
      ),
      '@/types/model': { LLMSource: { OFFICIAL: 1, CUSTOM: 0 } },
      '@/services/model': {
        getModelDetail: async () => detailResponse,
      },
      '@/utils/http': {
        __esModule: true,
        default: { post: (...args) => postBehavior(...args) },
      },
      '@/components/media-generation': { MediaGeneration: 'media-gen' },
      '@/components/agent-media': { mediaAccept: '.jpg,.jpeg,.png,.mp3,.wav' },
      '../../model-workspace.module.scss': {
        __esModule: true,
        default: new Proxy({}, { get: (_, k) => String(k) }),
      },
    }
  );

  const mountTrial = async () => {
    let tree;
    await act(async () => {
      tree = create(
        React.createElement(ModelTrial, {
          model: {
            id: 43,
            modelId: 43,
            name: 'Mixed draft+history model',
            llmSource: 0,
            enabled: true,
            operation: 'chat',
            capabilities: {},
          },
        })
      );
    });
    return tree;
  };

  const pngHistory = new File(['png1'], 'old.png', { type: 'image/png' });
  const pngDraft = new File(['png2'], 'new.png', { type: 'image/png' });
  const wavDraft = new File(['wav1'], 'voice.wav', { type: 'audio/wav' });

  const setupBothAffected = async (tree, draftFiles, caps) => {
    const fileInput = () => tree.root.findByProps({ type: 'file' });
    const textarea = () => tree.root.findByType('textarea');
    const sendBtn = () =>
      tree.root
        .findAllByType('button')
        .find(btn => btn.props.children === 'model.trialSend');

    postBehavior = async () => ({
      answer: 'Initial turn answer',
      capabilities: { textOutput: 'supported' },
    });
    await act(async () => {
      fileInput().props.onChange({
        target: { files: [pngHistory], value: 'x' },
      });
    });
    await act(async () => {
      textarea().props.onChange({ target: { value: 'turn 1' } });
    });
    await act(async () => {
      await sendBtn().props.onClick();
    });

    detailResponse = { modelId: 43, llmSource: 0, capabilities: caps };
    postBehavior = async () => {
      throw { code: 400, message: '不支持该输入类型' };
    };
    await act(async () => {
      fileInput().props.onChange({
        target: { files: draftFiles, value: 'x' },
      });
    });
    await act(async () => {
      textarea().props.onChange({ target: { value: 'draft text kept' } });
    });
    await act(async () => {
      await sendBtn().props.onClick();
    });
  };

  // Path A: Both draft & history have unsupported PNG (+ unrelated WAV in draft). Remove draft PNG first -> switches to history-only -> clear history -> recovers.
  const countClearBtns = root =>
    root
      .findAllByType('button')
      .filter(btn => btn.props.children === 'model.trialClearHistory').length;
  const countHeaderClearBtns = root =>
    root
      .findByProps({ className: 'detailCardHeader' })
      .findAllByType('button')
      .filter(btn => btn.props.children === 'model.trialClearHistory').length;

  const treeA = await mountTrial();
  await setupBothAffected(treeA, [pngDraft, wavDraft], {
    imageInput: 'unsupported',
  });
  const sendBtnA = () =>
    treeA.root
      .findAllByType('button')
      .find(btn => btn.props.children === 'model.trialSend');
  assert.equal(
    treeA.root.findByType('aside').props.message,
    'model.trialUnsupportedDraftAndHistoryImage'
  );
  assert.equal(countClearBtns(treeA.root), 1);
  assert.equal(countHeaderClearBtns(treeA.root), 0);
  assert.equal(
    treeA.root.findByType('aside').findAllByType('button').length,
    1
  );
  assert.equal(sendBtnA().props.disabled, true);

  // Remove draft PNG; unrelated WAV and text stay, Alert smoothly switches to history-only with Clear History button.
  await act(async () => {
    treeA.root
      .findAllByProps({ className: 'attachmentRemove' })[0]
      .props.onClick();
  });
  assert.equal(
    treeA.root.findByType('aside').props.message,
    'model.trialUnsupportedHistoryImage'
  );
  assert.equal(countClearBtns(treeA.root), 1);
  assert.equal(countHeaderClearBtns(treeA.root), 0);
  assert.equal(
    treeA.root.findByType('aside').findAllByType('button').length,
    1
  );
  assert.equal(sendBtnA().props.disabled, true);
  assert.equal(
    treeA.root
      .findAllByProps({ className: 'attachmentName' })
      .map(n => n.children.join(''))
      .join(','),
    'voice.wav'
  );

  // Click Clear History -> Alert clears, clear count drops to 0, draft text and voice.wav remain, Send enabled.
  await act(async () => {
    treeA.root.findByType('aside').findByType('button').props.onClick();
  });
  assert.equal(treeA.root.findAllByType('aside').length, 0);
  assert.equal(countClearBtns(treeA.root), 0);
  assert.equal(
    treeA.root.findByType('textarea').props.value,
    'draft text kept'
  );
  assert.equal(
    treeA.root
      .findAllByProps({ className: 'attachmentName' })
      .map(n => n.children.join(''))
      .join(','),
    'voice.wav'
  );
  assert.equal(sendBtnA().props.disabled, false);
  act(() => treeA.unmount());

  // Path B: Both draft & history have unsupported PNG (+ unrelated WAV in draft). Clear history first -> switches to draft-only -> remove draft PNG -> recovers.
  const treeB = await mountTrial();
  await setupBothAffected(treeB, [pngDraft, wavDraft], {
    imageInput: 'unsupported',
  });
  const sendBtnB = () =>
    treeB.root
      .findAllByType('button')
      .find(btn => btn.props.children === 'model.trialSend');
  assert.equal(
    treeB.root.findByType('aside').props.message,
    'model.trialUnsupportedDraftAndHistoryImage'
  );
  assert.equal(countClearBtns(treeB.root), 1);
  assert.equal(countHeaderClearBtns(treeB.root), 0);

  // Click Clear History first -> switches smoothly to draft-only Alert with NO clear-history action, preserving draft text + both draft files.
  await act(async () => {
    treeB.root.findByType('aside').findByType('button').props.onClick();
  });
  assert.equal(treeB.root.findAllByProps({ className: 'chatTurn' }).length, 0);
  assert.equal(
    treeB.root.findByType('aside').props.message,
    'model.trialUnsupportedImage'
  );
  assert.equal(countClearBtns(treeB.root), 0);
  assert.equal(
    treeB.root.findByType('aside').findAllByType('button').length,
    0
  );
  assert.equal(sendBtnB().props.disabled, true);
  assert.equal(
    treeB.root.findByType('textarea').props.value,
    'draft text kept'
  );
  assert.equal(
    treeB.root
      .findAllByProps({ className: 'attachmentName' })
      .map(n => n.children.join(''))
      .join(','),
    'new.png,voice.wav'
  );

  // Remove draft PNG -> voice.wav and text remain, Alert clears, Send enabled.
  await act(async () => {
    treeB.root
      .findAllByProps({ className: 'attachmentRemove' })[0]
      .props.onClick();
  });
  assert.equal(treeB.root.findAllByType('aside').length, 0);
  assert.equal(
    treeB.root.findByType('textarea').props.value,
    'draft text kept'
  );
  assert.equal(
    treeB.root
      .findAllByProps({ className: 'attachmentName' })
      .map(n => n.children.join(''))
      .join(','),
    'voice.wav'
  );
  assert.equal(sendBtnB().props.disabled, false);
  act(() => treeB.unmount());

  // Path C: Cross-modality mixed (history PNG + draft WAV, both unsupported) -> both-media message -> clearing history switches to draft-audio-only.
  const treeC = await mountTrial();
  await setupBothAffected(treeC, [wavDraft], {
    imageInput: 'unsupported',
    audioInput: 'unsupported',
  });
  assert.equal(
    treeC.root.findByType('aside').props.message,
    'model.trialUnsupportedDraftAndHistoryMedia'
  );
  await act(async () => {
    treeC.root.findByType('aside').findByType('button').props.onClick();
  });
  assert.equal(
    treeC.root.findByType('aside').props.message,
    'model.trialUnsupportedAudio'
  );
  assert.equal(
    treeC.root.findByType('aside').findAllByType('button').length,
    0
  );
  act(() => treeC.unmount());

  // Verify zh and en locales both define all history/mixed unsupported keys cleanly.
  const zhModel = loadTsModule('../src/locales/zh-ZH/model.ts', {}).default;
  const enModel = loadTsModule('../src/locales/en-En/model.ts', {}).default;
  for (const key of [
    'trialUnsupportedImage',
    'trialUnsupportedAudio',
    'trialUnsupportedMedia',
    'trialUnsupportedHistoryImage',
    'trialUnsupportedHistoryAudio',
    'trialUnsupportedHistoryMedia',
    'trialUnsupportedDraftAndHistoryImage',
    'trialUnsupportedDraftAndHistoryAudio',
    'trialUnsupportedDraftAndHistoryMedia',
  ]) {
    assert.ok(
      typeof zhModel[key] === 'string' && zhModel[key].trim().length > 0,
      `zh missing ${key}`
    );
    assert.ok(
      typeof enModel[key] === 'string' && enModel[key].trim().length > 0,
      `en missing ${key}`
    );
  }
});

function createPersonalModelToggleFixture(
  initialSpace = { spaceId: 'space-a', enterpriseId: '' },
  options = {}
) {
  class MockCanceledError extends Error {
    constructor(message = 'canceled') {
      super(message);
      this.name = 'CanceledError';
    }
  }

  const listRequests = [];
  const detailRequests = [];
  const trialRequests = [];
  const putRequests = [];
  const successToasts = [];
  const errorToasts = [];
  const redirects = [];

  let spaceState = {
    spaceId: initialSpace.spaceId ?? '',
    enterpriseId: initialSpace.enterpriseId ?? '',
    spaceType: initialSpace.spaceType ?? 'personal',
  };
  const spaceListeners = new Set();
  const useSpaceStore = selector => {
    const snapshot = React.useSyncExternalStore(
      listener => {
        spaceListeners.add(listener);
        return () => spaceListeners.delete(listener);
      },
      () => spaceState,
      () => spaceState
    );
    return selector ? selector(snapshot) : snapshot;
  };
  useSpaceStore.getState = () => spaceState;
  useSpaceStore.setState = update => {
    spaceState = { ...spaceState, ...update };
    spaceListeners.forEach(listener => listener());
  };
  const setSpace = next => {
    useSpaceStore.setState(next);
  };

  let routeState = {
    pathname: '/management/model/personalModel',
    search: '',
    state: null,
  };
  const routeListeners = new Set();
  const navigate = (to, navOptions = {}) => {
    const parsed = new URL(to, 'http://localhost');
    routeState = {
      pathname: parsed.pathname,
      search: parsed.search,
      state: navOptions.state ?? null,
    };
    routeListeners.forEach(listener => listener());
  };

  const httpSpy = {
    get: (url, config = {}) => {
      if (url === '/api/model/category-tree') {
        return Promise.resolve([]);
      }
      if (url === '/api/model/detail') {
        return new Promise((resolve, reject) => {
          detailRequests.push({
            url,
            params: config?.params,
            signal: config?.signal,
            resolve,
            reject,
          });
        });
      }
      return Promise.reject(new Error(`Unexpected GET ${url}`));
    },
    post: (url, params, config = {}) => {
      if (url === '/model/chat-trial') {
        trialRequests.push({ url, data: params, config });
        return Promise.resolve({
          answer: 'trial-ok',
          capabilities: { textOutput: 'supported' },
        });
      }
      if (url !== '/api/model/list') {
        throw new Error(`Unexpected POST ${url}`);
      }
      return new Promise((resolve, reject) => {
        listRequests.push({
          url,
          params,
          signal: config.signal,
          resolve: records =>
            resolve({
              records,
              total: records.length,
              size: params.pageSize,
              current: params.page,
              pages: 1,
            }),
          reject,
          rejectBusinessError: error => {
            if (!config?.suppressErrorToast && error?.message) {
              errorToasts.push(error.message);
            }
            reject(error);
          },
        });
      });
    },
    put: (url, data, config = {}) =>
      new Promise((resolve, reject) => {
        putRequests.push({
          method: 'PUT',
          url,
          data,
          config,
          resolve,
          reject,
          rejectBusinessError: error => {
            // Mirrors shared http.ts response interceptor: suppress global toast when suppressErrorToast is true.
            if (!config?.suppressErrorToast && error?.message) {
              errorToasts.push(error.message);
            }
            reject(error);
          },
        });
      }),
  };

  const styleProxy = {
    __esModule: true,
    default: new Proxy({}, { get: (_, k) => String(k) }),
  };
  const antdMock = {
    Alert: ({ type, message: msg, description, action }) =>
      React.createElement(
        'aside',
        { 'data-alert-type': type },
        msg,
        description,
        action
      ),
    Button: ({ children, onClick, disabled, type: btnType, ...rest }) =>
      React.createElement(
        'button',
        {
          type: 'button',
          'data-btn-type': btnType,
          disabled,
          onClick,
          ...rest,
        },
        children
      ),
    Empty: ({ description, children }) =>
      React.createElement(
        'div',
        { 'data-empty': 'true' },
        description,
        children
      ),
    Input: Object.assign(props => React.createElement('input', props), {
      TextArea: props => React.createElement('textarea', props),
    }),
    Skeleton: () => React.createElement('div', { 'data-skeleton': 'true' }),
    Switch: ({ checked, loading, onChange, 'aria-label': ariaLabel }) =>
      React.createElement('button', {
        type: 'button',
        role: 'switch',
        'aria-label': ariaLabel,
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(loading),
        onClick: event => {
          if (loading) return;
          onChange?.(!checked, event);
        },
      }),
    message: {
      success: text => successToasts.push(text),
      error: text => errorToasts.push(text),
    },
  };

  let activeHttpClient = httpSpy;
  let activeAxios = {
    CanceledError: MockCanceledError,
    isCancel: error => error instanceof MockCanceledError,
  };
  if (options.realHttpBaseUrl) {
    const client = axios.create({ adapter: 'http', proxy: false });
    client.CancelToken = axios.CancelToken;
    client.isCancel = axios.isCancel;
    const filename = new URL('../src/utils/http.ts', import.meta.url).pathname;
    const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
      fileName: filename,
    });
    const httpDeps = {
      axios: client,
      './session': { ensureCsrfToken: async () => 'csrf-token' },
      antd: antdMock,
      '../../package.json': { version: 'test' },
      '@/locales/zh': { zh: {} },
      '@/locales/en': { en: {} },
      '@/locales/i18n': { language: 'zh', on() {} },
      '@/utils/event-bus': { emit() {} },
      '@/store/space-store': useSpaceStore,
      './auth': { handleLoginRedirect: () => redirects.push('login') },
    };
    const httpExports = {};
    runInNewContext(
      outputText,
      {
        exports: httpExports,
        require: name =>
          Object.hasOwn(httpDeps, name) ? httpDeps[name] : nodeRequire(name),
        document: { cookie: '' },
        window: { location: { pathname: '/management/model/personalModel' } },
        console,
      },
      { filename }
    );
    httpExports.default.defaults.baseURL = options.realHttpBaseUrl;
    activeHttpClient = httpExports.default;
    activeAxios = axios;
  }

  const modelTypes = loadTsModule('../src/types/model.ts', {});
  const httpError = loadTsModule('../src/utils/http-error.ts', {
    axios: activeAxios,
  });
  const modelService = loadTsModule('../src/services/model.ts', {
    '@/utils/http': { __esModule: true, default: activeHttpClient },
    axios: activeAxios,
  });
  let PersonalModelRef = null;
  let ModelDetailRef = null;
  let latestModelContext = null;
  const useRouteSnapshot = () =>
    React.useSyncExternalStore(
      listener => {
        routeListeners.add(listener);
        return () => routeListeners.delete(listener);
      },
      () => routeState,
      () => routeState
    );
  const ModelDetailStub = () =>
    React.createElement(
      'section',
      { 'data-route': 'model-detail' },
      React.createElement(modelDetailHeaderModule.default, {
        modelDetail: routeState.state?.model ?? null,
        closed: false,
        setClosed: () => {},
        formatDate: () => '2026-12-10',
      })
    );
  const MockOutlet = () => {
    const currentRoute = useRouteSnapshot();
    latestModelContext = modelContext.useOptionalModelContext();
    if (currentRoute.pathname.startsWith('/management/model/detail/')) {
      return ModelDetailRef
        ? React.createElement(ModelDetailRef)
        : React.createElement(ModelDetailStub);
    }
    return PersonalModelRef ? React.createElement(PersonalModelRef) : null;
  };
  const modelContext = loadTsModule(
    '../src/pages/model-management/context/model-context.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      'react-router-dom': { Outlet: MockOutlet },
      axios: activeAxios,
      antd: antdMock,
      '@/services/model': modelService,
      '@/store/space-store': { __esModule: true, default: useSpaceStore },
      '@/types/model': modelTypes,
    }
  );
  const modelInitializer = loadTsModule(
    '../src/pages/model-management/hooks/use-model-initializer.ts',
    {
      react: React,
      '../context/model-context': modelContext,
      '@/services/model': modelService,
      antd: antdMock,
      '@/utils/http-error': httpError,
      '@/types/model': modelTypes,
    }
  );
  const modelOperations = loadTsModule(
    '../src/pages/model-management/hooks/use-model-operations.ts',
    {
      react: React,
      antd: antdMock,
      '../context/model-context': modelContext,
      '@/services/model': modelService,
      '@/utils/http-error': httpError,
      '@/types/model': modelTypes,
    }
  );
  const modelFilters = loadTsModule(
    '../src/pages/model-management/hooks/use-model-filters.ts',
    {
      react: React,
      '../context/model-context': modelContext,
      '@/types/model': modelTypes,
      '../utils/provider': {
        getModelProviderFromInfo: model => model.provider || 'openai',
        getModelVendorIdentifier: model => model.provider || 'openai',
      },
    }
  );
  const modelCardModule = loadTsModule(
    '../src/pages/model-management/components/model-card.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      'react-router-dom': { useNavigate: () => navigate },
      antd: antdMock,
      './modal-component': {
        DeleteModal: 'delete-modal',
        CreateModal: 'create-modal',
      },
      './status-tag': { __esModule: true, default: 'status-tag' },
      '@/types/model': modelTypes,
      './model-card.module.scss': styleProxy,
      classnames: {
        __esModule: true,
        default: (...parts) => parts.filter(Boolean).join(' '),
      },
      '../utils/provider': {
        getModelProviderLabel: provider => provider || 'OpenAI',
      },
      '../utils/model-avatar': {
        defaultModelAvatar: '/default.png',
        getModelAvatar: () => '/avatar.png',
      },
    }
  );
  const modelCardListModule = loadTsModule(
    '../src/pages/model-management/components/model-card-list.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: antdMock,
      './model-card': modelCardModule,
      '../model-workspace.module.scss': styleProxy,
      './modal-component': { CreateModal: 'create-modal' },
      '@/services/model': modelService,
      '@/types/model': modelTypes,
      '@/utils/http-error': httpError,
      '../context/model-context': modelContext,
    }
  );
  const modelHeaderModule = loadTsModule(
    '../src/pages/model-management/components/model-management-header.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      'react-router-dom': {
        NavLink: ({ children, to }) =>
          React.createElement('a', { href: to }, children),
      },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      '@ant-design/icons': {
        PlusOutlined: 'i',
        ReloadOutlined: 'i',
        SearchOutlined: 'i',
      },
      antd: antdMock,
      '@/types/model': modelTypes,
      '../context/model-context': modelContext,
      '../model-workspace.module.scss': styleProxy,
    }
  );
  const modelModalsModule = loadTsModule(
    '../src/pages/model-management/components/model-modal-components.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      '../context/model-context': modelContext,
      '../hooks/use-model-operations': modelOperations,
      './modal-component': {
        CreateModal: 'create-modal',
        DeleteModal: 'delete-modal',
      },
      '@/types/model': modelTypes,
    }
  );
  const modelDetailHeaderModule = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-detail-header.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      '@ant-design/icons': { ArrowLeftOutlined: 'i' },
      antd: antdMock,
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      'react-router-dom': { useNavigate: () => navigate },
      '@/types/model': modelTypes,
      '../../model-workspace.module.scss': styleProxy,
    }
  );
  if (options.realDetail) {
    const modelInfoDisplayModule = loadTsModule(
      '../src/pages/model-management/model-detail/components/model-info-display.tsx',
      {
        react: React,
        'react/jsx-runtime': jsx,
        'react-i18next': { useTranslation: () => ({ t: key => key }) },
        i18next: { __esModule: true, default: { t: key => key } },
        '@ant-design/icons': { ClockCircleOutlined: 'i' },
        '@/types/model': modelTypes,
        '../../model-workspace.module.scss': styleProxy,
        '../../utils/provider': { getModelProviderLabel: () => 'OpenAI' },
        '../../utils/model-avatar': {
          defaultModelAvatar: '/default.png',
          getModelAvatar: () => '/avatar.png',
        },
      }
    );
    const modelTrialModule = loadTsModule(
      '../src/pages/model-management/model-detail/components/model-trial.tsx',
      {
        react: React,
        'react/jsx-runtime': jsx,
        axios: activeAxios,
        'react-router-dom': { Link: 'a' },
        'react-i18next': { useTranslation: () => ({ t: key => key }) },
        antd: antdMock,
        '@ant-design/icons': Object.fromEntries(
          [
            'CloseOutlined',
            'DeleteOutlined',
            'ExperimentOutlined',
            'PaperClipOutlined',
            'SendOutlined',
          ].map(name => [name, 'i'])
        ),
        '@/types/model': modelTypes,
        '@/services/model': modelService,
        '@/utils/http': { __esModule: true, default: activeHttpClient },
        '@/components/media-generation': { MediaGeneration: 'media-gen' },
        '@/components/agent-media': {
          mediaAccept: '.jpg,.jpeg,.png,.mp3,.wav',
        },
        '../../model-workspace.module.scss': styleProxy,
      }
    );
    const modelDetailModule = loadTsModule(
      '../src/pages/model-management/model-detail/index.tsx',
      {
        react: React,
        'react/jsx-runtime': jsx,
        'react-router-dom': {
          useParams: () => {
            const current = useRouteSnapshot();
            const match = current.pathname.match(
              /^\/management\/model\/detail\/([^/]+)/
            );
            return { id: match ? match[1] : undefined };
          },
          useSearchParams: () => {
            const current = useRouteSnapshot();
            return [new URLSearchParams(current.search)];
          },
          useLocation: () => useRouteSnapshot(),
        },
        axios: activeAxios,
        antd: antdMock,
        '../model-workspace.module.scss': styleProxy,
        '@/services/model': modelService,
        dayjs: () => ({ format: () => '2026-12-10 00:00:00' }),
        './components/model-detail-header': modelDetailHeaderModule,
        './components/model-info-display': modelInfoDisplayModule,
        './components/model-trial': modelTrialModule,
        './components/model-config-section': {
          __esModule: true,
          default: () => null,
        },
        '../context/model-context': modelContext,
        '@/types/model': modelTypes,
        uuid: { v4: () => 'uuid-1' },
      }
    );
    ModelDetailRef = modelDetailModule.default;
  }
  const { default: PersonalModel } = loadTsModule(
    '../src/pages/model-management/personal-model/personal-model-home.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      antd: antdMock,
      '../components/model-management-header': modelHeaderModule,
      '../components/model-card-list': modelCardListModule,
      '../components/model-modal-components': modelModalsModule,
      '../context/model-context': modelContext,
      '../hooks/use-model-initializer': modelInitializer,
      '../hooks/use-model-operations': modelOperations,
      '../hooks/use-model-filters': modelFilters,
      '@/store/space-store': { __esModule: true, default: useSpaceStore },
      '../model-workspace.module.scss': styleProxy,
    }
  );
  PersonalModelRef = PersonalModel;
  const { ModelManagementLayout } = modelContext;

  const makeModel = (overrides = {}) => ({
    id: 42,
    modelId: 42,
    name: 'Local NoAuth Model',
    llmSource: modelTypes.LLMSource.CUSTOM,
    enabled: true,
    operation: 'chat',
    provider: 'openai',
    shelfStatus: modelTypes.ShelfStatus.ON_SHELF,
    categoryTree: [],
    ...overrides,
  });

  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const createPageHelpers = tree => {
    const findSwitches = () => tree.root.findAllByProps({ role: 'switch' });
    const findSwitch = (name = 'Local NoAuth Model') =>
      tree.root.findByProps({
        role: 'switch',
        'aria-label': `启用模型 ${name}`,
      });
    const clickSwitch = async (name = 'Local NoAuth Model', event) => {
      await act(async () => {
        findSwitch(name).props.onClick(event || { stopPropagation: () => {} });
        await flush();
      });
    };
    const setSearch = async value => {
      await act(async () => {
        tree.root
          .findByProps({ 'aria-label': '搜索模型' })
          .props.onChange({ target: { value } });
        await flush();
      });
    };
    const clickReload = async () => {
      const reloadBtn = tree.root
        .findAllByType('button')
        .find(btn => btn.props.children === '刷新');
      assert.ok(reloadBtn, 'reload button should exist');
      await act(async () => {
        reloadBtn.props.onClick();
        await flush();
      });
    };
    const clickDetail = async name => {
      let detailBtn;
      if (name) {
        const card = tree.root
          .findAllByType('article')
          .find(article =>
            article
              .findAllByProps({ role: 'switch' })
              .some(sw => sw.props['aria-label'] === `启用模型 ${name}`)
          );
        assert.ok(card, `card for ${name} should exist`);
        detailBtn = card
          .findAllByType('button')
          .find(btn => btn.props.children === '查看详情');
      } else {
        detailBtn = tree.root
          .findAllByType('button')
          .find(btn => btn.props.children === '查看详情');
      }
      assert.ok(detailBtn, 'detail button should exist');
      await act(async () => {
        detailBtn.props.onClick();
        await flush();
      });
    };
    const clickBack = async () => {
      const backBtn = tree.root
        .findAllByType('button')
        .find(btn => btn.props.children === 'model.back');
      assert.ok(backBtn, 'back button should exist');
      await act(async () => {
        backBtn.props.onClick();
        await flush();
      });
    };
    return {
      tree,
      findSwitch,
      findSwitches,
      clickSwitch,
      setSearch,
      clickReload,
      clickDetail,
      clickBack,
      getPathname: () => routeState.pathname,
      unmount: () => act(() => tree.unmount()),
    };
  };

  const mountPersonalModel = async () => {
    let tree;
    await act(async () => {
      tree = create(React.createElement(PersonalModel));
      await flush();
    });
    return createPageHelpers(tree);
  };

  const mountModelManagement = async () => {
    let tree;
    await act(async () => {
      tree = create(React.createElement(ModelManagementLayout));
      await flush();
    });
    return createPageHelpers(tree);
  };

  return {
    PersonalModel,
    ModelManagementLayout,
    httpClient: activeHttpClient,
    modelTypes,
    listRequests,
    detailRequests,
    trialRequests,
    putRequests,
    successToasts,
    errorToasts,
    redirects,
    getContext: () => latestModelContext,
    makeModel,
    setSpace,
    flush,
    mountPersonalModel,
    mountModelManagement,
  };
}

test('PersonalModel + ModelCard toggles custom model via PUT /api/model/disable and /api/model/enable with HTTP contract and ordinary error handling', async () => {
  const f = createPersonalModelToggleFixture();
  const baseModel = f.makeModel();
  const page = await f.mountPersonalModel();

  assert.equal(f.listRequests.length, 1);
  await act(async () => {
    f.listRequests[0].resolve([baseModel]);
    await f.flush();
  });

  assert.equal(page.findSwitch().props['aria-checked'], 'true');
  assert.equal(page.findSwitch().props.disabled, false);

  // Direction 1: disable sends PUT /api/model/disable?modelId=42&llmSource=0 and blocks concurrent clicks.
  let stopped = 0;
  await page.clickSwitch(baseModel.name, {
    stopPropagation: () => {
      stopped += 1;
    },
  });
  assert.equal(stopped, 1);
  assert.equal(page.findSwitch().props['aria-checked'], 'false');
  assert.equal(page.findSwitch().props.disabled, true);
  await page.clickSwitch(baseModel.name);
  assert.equal(f.putRequests.length, 1);
  const disableUrl = new URL(f.putRequests[0].url, 'http://localhost');
  assert.equal(f.putRequests[0].method, 'PUT');
  assert.equal(disableUrl.pathname, '/api/model/disable');
  assert.equal(disableUrl.searchParams.get('modelId'), '42');
  assert.equal(disableUrl.searchParams.get('llmSource'), '0');

  await act(async () => {
    f.putRequests[0].resolve();
    await f.flush();
  });
  assert.equal(page.findSwitch().props.disabled, false);
  assert.equal(page.findSwitch().props['aria-checked'], 'false');
  assert.deepEqual(f.successToasts, ['model.modelDisableSuccess']);
  assert.equal(f.listRequests.length, 2);
  await act(async () => {
    f.listRequests[1].resolve([{ ...baseModel, enabled: false }]);
    await f.flush();
  });

  // Direction 2: enable sends PUT /api/model/enable?modelId=42&llmSource=0.
  await page.clickSwitch(baseModel.name);
  assert.equal(page.findSwitch().props['aria-checked'], 'true');
  assert.equal(page.findSwitch().props.disabled, true);
  assert.equal(f.putRequests.length, 2);
  const enableUrl = new URL(f.putRequests[1].url, 'http://localhost');
  assert.equal(f.putRequests[1].method, 'PUT');
  assert.equal(enableUrl.pathname, '/api/model/enable');
  assert.equal(enableUrl.searchParams.get('modelId'), '42');
  assert.equal(enableUrl.searchParams.get('llmSource'), '0');

  await act(async () => {
    f.putRequests[1].resolve();
    await f.flush();
  });
  await act(async () => {
    f.listRequests[2].resolve([{ ...baseModel, enabled: true }]);
    await f.flush();
  });
  assert.equal(page.findSwitch().props.disabled, false);
  assert.equal(page.findSwitch().props['aria-checked'], 'true');
  assert.deepEqual(f.successToasts, [
    'model.modelDisableSuccess',
    'model.modelEnableSuccess',
  ]);

  // Business/HTTP 403 error displays interceptor toast once without duplication and reverts to shared list state.
  await page.clickSwitch(baseModel.name);
  assert.equal(page.findSwitch().props['aria-checked'], 'false');
  await act(async () => {
    f.putRequests[2].rejectBusinessError({
      code: 403,
      message: '无权限操作该模型',
    });
    await f.flush();
  });
  assert.equal(page.findSwitch().props.disabled, false);
  assert.equal(page.findSwitch().props['aria-checked'], 'true');
  assert.deepEqual(f.errorToasts, ['无权限操作该模型']);

  // Network/local error (code === 100) surfaces message.error and reverts to shared list state.
  await page.clickSwitch(baseModel.name);
  await act(async () => {
    f.putRequests[3].reject({ code: 100, message: '网络异常，请稍后重试' });
    await f.flush();
  });
  assert.equal(page.findSwitch().props.disabled, false);
  assert.equal(page.findSwitch().props['aria-checked'], 'true');
  assert.deepEqual(f.errorToasts, ['无权限操作该模型', '网络异常，请稍后重试']);

  // Verify type contract in types/model.ts narrows ModelToggleOption strictly to 'enable' | 'disable'.
  const typesSource = readFileSync(
    new URL('../src/types/model.ts', import.meta.url),
    'utf8'
  );
  const toggleTypeMatch = typesSource.match(
    /export type ModelToggleOption\s*=([\s\S]*?);/
  );
  assert.ok(toggleTypeMatch, 'ModelToggleOption definition should exist');
  assert.equal(toggleTypeMatch[1].includes("'enable'"), true);
  assert.equal(toggleTypeMatch[1].includes("'disable'"), true);
  assert.equal(toggleTypeMatch[1].includes("'on'"), false);
  assert.equal(toggleTypeMatch[1].includes("'off'"), false);
  assert.equal(toggleTypeMatch[1].includes('string'), false);

  page.unmount();
});

test('PersonalModel single-source list state survives stale refresh, search hide/remount, follow-up 403, and syncs authoritative fresh list updates', async () => {
  const f = createPersonalModelToggleFixture();
  const baseModel = f.makeModel();
  const page = await f.mountPersonalModel();

  await act(async () => {
    f.listRequests[0].resolve([baseModel]);
    await f.flush();
  });
  assert.equal(page.findSwitch().props['aria-checked'], 'true');

  // Start an older list refresh BEFORE the PUT disable is confirmed.
  await page.clickReload();
  assert.equal(f.listRequests.length, 2);
  const olderListReq = f.listRequests[1];

  // Scenario (1): disable succeeds -> shared list immediately commits false, invalidates older refresh, and triggers a new refresh.
  await page.clickSwitch(baseModel.name);
  await act(async () => {
    f.putRequests[0].resolve();
    await f.flush();
  });
  assert.equal(page.findSwitch().props['aria-checked'], 'false');
  assert.equal(page.findSwitch().props.disabled, false);
  assert.equal(olderListReq.signal.aborted, true);
  assert.equal(f.listRequests.length, 3);
  const postDisableRefresh = f.listRequests[2];

  // Late response from the older list request (started before PUT) with old enabled=true MUST NOT overwrite confirmed false.
  await act(async () => {
    olderListReq.resolve([{ ...baseModel, enabled: true }]);
    await f.flush();
  });
  assert.equal(page.findSwitch().props['aria-checked'], 'false');

  // While post-disable refresh is still pending: hide card via search and clear search to remount -> still 'false'.
  await page.setSearch('unmatched-query');
  assert.equal(page.findSwitches().length, 0);
  await page.setSearch('');
  assert.equal(page.findSwitch().props['aria-checked'], 'false');

  // Post-disable refresh fails -> shared list keeps confirmed false across another search hide/remount cycle.
  await act(async () => {
    postDisableRefresh.rejectBusinessError({
      code: 500,
      message: '刷新列表失败',
    });
    await f.flush();
  });
  await page.setSearch('unmatched-query');
  assert.equal(page.findSwitches().length, 0);
  await page.setSearch('');
  assert.equal(page.findSwitch().props['aria-checked'], 'false');

  // Follow-up enable encounters 403 -> business error toast fires and switch stays 'false' (shared list truth).
  await page.clickSwitch(baseModel.name);
  assert.equal(
    new URL(f.putRequests[1].url, 'http://localhost').pathname,
    '/api/model/enable'
  );
  await act(async () => {
    f.putRequests[1].rejectBusinessError({
      code: 403,
      message: '无权限操作该模型',
    });
    await f.flush();
  });
  assert.equal(page.findSwitch().props.disabled, false);
  assert.equal(page.findSwitch().props['aria-checked'], 'false');
  assert.deepEqual(f.errorToasts, ['刷新列表失败', '无权限操作该模型']);

  // Scenario (2): another tab re-enables the model; a subsequent fresh list fetch returns enabled=true and syncs authoritatively.
  await page.clickReload();
  assert.equal(f.listRequests.length, 4);
  await act(async () => {
    f.listRequests[3].resolve([{ ...baseModel, enabled: true }]);
    await f.flush();
  });
  assert.equal(page.findSwitch().props['aria-checked'], 'true');

  page.unmount();
});

test('PersonalModel + ModelCard shows updated parent list state (not stale pre-click value) when an in-flight PUT fails with 403', async () => {
  const f = createPersonalModelToggleFixture();
  const baseModel = f.makeModel({ enabled: true });
  const page = await f.mountPersonalModel();

  await act(async () => {
    f.listRequests[0].resolve([baseModel]);
    await f.flush();
  });
  assert.equal(page.findSwitch().props['aria-checked'], 'true');

  // Scenario (3): PUT disable is in-flight (will return 403).
  await page.clickSwitch(baseModel.name);
  assert.equal(page.findSwitch().props['aria-checked'], 'false');
  assert.equal(page.findSwitch().props.disabled, true);

  // While the 403 PUT is in-flight, parent list receives updated enabled=false (e.g. disabled from another tab).
  await page.clickReload();
  assert.equal(f.listRequests.length, 2);
  await act(async () => {
    f.listRequests[1].resolve([{ ...baseModel, enabled: false }]);
    await f.flush();
  });

  // In-flight PUT now fails with 403 -> business toast fires and card displays current list state 'false' (NOT old 'true').
  await act(async () => {
    f.putRequests[0].rejectBusinessError({
      code: 403,
      message: '无权限操作该模型',
    });
    await f.flush();
  });
  assert.equal(page.findSwitch().props.disabled, false);
  assert.deepEqual(f.errorToasts, ['无权限操作该模型']);
  assert.equal(page.findSwitch().props['aria-checked'], 'false');

  // Hide and remount via search confirms list state remains 'false'.
  await page.setSearch('hide-card');
  assert.equal(page.findSwitches().length, 0);
  await page.setSearch('');
  assert.equal(page.findSwitch().props['aria-checked'], 'false');

  page.unmount();
});

test('PersonalModel isolates async toggle settlement across space switches and allows independent concurrent toggles by model identity', async () => {
  const f = createPersonalModelToggleFixture({
    spaceId: 'space-a',
    enterpriseId: '',
  });
  const spaceAModel = f.makeModel({ id: 42, modelId: 42, enabled: true });
  const spaceAExtra = f.makeModel({
    id: 43,
    modelId: 43,
    name: 'Space A Extra',
    enabled: true,
  });
  const spaceBModel = f.makeModel({ id: 42, modelId: 42, enabled: true });
  const modelB = f.makeModel({
    id: 99,
    modelId: 99,
    name: 'Model B',
    enabled: true,
  });
  const modelBVariant = f.makeModel({
    id: 99,
    modelId: 100,
    name: 'Model B Variant',
    enabled: true,
  });
  const page = await f.mountPersonalModel();

  // Load Space A and start concurrent in-flight PUT disables for two models.
  await act(async () => {
    f.listRequests[0].resolve([spaceAModel, spaceAExtra]);
    await f.flush();
  });
  await page.clickSwitch(spaceAModel.name);
  await page.clickSwitch(spaceAExtra.name);
  assert.equal(f.putRequests.length, 2);

  // Switch to Space B (which also has id=42, enabled=true) BEFORE Space A's PUTs settle.
  await act(async () => {
    f.setSpace({ spaceId: 'space-b', enterpriseId: '' });
    await f.flush();
  });
  assert.equal(f.listRequests.length, 2);
  await act(async () => {
    f.listRequests[1].resolve([spaceBModel, modelB, modelBVariant]);
    await f.flush();
  });
  assert.equal(page.findSwitch(spaceBModel.name).props['aria-checked'], 'true');
  assert.equal(page.findSwitch(spaceBModel.name).props.disabled, false);

  // Space A's late success and late code=100 failure must NOT mutate Space B, trigger refresh, or emit stale toasts.
  await act(async () => {
    f.putRequests[0].resolve();
    f.putRequests[1].reject({ code: 100, message: '旧空间网络异常' });
    await f.flush();
  });
  assert.equal(page.findSwitch(spaceBModel.name).props['aria-checked'], 'true');
  assert.equal(f.listRequests.length, 2);
  assert.deepEqual(f.successToasts, []);
  assert.deepEqual(f.errorToasts, []);

  // Different models (including same id with different modelId) toggle concurrently without blocking each other.
  await page.clickSwitch(modelB.name);
  assert.equal(page.findSwitch(modelB.name).props.disabled, true);
  assert.equal(page.findSwitch(modelB.name).props['aria-checked'], 'false');
  assert.equal(page.findSwitch(modelBVariant.name).props.disabled, false);
  assert.equal(
    page.findSwitch(modelBVariant.name).props['aria-checked'],
    'true'
  );

  await page.clickSwitch(modelBVariant.name);
  assert.equal(f.putRequests.length, 4);
  assert.equal(page.findSwitch(modelBVariant.name).props.disabled, true);
  assert.equal(
    page.findSwitch(modelBVariant.name).props['aria-checked'],
    'false'
  );

  // Settle Model B Variant first; Model B stays locked until its own PUT settles.
  await act(async () => {
    f.putRequests[3].resolve();
    await f.flush();
  });
  assert.equal(page.findSwitch(modelBVariant.name).props.disabled, false);
  assert.equal(
    page.findSwitch(modelBVariant.name).props['aria-checked'],
    'false'
  );
  assert.equal(page.findSwitch(modelB.name).props.disabled, true);
  assert.equal(page.findSwitch(modelB.name).props['aria-checked'], 'false');

  await act(async () => {
    f.putRequests[2].resolve();
    await f.flush();
  });
  assert.equal(page.findSwitch(modelB.name).props.disabled, false);
  assert.equal(page.findSwitch(modelB.name).props['aria-checked'], 'false');
  assert.deepEqual(f.successToasts, [
    'model.modelDisableSuccess',
    'model.modelDisableSuccess',
  ]);

  page.unmount();
});

test('PersonalModel preserves in-flight toggle lock across search hide/remount and surfaces code 100 errors while card is hidden', async () => {
  // Regression 1: in-flight disable PUT -> search hides card -> clear search remounts card -> still locked, no 2nd PUT -> settles cleanly.
  const f1 = createPersonalModelToggleFixture({
    spaceId: 'space-a',
    enterpriseId: '',
  });
  const model42 = f1.makeModel({ id: 42, modelId: 42, enabled: true });
  const page1 = await f1.mountPersonalModel();

  await act(async () => {
    f1.listRequests[0].resolve([model42]);
    await f1.flush();
  });

  // Synchronous double-click before re-render is also blocked by Provider ref lock.
  await act(async () => {
    const sw = page1.findSwitch(model42.name);
    sw.props.onClick({ stopPropagation: () => {} });
    sw.props.onClick({ stopPropagation: () => {} });
    await f1.flush();
  });
  assert.equal(f1.putRequests.length, 1);
  assert.equal(
    new URL(f1.putRequests[0].url, 'http://localhost').pathname,
    '/api/model/disable'
  );

  // Search hides the card while PUT is still in-flight, then clear search remounts it.
  await page1.setSearch('hide-while-inflight');
  assert.equal(page1.findSwitches().length, 0);
  await page1.setSearch('');

  // Remounted card preserves in-flight locked/loading state and blocks a 2nd PUT.
  assert.equal(page1.findSwitch(model42.name).props.disabled, true);
  assert.equal(page1.findSwitch(model42.name).props['aria-checked'], 'false');
  await page1.clickSwitch(model42.name);
  assert.equal(f1.putRequests.length, 1);

  // Once the 1st PUT settles, state converges cleanly.
  await act(async () => {
    f1.putRequests[0].resolve();
    await f1.flush();
  });
  assert.equal(page1.findSwitch(model42.name).props.disabled, false);
  assert.equal(page1.findSwitch(model42.name).props['aria-checked'], 'false');
  assert.deepEqual(f1.successToasts, ['model.modelDisableSuccess']);
  assert.equal(f1.listRequests.length, 2);

  page1.unmount();

  // Regression 2: same-space in-flight disable PUT -> search hides card -> code 100 network error -> single toast, lock released, remount operable.
  const f2 = createPersonalModelToggleFixture({
    spaceId: 'space-a',
    enterpriseId: '',
  });
  const model42Retry = f2.makeModel({ id: 42, modelId: 42, enabled: true });
  const page2 = await f2.mountPersonalModel();

  await act(async () => {
    f2.listRequests[0].resolve([model42Retry]);
    await f2.flush();
  });
  await page2.clickSwitch(model42Retry.name);
  assert.equal(f2.putRequests.length, 1);

  await page2.setSearch('hide-during-network-error');
  assert.equal(page2.findSwitches().length, 0);

  await act(async () => {
    f2.putRequests[0].reject({ code: 100, message: '网络异常，请稍后重试' });
    await f2.flush();
  });
  assert.deepEqual(f2.errorToasts, ['网络异常，请稍后重试']);

  // Clear search: card shows latest shared list state ('true'), lock is released, and subsequent toggle works normally.
  await page2.setSearch('');
  assert.equal(page2.findSwitch(model42Retry.name).props.disabled, false);
  assert.equal(
    page2.findSwitch(model42Retry.name).props['aria-checked'],
    'true'
  );

  await page2.clickSwitch(model42Retry.name);
  assert.equal(f2.putRequests.length, 2);
  assert.equal(page2.findSwitch(model42Retry.name).props.disabled, true);
  assert.equal(
    page2.findSwitch(model42Retry.name).props['aria-checked'],
    'false'
  );
  await act(async () => {
    f2.putRequests[1].resolve();
    await f2.flush();
  });
  assert.equal(page2.findSwitch(model42Retry.name).props.disabled, false);
  assert.equal(
    page2.findSwitch(model42Retry.name).props['aria-checked'],
    'false'
  );
  assert.deepEqual(f2.errorToasts, ['网络异常，请稍后重试']);
  assert.deepEqual(f2.successToasts, ['model.modelDisableSuccess']);

  page2.unmount();
});

test('ModelInfoDisplay and ModelTrial show disabled status/notice and block chat and media trials when model is disabled', async () => {
  const postCalls = [];
  const Input = Object.assign(props => React.createElement('input', props), {
    TextArea: 'textarea',
  });
  const modelTypes = loadTsModule('../src/types/model.ts', {});
  const { default: ModelInfoDisplay } = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-info-display.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      i18next: { __esModule: true, default: { t: key => key } },
      '@ant-design/icons': { ClockCircleOutlined: 'i' },
      '@/types/model': modelTypes,
      '../../model-workspace.module.scss': {
        __esModule: true,
        default: new Proxy({}, { get: (_, k) => String(k) }),
      },
      '../../utils/provider': { getModelProviderLabel: () => 'OpenAI' },
      '../../utils/model-avatar': {
        defaultModelAvatar: '/default.png',
        getModelAvatar: () => '/avatar.png',
      },
    }
  );
  const { default: ModelTrial } = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-trial.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      axios: { isCancel: () => false },
      'react-router-dom': { Link: 'a' },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      antd: { Alert: 'aside', Button: 'button', Input },
      '@ant-design/icons': Object.fromEntries(
        [
          'CloseOutlined',
          'DeleteOutlined',
          'ExperimentOutlined',
          'PaperClipOutlined',
          'SendOutlined',
        ].map(name => [name, 'i'])
      ),
      '@/types/model': modelTypes,
      '@/services/model': { getModelDetail: async () => null },
      '@/utils/http': {
        __esModule: true,
        default: {
          post: async (...args) => {
            postCalls.push(args);
            return { answer: 'ok', capabilities: { textOutput: 'supported' } };
          },
        },
      },
      '@/components/media-generation': { MediaGeneration: 'media-gen' },
      '@/components/agent-media': { mediaAccept: '.jpg,.jpeg,.png,.mp3,.wav' },
      '../../model-workspace.module.scss': {
        __esModule: true,
        default: new Proxy({}, { get: (_, k) => String(k) }),
      },
    }
  );

  const disabledChatModel = {
    id: 42,
    modelId: 42,
    name: 'Disabled Chat Model',
    llmSource: modelTypes.LLMSource.CUSTOM,
    enabled: false,
    operation: 'chat',
    provider: 'openai',
    capabilities: {},
  };

  // 1. ModelInfoDisplay reflects disabled status pill.
  const infoTree = create(
    React.createElement(ModelInfoDisplay, {
      modelDetail: disabledChatModel,
      modelIcon: null,
      modelCategoryTags: [],
      modelScenarioTags: [],
      bottomTexts: [],
      llmSource: '0',
    })
  );
  const collectText = node => {
    if (node == null) return '';
    if (typeof node === 'string' || typeof node === 'number')
      return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    return collectText(node.children);
  };
  const infoText = collectText(infoTree.toJSON());
  assert.equal(infoText.includes('model.statusDisabled'), true);
  assert.equal(infoText.includes('model.statusEnabled'), false);
  act(() => infoTree.unmount());

  // 2. ModelTrial for disabled chat model shows warning notice and blocks click + Enter submission.
  let chatTree;
  await act(async () => {
    chatTree = create(
      React.createElement(ModelTrial, { model: disabledChatModel })
    );
  });
  const warningAlert = chatTree.root.findByType('aside');
  assert.equal(warningAlert.props.type, 'warning');
  assert.equal(warningAlert.props.message, 'model.trialModelDisabled');

  await act(async () => {
    chatTree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'hello disabled model' } });
  });
  const sendBtn = () =>
    chatTree.root
      .findAllByType('button')
      .find(btn => collectText(btn).includes('model.trialSend'));
  assert.equal(sendBtn().props.disabled, true);

  let enterPrevented = false;
  await act(async () => {
    chatTree.root.findByType('textarea').props.onPressEnter({
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => {
        enterPrevented = true;
      },
    });
    await sendBtn().props.onClick();
  });
  assert.equal(enterPrevented, false);
  assert.equal(postCalls.length, 0);

  // Re-enabling removes the warning notice and allows chat trial submission.
  await act(async () => {
    chatTree.update(
      React.createElement(ModelTrial, {
        model: { ...disabledChatModel, enabled: true },
      })
    );
  });
  assert.equal(chatTree.root.findAllByType('aside').length, 0);
  assert.equal(sendBtn().props.disabled, false);
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0][0], '/model/chat-trial');
  act(() => chatTree.unmount());

  // 3. ModelTrial for disabled media generation model shows warning notice and disables MediaGeneration.
  let mediaTree;
  await act(async () => {
    mediaTree = create(
      React.createElement(ModelTrial, {
        model: { ...disabledChatModel, operation: 'image' },
      })
    );
  });
  assert.equal(
    mediaTree.root.findByType('aside').props.message,
    'model.trialModelDisabled'
  );
  assert.equal(mediaTree.root.findByType('media-gen').props.disabled, true);
  act(() => mediaTree.unmount());

  // 4. Verify zh and en locales define non-empty toggle and disabled trial copy.
  const zhModel = loadTsModule('../src/locales/zh-ZH/model.ts', {}).default;
  const enModel = loadTsModule('../src/locales/en-En/model.ts', {}).default;
  for (const key of [
    'modelEnableSuccess',
    'modelDisableSuccess',
    'statusEnabled',
    'statusDisabled',
    'trialModelDisabled',
  ]) {
    assert.ok(
      typeof zhModel[key] === 'string' && zhModel[key].trim().length > 0,
      `zh missing ${key}`
    );
    assert.ok(
      typeof enModel[key] === 'string' && enModel[key].trim().length > 0,
      `en missing ${key}`
    );
  }
});

test('ModelManagementLayout preserves toggle lock, settlement refresh, and confirmed state across PersonalModel -> ModelDetail -> PersonalModel in both timings', async () => {
  // Verify router/index.tsx nests OfficialModel, PersonalModel, and ModelDetail under shared ModelManagementLayout.
  const routerSource = readFileSync(
    new URL('../src/router/index.tsx', import.meta.url),
    'utf8'
  );
  const modelRouteBlock = routerSource.slice(
    routerSource.indexOf("path: '/management/model'"),
    routerSource.indexOf("path: '/resource/*'")
  );
  assert.match(modelRouteBlock, /<ModelManagementLayout\s*\/>/);
  assert.match(modelRouteBlock, /path:\s*'personalModel'/);
  assert.match(modelRouteBlock, /path:\s*'detail\/:id'/);

  // Timing A (settles AFTER returning to list):
  // PersonalModel -> disable PUT in-flight -> click 查看详情 -> click 返回 -> still locked, 2nd click sends no 2nd PUT -> 1st PUT settles -> converges to false & refreshes.
  const fA = createPersonalModelToggleFixture({
    spaceId: 'space-a',
    enterpriseId: '',
  });
  const modelA = fA.makeModel({ id: 42, modelId: 42, enabled: true });
  const appA = await fA.mountModelManagement();

  assert.equal(fA.listRequests.length, 1);
  await act(async () => {
    fA.listRequests[0].resolve([modelA]);
    await fA.flush();
  });

  await appA.clickSwitch(modelA.name);
  assert.equal(fA.putRequests.length, 1);
  assert.equal(fA.putRequests[0].config?.suppressErrorToast, true);
  assert.equal(appA.findSwitch(modelA.name).props.disabled, true);
  assert.equal(appA.findSwitch(modelA.name).props['aria-checked'], 'false');

  // Navigate to real ModelDetail route via ModelCard's "查看详情" button, then return via ModelDetailHeader's back button.
  await appA.clickDetail();
  assert.equal(appA.getPathname(), '/management/model/detail/42');
  assert.equal(appA.findSwitches().length, 0);

  await appA.clickBack();
  assert.equal(appA.getPathname(), '/management/model/personalModel');
  assert.equal(fA.listRequests.length, 2);

  // Even if the remounted list request returns stale enabled=true while PUT is still in-flight, switch stays locked and shows pending false.
  await act(async () => {
    fA.listRequests[1].resolve([{ ...modelA, enabled: true }]);
    await fA.flush();
  });
  assert.equal(appA.findSwitch(modelA.name).props.disabled, true);
  assert.equal(appA.findSwitch(modelA.name).props['aria-checked'], 'false');

  // Clicking again while in-flight MUST NOT send a 2nd PUT (total PUT remains 1, no Axios cancel).
  await appA.clickSwitch(modelA.name);
  assert.equal(fA.putRequests.length, 1);

  // Resolve the 1st PUT -> currently displayed remounted list immediately converges to false, unlocks, toasts once, and triggers a fresh refresh.
  await act(async () => {
    fA.putRequests[0].resolve();
    await fA.flush();
  });
  assert.equal(appA.findSwitch(modelA.name).props.disabled, false);
  assert.equal(appA.findSwitch(modelA.name).props['aria-checked'], 'false');
  assert.deepEqual(fA.successToasts, ['model.modelDisableSuccess']);
  assert.equal(fA.listRequests.length, 3);
  await act(async () => {
    fA.listRequests[2].resolve([{ ...modelA, enabled: false }]);
    await fA.flush();
  });
  assert.equal(appA.findSwitch(modelA.name).props['aria-checked'], 'false');
  appA.unmount();

  // Timing B (settles BEFORE returning to list, while on ModelDetail):
  // PersonalModel -> disable PUT in-flight -> click 查看详情 -> PUT succeeds on detail -> click 返回 -> immediately reflects false even while remount list lags or fails, and old pre-PUT list cannot overwrite.
  const fB = createPersonalModelToggleFixture({
    spaceId: 'space-a',
    enterpriseId: '',
  });
  const modelB = fB.makeModel({ id: 42, modelId: 42, enabled: true });
  const appB = await fB.mountModelManagement();

  await act(async () => {
    fB.listRequests[0].resolve([modelB]);
    await fB.flush();
  });

  // Start an older reload before PUT disable to verify late pre-PUT list responses cannot overwrite confirmed false.
  await appB.clickReload();
  assert.equal(fB.listRequests.length, 2);
  const olderPrePutList = fB.listRequests[1];

  await appB.clickSwitch(modelB.name);
  assert.equal(fB.putRequests.length, 1);

  await appB.clickDetail();
  assert.equal(appB.getPathname(), '/management/model/detail/42');
  assert.equal(olderPrePutList.signal.aborted, true);

  // PUT succeeds while user is on ModelDetail.
  await act(async () => {
    fB.putRequests[0].resolve();
    await fB.flush();
  });
  assert.deepEqual(fB.successToasts, ['model.modelDisableSuccess']);

  // Return to PersonalModel while remount initial list request is still lagging (unresolved).
  await appB.clickBack();
  assert.equal(appB.getPathname(), '/management/model/personalModel');
  assert.equal(fB.listRequests.length, 3);
  assert.equal(appB.findSwitch(modelB.name).props.disabled, false);
  assert.equal(appB.findSwitch(modelB.name).props['aria-checked'], 'false');

  // Late response from pre-PUT list request with old enabled=true MUST NOT overwrite confirmed false.
  await act(async () => {
    olderPrePutList.resolve([{ ...modelB, enabled: true }]);
    await fB.flush();
  });
  assert.equal(appB.findSwitch(modelB.name).props['aria-checked'], 'false');

  // Even if the remount initial list request fails (not updated), confirmed false persists.
  await act(async () => {
    fB.listRequests[2].rejectBusinessError({
      code: 500,
      message: '刷新列表失败',
    });
    await fB.flush();
  });
  assert.equal(appB.findSwitch(modelB.name).props['aria-checked'], 'false');

  // Subsequent fresh reload returning enabled=false keeps confirmed false.
  await appB.clickReload();
  assert.equal(fB.listRequests.length, 4);
  await act(async () => {
    fB.listRequests[3].resolve([{ ...modelB, enabled: false }]);
    await fB.flush();
  });
  assert.equal(appB.findSwitch(modelB.name).props['aria-checked'], 'false');
  appB.unmount();
});

test('ModelManagementLayout + real http.ts handles same-space HTTP 403/500/business errors once, blocks cross-space late HTTP 403 toast, and preserves 401 redirect and normal HTTP 403 toast', async t => {
  const heldPuts = [];
  let nextPutMode = '403';
  const putReceived = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const reqSpaceId = req.headers['space-id'] || '';
    if (req.method === 'GET' && url.pathname === '/api/model/category-tree') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: [] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/model/list') {
      const record = {
        id: 42,
        modelId: 42,
        name: 'Local NoAuth Model',
        llmSource: 0,
        enabled: true,
        operation: 'chat',
        provider: 'openai',
        shelfStatus: 0,
        categoryTree: [],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            records: [record],
            total: 1,
            size: 100,
            current: 1,
            pages: 1,
          },
        })
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/normal-403') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 403, message: '普通接口无权限' }));
      return;
    }
    if (req.method === 'PUT' && url.pathname.startsWith('/api/model/')) {
      putReceived.push({ url: req.url, spaceId: reqSpaceId });
      if (nextPutMode === 'hold-403') {
        heldPuts.push(() => {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 403, message: '旧空间无权限' }));
        });
        return;
      }
      if (nextPutMode === '403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 403, message: '无权限操作该模型' }));
        return;
      }
      if (nextPutMode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 500, message: '模型服务异常' }));
        return;
      }
      if (nextPutMode === 'biz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 8125, message: '业务校验失败' }));
        return;
      }
      if (nextPutMode === '401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 401, message: '请先登录' }));
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 404, message: 'Not Found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const f = createPersonalModelToggleFixture(
    { spaceId: 'space-a', enterpriseId: '' },
    { realHttpBaseUrl: baseUrl }
  );
  const waitUntil = async (predicate, label) => {
    for (let i = 0; i < 60; i++) {
      if (predicate()) return;
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
      });
    }
    assert.fail(`Timed out waiting for: ${label}`);
  };

  const app = await f.mountModelManagement();
  await waitUntil(() => app.findSwitches().length === 1, 'initial list load');
  assert.equal(app.findSwitch().props['aria-checked'], 'true');

  // 1. Same-space real HTTP 403 -> exactly 1 error toast, switch shows latest list state ('true').
  nextPutMode = '403';
  await app.clickSwitch();
  await waitUntil(
    () => app.findSwitch().props.disabled === false,
    'HTTP 403 toggle settlement'
  );
  assert.equal(app.findSwitch().props['aria-checked'], 'true');
  assert.deepEqual(f.errorToasts, ['无权限操作该模型']);

  // 2. Same-space real HTTP 500 -> exactly 1 error toast.
  nextPutMode = '500';
  await app.clickSwitch();
  await waitUntil(
    () => app.findSwitch().props.disabled === false,
    'HTTP 500 toggle settlement'
  );
  assert.deepEqual(f.errorToasts, ['无权限操作该模型', '模型服务异常']);

  // 3. Same-space real HTTP 200 business error -> exactly 1 error toast.
  nextPutMode = 'biz';
  await app.clickSwitch();
  await waitUntil(
    () => app.findSwitch().props.disabled === false,
    'business error toggle settlement'
  );
  assert.deepEqual(f.errorToasts, [
    '无权限操作该模型',
    '模型服务异常',
    '业务校验失败',
  ]);

  // 4. Cross-space late real HTTP 403: Space A starts PUT -> switch to Space B -> server returns 403 -> Space B gets 0 toasts & untouched state.
  f.errorToasts.length = 0;
  nextPutMode = 'hold-403';
  await app.clickSwitch();
  await waitUntil(() => heldPuts.length === 1, 'Space A held PUT arrival');
  assert.equal(putReceived.at(-1).spaceId, 'space-a');

  await act(async () => {
    f.setSpace({ spaceId: 'space-b', enterpriseId: '' });
    await f.flush();
  });
  await waitUntil(
    () => app.findSwitches().length === 1 && !app.findSwitch().props.disabled,
    'Space B list load'
  );

  // Release Space A's late HTTP 403 response after switching to Space B.
  heldPuts[0]();
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 40));
  });
  assert.deepEqual(f.errorToasts, []);
  assert.equal(app.findSwitch().props['aria-checked'], 'true');
  assert.equal(app.findSwitch().props.disabled, false);

  // 5. Real HTTP 401 on toggle -> redirects to login with 0 error toasts.
  nextPutMode = '401';
  await app.clickSwitch();
  await waitUntil(
    () => app.findSwitch().props.disabled === false,
    'HTTP 401 toggle settlement'
  );
  assert.deepEqual(f.redirects, ['login']);
  assert.deepEqual(f.errorToasts, []);

  // 6. Normal non-suppressed HTTP 403 request still uses global http.ts interceptor toast once.
  await assert.rejects(
    f.httpClient.get('/api/normal-403'),
    error => error.code === 403 && error.message === '普通接口无权限'
  );
  assert.deepEqual(f.errorToasts, ['普通接口无权限']);

  app.unmount();
});

test('ModelDetail consumes shared ModelProvider toggle confirmation across GET-first, late-GET, and identity/space isolation timings', async () => {
  const collectText = node => {
    if (node == null) return '';
    if (typeof node === 'string' || typeof node === 'number')
      return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    return collectText(node.children);
  };
  const findSendButton = app =>
    app.tree.root
      .findAllByType('button')
      .find(btn => collectText(btn).includes('model.trialSend'));
  const findWarningAlerts = app =>
    app.tree.root
      .findAllByType('aside')
      .filter(el => el.props['data-alert-type'] === 'warning');
  const setTrialInput = async (app, f, value) => {
    await act(async () => {
      app.tree.root
        .findByType('textarea')
        .props.onChange({ target: { value } });
      await f.flush();
    });
  };
  const triggerTrialSendAndEnter = async (app, f) => {
    let enterPrevented = false;
    await act(async () => {
      app.tree.root.findByType('textarea').props.onPressEnter({
        shiftKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => {
          enterPrevented = true;
        },
      });
      await findSendButton(app).props.onClick();
      await f.flush();
    });
    return enterPrevented;
  };

  // Case 1: GET arrives first (enabled=true), disable PUT succeeds while staying on ModelDetail -> immediately disabled & 0 chat-trial POSTs; enable PUT restores trial.
  const f1 = createPersonalModelToggleFixture(
    { spaceId: 'space-a', enterpriseId: '' },
    { realDetail: true }
  );
  const model42 = f1.makeModel({
    id: 42,
    modelId: 42,
    name: 'Local NoAuth Model',
    enabled: true,
    config: '[]',
    capabilities: {},
  });
  const app1 = await f1.mountModelManagement();
  await act(async () => {
    f1.listRequests[0].resolve([model42]);
    await f1.flush();
  });

  await app1.clickSwitch(model42.name);
  assert.equal(f1.putRequests.length, 1);
  await app1.clickDetail(model42.name);
  assert.equal(app1.getPathname(), '/management/model/detail/42');
  assert.equal(f1.detailRequests.length, 1);

  // Detail GET returns enabled=true BEFORE disable PUT confirms.
  await act(async () => {
    f1.detailRequests[0].resolve({ ...model42, enabled: true });
    await f1.flush();
  });
  assert.equal(findWarningAlerts(app1).length, 0);
  assert.equal(
    collectText(app1.tree.toJSON()).includes('model.statusEnabled'),
    true
  );

  // Disable PUT confirms while user remains on ModelDetail.
  await act(async () => {
    f1.putRequests[0].resolve();
    await f1.flush();
  });
  assert.equal(
    collectText(app1.tree.toJSON()).includes('model.statusDisabled'),
    true
  );
  const disabledAlerts1 = findWarningAlerts(app1);
  assert.equal(disabledAlerts1.length, 1);
  assert.equal(
    collectText(disabledAlerts1[0]).includes('model.trialModelDisabled'),
    true
  );

  await setTrialInput(app1, f1, 'hello while disabled');
  assert.equal(findSendButton(app1).props.disabled, true);
  const enterPrevented1 = await triggerTrialSendAndEnter(app1, f1);
  assert.equal(enterPrevented1, false);
  assert.equal(f1.trialRequests.length, 0);

  // Confirm enable restores trial availability via real list -> card -> detail flow.
  await app1.clickBack();
  assert.equal(app1.findSwitch(model42.name).props['aria-checked'], 'false');
  await app1.clickSwitch(model42.name);
  assert.equal(f1.putRequests.length, 2);
  await app1.clickDetail(model42.name);
  assert.equal(f1.detailRequests.length, 2);
  await act(async () => {
    f1.detailRequests[1].resolve({ ...model42, enabled: false });
    await f1.flush();
  });
  assert.equal(findWarningAlerts(app1).length, 1);

  await act(async () => {
    f1.putRequests[1].resolve();
    await f1.flush();
  });
  assert.equal(findWarningAlerts(app1).length, 0);
  assert.equal(
    collectText(app1.tree.toJSON()).includes('model.statusEnabled'),
    true
  );
  await setTrialInput(app1, f1, 'hello after re-enable');
  assert.equal(findSendButton(app1).props.disabled, false);
  await act(async () => {
    await findSendButton(app1).props.onClick();
    await f1.flush();
  });
  assert.equal(f1.trialRequests.length, 1);
  assert.equal(f1.trialRequests[0].url, '/model/chat-trial');
  await setTrialInput(app1, f1, 'hello via enter');
  let enterAllowed = false;
  await act(async () => {
    app1.tree.root.findByType('textarea').props.onPressEnter({
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => {
        enterAllowed = true;
      },
    });
    await f1.flush();
  });
  assert.equal(enterAllowed, true);
  assert.equal(f1.trialRequests.length, 2);
  app1.unmount();

  // Case 2: GET started BEFORE disable PUT confirmation, but resolves AFTER confirmation with stale enabled=true -> stays disabled & 0 chat-trial POSTs.
  const f2 = createPersonalModelToggleFixture(
    { spaceId: 'space-a', enterpriseId: '' },
    { realDetail: true }
  );
  const model2 = f2.makeModel({
    id: 42,
    modelId: 42,
    name: 'Local NoAuth Model',
    enabled: true,
    config: '[]',
    capabilities: {},
  });
  const app2 = await f2.mountModelManagement();
  await act(async () => {
    f2.listRequests[0].resolve([model2]);
    await f2.flush();
  });

  await app2.clickSwitch(model2.name);
  await app2.clickDetail(model2.name);
  assert.equal(f2.putRequests.length, 1);
  assert.equal(f2.detailRequests.length, 1);

  // PUT disable confirms BEFORE the earlier GET resolves.
  await act(async () => {
    f2.putRequests[0].resolve();
    await f2.flush();
  });

  // Late GET now resolves with stale enabled=true -> must not overwrite confirmed false, and page exits loading cleanly.
  await act(async () => {
    f2.detailRequests[0].resolve({ ...model2, enabled: true });
    await f2.flush();
  });
  assert.equal(
    app2.tree.root.findAllByProps({ 'data-skeleton': 'true' }).length,
    0
  );
  assert.equal(
    collectText(app2.tree.toJSON()).includes('model.statusDisabled'),
    true
  );
  const disabledAlerts2 = findWarningAlerts(app2);
  assert.equal(disabledAlerts2.length, 1);
  assert.equal(
    collectText(disabledAlerts2[0]).includes('model.trialModelDisabled'),
    true
  );

  await setTrialInput(app2, f2, 'late get should remain disabled');
  assert.equal(findSendButton(app2).props.disabled, true);
  const enterPrevented2 = await triggerTrialSendAndEnter(app2, f2);
  assert.equal(enterPrevented2, false);
  assert.equal(f2.trialRequests.length, 0);

  // A fresh GET initiated AFTER confirmation remains authoritative (e.g. re-enabled externally).
  await app2.clickBack();
  await act(async () => {
    f2.listRequests[1].resolve([{ ...model2, enabled: true }]);
    await f2.flush();
  });
  await app2.clickDetail(model2.name);
  assert.equal(f2.detailRequests.length, 2);
  await act(async () => {
    f2.detailRequests[1].resolve({ ...model2, enabled: true });
    await f2.flush();
  });
  assert.equal(findWarningAlerts(app2).length, 0);
  await setTrialInput(app2, f2, 'authoritative fresh get');
  assert.equal(findSendButton(app2).props.disabled, false);
  app2.unmount();

  // Case 3: Identity (id / modelId / llmSource) and space isolation never mutate unrelated ModelDetail.
  const f3 = createPersonalModelToggleFixture(
    { spaceId: 'space-a', enterpriseId: '' },
    { realDetail: true }
  );
  const targetModel = f3.makeModel({
    id: 42,
    modelId: 42,
    name: 'Target Model',
    llmSource: f3.modelTypes.LLMSource.CUSTOM,
    enabled: true,
    config: '[]',
    capabilities: {},
  });
  const otherModel = f3.makeModel({
    id: 99,
    modelId: 99,
    name: 'Other Model',
    llmSource: f3.modelTypes.LLMSource.CUSTOM,
    enabled: true,
    config: '[]',
    capabilities: {},
  });
  const variantModel = f3.makeModel({
    id: 42,
    modelId: 100,
    name: 'Variant Model',
    llmSource: f3.modelTypes.LLMSource.CUSTOM,
    enabled: true,
    config: '[]',
    capabilities: {},
  });
  const app3 = await f3.mountModelManagement();
  await act(async () => {
    f3.listRequests[0].resolve([targetModel, otherModel, variantModel]);
    await f3.flush();
  });

  // Start disable PUTs for otherModel (different id) and variantModel (same id, different modelId).
  await app3.clickSwitch(otherModel.name);
  await app3.clickSwitch(variantModel.name);
  assert.equal(f3.putRequests.length, 2);

  // Enter Target Model detail while both unrelated PUTs are in-flight.
  await app3.clickDetail(targetModel.name);
  assert.equal(f3.detailRequests.length, 1);

  // Confirm otherModel BEFORE Target Model GET resolves -> Target Model must stay enabled.
  await act(async () => {
    f3.putRequests[0].resolve();
    await f3.flush();
  });
  await act(async () => {
    f3.detailRequests[0].resolve({ ...targetModel, enabled: true });
    await f3.flush();
  });
  assert.equal(findWarningAlerts(app3).length, 0);
  assert.equal(
    collectText(app3.tree.toJSON()).includes('model.statusEnabled'),
    true
  );

  // Confirm variantModel (different modelId) AND a different llmSource (OFFICIAL) while Target Model is loaded -> must stay enabled.
  await act(async () => {
    f3.putRequests[1].resolve();
    await f3.flush();
  });
  await act(async () => {
    void f3.getContext().toggleModelEnabled(
      {
        id: targetModel.id,
        modelId: targetModel.modelId,
        llmSource: f3.modelTypes.LLMSource.OFFICIAL,
      },
      false
    );
    await f3.flush();
  });
  assert.equal(f3.putRequests.length, 3);
  await act(async () => {
    f3.putRequests[2].resolve();
    await f3.flush();
  });
  assert.equal(findWarningAlerts(app3).length, 0);
  assert.equal(
    collectText(app3.tree.toJSON()).includes('model.statusEnabled'),
    true
  );

  // Cross-space isolation: start Target Model disable PUT in space-a, enter detail, switch to space-b, then settle space-a PUT.
  await app3.clickBack();
  await act(async () => {
    f3.listRequests[1].resolve([targetModel]);
    await f3.flush();
  });
  f3.successToasts.length = 0;
  await app3.clickSwitch(targetModel.name);
  assert.equal(f3.putRequests.length, 4);
  await app3.clickDetail(targetModel.name);
  assert.equal(f3.detailRequests.length, 2);

  // Switch space to space-b while on ModelDetail.
  await act(async () => {
    f3.setSpace({ spaceId: 'space-b', enterpriseId: '' });
    await f3.flush();
  });
  assert.equal(f3.detailRequests.length, 3);
  await act(async () => {
    f3.detailRequests[2].resolve({ ...targetModel, enabled: true });
    await f3.flush();
  });
  assert.equal(findWarningAlerts(app3).length, 0);

  // Space A's late disable PUT settles -> must NOT disable Space B's ModelDetail or emit stale toast.
  await act(async () => {
    f3.putRequests[3].resolve();
    await f3.flush();
  });
  assert.equal(findWarningAlerts(app3).length, 0);
  assert.equal(
    collectText(app3.tree.toJSON()).includes('model.statusEnabled'),
    true
  );
  assert.deepEqual(f3.successToasts, []);
  await setTrialInput(app3, f3, 'space b still enabled');
  assert.equal(findSendButton(app3).props.disabled, false);

  app3.unmount();
});
