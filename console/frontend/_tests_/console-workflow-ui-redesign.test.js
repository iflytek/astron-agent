import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import * as jsx from 'react/jsx-runtime';
import { act, create } from 'react-test-renderer';
import ts from 'typescript';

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
