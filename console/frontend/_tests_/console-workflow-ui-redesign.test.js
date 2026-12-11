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

function collectText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  return collectText(node.children);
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

test('ModelTrial keeps aria-live mounted from start, syncs history/draft rejections inside busy window, and localizes rejection guidance', async () => {
  let postBehavior = async () => ({
    answer: 'first reply',
    capabilities: {
      textOutput: 'supported',
      imageInput: 'unknown',
      audioInput: 'unknown',
    },
  });
  let postCalls = 0;
  let lastPostConfig = null;
  let detailBehavior = async () => ({
    capabilities: { imageInput: 'unsupported', audioInput: 'unknown' },
  });
  let detailReads = 0;
  let lastDetailOptions = null;
  const Input = Object.assign(props => React.createElement('input', props), {
    TextArea: props => React.createElement('textarea', props),
  });
  const zhModelSource = readFileSync(
    new URL('../src/locales/zh-ZH/model.ts', import.meta.url),
    'utf8'
  );
  const enModelSource = readFileSync(
    new URL('../src/locales/en-En/model.ts', import.meta.url),
    'utf8'
  );
  const workspaceCss = readFileSync(
    new URL(
      '../src/pages/model-management/model-workspace.module.scss',
      import.meta.url
    ),
    'utf8'
  );
  assert.match(zhModelSource, /modelCreateSuccess:\s*'模型配置已保存'/);
  assert.match(
    enModelSource,
    /modelCreateSuccess:\s*'Model configuration saved'/
  );
  assert.match(zhModelSource, /trialRejectedHistoryAttachment:/);
  assert.match(enModelSource, /trialRejectedHistoryAttachment:/);
  const emptyRegionRule = workspaceCss.match(
    /\.chatFeedEmptyRegion\s*\{[^}]*\}/
  );
  assert.ok(emptyRegionRule, 'chatFeedEmptyRegion style must exist');
  assert.equal(
    /display\s*:\s*none|visibility\s*:\s*hidden/i.test(emptyRegionRule[0]),
    false
  );

  const zhDict = {
    'model.trialTitle': '模型试用',
    'model.trialClearHistory': '清空记录',
    'model.trialDisabledNotice':
      '该模型当前未启用，请在模型列表启用后再进行在线试用。',
    'model.trialCatalogNotice': '添加自己的模型连接后即可在线试用。',
    'model.trialAddConnection': '添加模型连接',
    'model.trialMessagePlaceholder': '输入试用消息…',
    'model.trialAddAttachment': '添加图片或音频',
    'model.trialAttachmentLimitHint':
      'JPEG / PNG / WAV / MP3，最多 10 个，合计 ≤ 19 MiB',
    'model.trialSendMessage': '发送试用消息',
    'model.trialInvalidFileType': '请选择 JPEG、PNG、WAV 或 MP3 文件',
    'model.trialTooManyFiles': '每条消息最多添加 10 个文件',
    'model.trialTotalSizeExceeded':
      '当前对话附件合计超过 19 MiB，请移除附件或清空试用记录。',
    'model.trialUnsupportedAttachment':
      '当前模型不支持{{kinds}}输入，请移除对应附件后再发送。',
    'model.trialUnsupportedHistoryAttachment':
      '历史试用记录包含当前模型不支持的{{kinds}}附件，请清空记录后再发送（当前输入内容会保留）。',
    'model.trialUnsupportedDraftAndHistoryAttachment':
      '当前草稿与历史试用记录包含当前模型不支持的{{kinds}}附件，请移除对应附件并清空记录后再发送。',
    'model.trialRejectedDraftAttachment':
      '模型拒绝了当前附件输入，请移除对应附件或更换模型后重试。',
    'model.trialRejectedHistoryAttachment':
      '模型拒绝了历史记录中的附件输入，请清空记录或更换模型后重试（当前输入内容会保留）。',
    'model.trialRejectedDraftAndHistoryAttachment':
      '模型拒绝了当前或历史记录中的附件输入，请移除附件、清空记录或更换模型后重试。',
    'model.trialKindImage': '图片',
    'model.trialKindAudio': '音频',
    'model.trialKindSeparator': '、',
    'model.trialRemoveAttachment': '移除 {{name}}',
    'model.trialFailed': '试用失败',
  };
  const enDict = {
    ...zhDict,
    'model.trialSendMessage': 'Send',
    'model.trialClearHistory': 'Clear history',
    'model.trialUnsupportedHistoryAttachment':
      'Trial history contains {{kinds}} attachments not supported by this model. Clear history before sending (your current draft will be kept).',
    'model.trialRejectedDraftAttachment':
      'The model rejected the attached input. Remove the attachment or switch to another model and try again.',
    'model.trialRejectedHistoryAttachment':
      'The model rejected an attachment in trial history. Clear history or switch to another model and try again (your current draft will be kept).',
    'model.trialKindImage': 'image',
    'model.trialKindAudio': 'audio',
    'model.trialKindSeparator': ', ',
  };
  let activeDict = zhDict;
  const translate = (key, vars = {}) =>
    (activeDict[key] || key).replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');

  const ModelTrial = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-trial.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      'react-router-dom': { Link: 'a' },
      'react-i18next': { useTranslation: () => ({ t: translate }) },
      antd: {
        Alert: props => React.createElement('alert-box', props),
        Button: props => React.createElement('button', props),
        Input,
      },
      '@ant-design/icons': Object.fromEntries(
        [
          'CloseOutlined',
          'DeleteOutlined',
          'ExperimentOutlined',
          'PaperClipOutlined',
          'SendOutlined',
        ].map(name => [name, () => null])
      ),
      '@/types/model': { LLMSource: { OFFICIAL: 1, CUSTOM: 2 } },
      '@/utils/http': {
        __esModule: true,
        default: {
          post: (...args) => {
            postCalls += 1;
            lastPostConfig = args[2] || null;
            return postBehavior(...args);
          },
        },
      },
      '@/services/model': {
        getModelDetail: (...args) => {
          detailReads += 1;
          lastDetailOptions = args[1] || null;
          return detailBehavior(...args);
        },
      },
      '@/components/media-generation': {
        MediaGeneration: props => React.createElement('media-gen', props),
      },
      '@/components/agent-media': { mediaAccept: '.jpg,.jpeg,.png,.mp3,.wav' },
      '../../model-workspace.module.scss': {
        chatFeed: 'chatFeed',
        chatFeedEmptyRegion: 'chatFeedEmptyRegion',
      },
    }
  ).default;

  const collectText = node => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number')
      return String(node);
    if (Array.isArray(node)) return node.map(collectText).join('');
    return collectText(node.children);
  };
  const textOf = renderer => collectText(renderer.toJSON());

  // 1. aria-live container is mounted from initial empty render without hidden attribute
  let tree;
  await act(async () => {
    tree = create(
      React.createElement(ModelTrial, {
        model: {
          modelId: 7,
          llmSource: 2,
          operation: 'chat',
          enabled: true,
          capabilities: {
            textOutput: 'unknown',
            reasoning: 'unknown',
            imageInput: 'unknown',
            audioInput: 'unknown',
          },
        },
      })
    );
  });
  const initialMarkup = textOf(tree);
  assert.equal(initialMarkup.includes('待验证'), false);
  assert.equal(initialMarkup.includes('深度思考'), false);
  assert.equal(initialMarkup.includes('JPEG / PNG / WAV / MP3'), true);
  const liveRegion = () => tree.root.findByProps({ 'aria-live': 'polite' });
  assert.equal(liveRegion().props.hidden, undefined);
  assert.equal(liveRegion().props.className, 'chatFeedEmptyRegion');
  assert.equal(liveRegion().children.length, 0);

  const fileInput = tree.root.findByProps({ type: 'file' });
  const imgFile = new File(['abc'], 'sample.png', { type: 'image/png' });
  const audioFile = new File(['def'], 'clip.mp3', { type: 'audio/mpeg' });
  const sendBtn = () =>
    tree.root
      .findAllByType('button')
      .find(
        b => b.props.children === '发送试用消息' || b.props.children === 'Send'
      );
  const clearBtn = () =>
    tree.root
      .findAllByType('button')
      .find(
        b =>
          b.props.children === '清空记录' ||
          b.props.children === 'Clear history'
      );

  // Non-attachment 400 error must NOT trigger detail sync
  act(() => {
    fileInput.props.onChange({ target: { files: [imgFile], value: 'x' } });
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'hi' } });
  });
  assert.equal(tree.root.findAllByProps({ role: 'status' }).length, 0);
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  postBehavior = async () => {
    throw { code: 400, message: '模型配置已更新，请重新试用' };
  };
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(detailReads, 0);
  assert.equal(
    tree.root.findByType('alert-box').props.message,
    '模型配置已更新，请重新试用'
  );
  assert.equal(sendBtn().props.disabled, false);

  // Normal upstream 502 error preserves capability state and skips detail sync
  postBehavior = async () => {
    throw { code: 502, message: '上游超时' };
  };
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(detailReads, 0);
  assert.equal(tree.root.findByType('alert-box').props.message, '上游超时');

  // Turn 1 with image succeeds -> first reply mounts into the pre-existing aria-live container
  postBehavior = async () => ({
    answer: 'first reply',
    capabilities: {
      textOutput: 'supported',
      imageInput: 'unknown',
      audioInput: 'unknown',
    },
  });
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(liveRegion().props.className, 'chatFeed');
  assert.ok(collectText(liveRegion().children).includes('first reply'));

  // Turn 2 sends text-only (re-sending turn 1 image in history) -> delayed rejection sync stays inside busy window
  let resolveDetail;
  detailBehavior = () =>
    new Promise(resolve => {
      resolveDetail = resolve;
    });
  postBehavior = async () => {
    throw {
      code: 400,
      message: '模型明确拒绝了此输入类型，可移除该附件或更换模型',
    };
  };
  act(() => {
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'follow up draft' } });
  });
  const postsBeforeTurn2 = postCalls;
  let pendingTurn2;
  await act(async () => {
    pendingTurn2 = sendBtn().props.onClick();
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(detailReads, 1);
  assert.equal(sendBtn().props.loading, true);
  assert.equal(sendBtn().props.disabled, true);
  assert.equal(tree.root.findByType('textarea').props.disabled, true);
  // Attempting immediate retry via button click OR Enter key while detail sync is pending is blocked
  act(() => {
    sendBtn().props.onClick();
    tree.root.findByType('textarea').props.onPressEnter({
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
    });
  });
  assert.equal(postCalls, postsBeforeTurn2 + 1);
  // Resolve delayed detail sync -> persisted imageInput unsupported is applied, history guidance shown, draft kept
  await act(async () => {
    resolveDetail({
      capabilities: { imageInput: 'unsupported', audioInput: 'unknown' },
    });
    await pendingTurn2;
  });
  assert.equal(sendBtn().props.loading, false);
  assert.equal(
    tree.root.findByType('alert-box').props.message,
    zhDict['model.trialRejectedHistoryAttachment']
  );
  assert.match(
    tree.root.findByProps({ role: 'alert' }).children.join(''),
    /历史试用记录包含当前模型不支持的图片附件/
  );
  assert.equal(sendBtn().props.disabled, true);
  assert.equal(tree.root.findByType('textarea').props.value, 'follow up draft');

  // Clearing history preserves draft text and re-enables trial
  act(() => clearBtn().props.onClick());
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(tree.root.findAllByType('alert-box').length, 0);
  assert.equal(tree.root.findByType('textarea').props.value, 'follow up draft');
  assert.equal(sendBtn().props.disabled, false);

  // Removing unsupported draft attachment re-enables send with remaining unknown audio file
  act(() => {
    fileInput.props.onChange({
      target: { files: [imgFile, audioFile], value: 'z' },
    });
  });
  assert.match(
    tree.root.findByProps({ role: 'alert' }).children.join(''),
    /不支持图片输入/
  );
  assert.equal(sendBtn().props.disabled, true);
  const removeImg = tree.root.findByProps({ 'aria-label': '移除 sample.png' });
  act(() => removeImg.props.onClick());
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, false);
  act(() => tree.unmount());

  // EN locale rejection guidance check
  activeDict = enDict;
  detailBehavior = async () => ({
    capabilities: { imageInput: 'unsupported', audioInput: 'unknown' },
  });
  await act(async () => {
    tree = create(
      React.createElement(ModelTrial, {
        model: {
          modelId: 9,
          llmSource: 2,
          operation: 'chat',
          enabled: true,
          capabilities: { imageInput: 'unknown', audioInput: 'unknown' },
        },
      })
    );
  });
  act(() => {
    tree.root
      .findByProps({ type: 'file' })
      .props.onChange({ target: { files: [imgFile], value: 'en' } });
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'hi' } });
  });
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(
    tree.root.findByType('alert-box').props.message,
    enDict['model.trialRejectedDraftAttachment']
  );
  assert.equal(lastPostConfig?.suppressErrorToast, true);
  assert.equal(lastDetailOptions?.suppressErrorToast, true);
  act(() => tree.unmount());
  activeDict = zhDict;

  // Detail sync failure fallback: single modality infers kind & preserves other capabilities; mixed stays generic unless structured
  detailBehavior = async () => {
    throw new Error('detail unavailable');
  };
  await act(async () => {
    tree = create(
      React.createElement(ModelTrial, {
        model: {
          modelId: 10,
          llmSource: 2,
          operation: 'chat',
          enabled: true,
          capabilities: { imageInput: 'unknown', audioInput: 'supported' },
        },
      })
    );
  });
  // Single-modality draft image rejected + detail sync fails -> infers imageInput unsupported, blocks resend, preserves audioInput
  postBehavior = async () => {
    throw {
      code: 400,
      message: '模型明确拒绝了此输入类型，可移除该附件或更换模型',
    };
  };
  act(() => {
    tree.root
      .findByProps({ type: 'file' })
      .props.onChange({ target: { files: [imgFile], value: 's1' } });
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'img' } });
  });
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.match(
    tree.root.findByProps({ role: 'alert' }).children.join(''),
    /不支持图片输入/
  );
  assert.equal(sendBtn().props.disabled, true);
  // Removing image and attaching audio confirms audioInput was not overwritten
  act(() => {
    tree.root.findByProps({ 'aria-label': '移除 sample.png' }).props.onClick();
    tree.root
      .findByProps({ type: 'file' })
      .props.onChange({ target: { files: [audioFile], value: 's2' } });
  });
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, false);
  act(() => tree.unmount());

  // Single-modality history image rejected + detail sync fails -> infers imageInput unsupported & guides clear history
  await act(async () => {
    tree = create(
      React.createElement(ModelTrial, {
        model: {
          modelId: 11,
          llmSource: 2,
          operation: 'chat',
          enabled: true,
          capabilities: { imageInput: 'unknown', audioInput: 'unknown' },
        },
      })
    );
  });
  postBehavior = async () => ({
    answer: 'turn 1 ok',
    capabilities: {
      textOutput: 'supported',
      imageInput: 'unknown',
      audioInput: 'unknown',
    },
  });
  act(() => {
    tree.root
      .findByProps({ type: 'file' })
      .props.onChange({ target: { files: [imgFile], value: 'h1' } });
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 't1' } });
  });
  await act(async () => {
    await sendBtn().props.onClick();
  });
  postBehavior = async () => {
    throw {
      code: 400,
      message: '模型明确拒绝了此输入类型，可移除该附件或更换模型',
    };
  };
  act(() => {
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 't2 draft' } });
  });
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.match(
    tree.root.findByProps({ role: 'alert' }).children.join(''),
    /历史试用记录包含当前模型不支持的图片附件/
  );
  assert.equal(sendBtn().props.disabled, true);
  act(() => clearBtn().props.onClick());
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(tree.root.findByType('textarea').props.value, 't2 draft');
  assert.equal(sendBtn().props.disabled, false);
  act(() => tree.unmount());

  // Mixed modalities + detail sync fails: stays generic without guessing; structured unsupportedInput identifies exact kind
  await act(async () => {
    tree = create(
      React.createElement(ModelTrial, {
        model: {
          modelId: 12,
          llmSource: 2,
          operation: 'chat',
          enabled: true,
          capabilities: { imageInput: 'unknown', audioInput: 'unknown' },
        },
      })
    );
  });
  act(() => {
    tree.root
      .findByProps({ type: 'file' })
      .props.onChange({ target: { files: [imgFile, audioFile], value: 'm1' } });
    tree.root
      .findByType('textarea')
      .props.onChange({ target: { value: 'mix' } });
  });
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(
    tree.root.findByType('alert-box').props.message,
    zhDict['model.trialRejectedDraftAttachment']
  );
  assert.equal(sendBtn().props.disabled, false);

  postBehavior = async () => {
    throw {
      code: 400,
      unsupportedInput: 'audio',
      message: '模型明确拒绝了此输入类型，可移除该附件或更换模型',
    };
  };
  await act(async () => {
    await sendBtn().props.onClick();
  });
  assert.match(
    tree.root.findByProps({ role: 'alert' }).children.join(''),
    /不支持音频输入/
  );
  assert.equal(sendBtn().props.disabled, true);
  act(() => {
    tree.root.findByProps({ 'aria-label': '移除 clip.mp3' }).props.onClick();
  });
  assert.equal(tree.root.findAllByProps({ role: 'alert' }).length, 0);
  assert.equal(sendBtn().props.disabled, false);
  act(() => tree.unmount());

  // 2. Generation model omits permanent verification pill while keeping MediaGeneration
  await act(async () => {
    tree = create(
      React.createElement(ModelTrial, {
        model: {
          modelId: 8,
          llmSource: 2,
          operation: 'image',
          enabled: true,
          verifiedAt: null,
        },
      })
    );
  });
  const genMarkup = textOf(tree);
  assert.equal(genMarkup.includes('首次生成后标记已验证'), false);
  assert.equal(genMarkup.includes('已验证生成'), false);
  assert.equal(tree.root.findAllByType('media-gen').length, 1);
  act(() => tree.unmount());
});

test('ModelInfoDisplay renders update time once and omits empty description', () => {
  const ModelInfoDisplay = loadTsModule(
    '../src/pages/model-management/model-detail/components/model-info-display.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      '@ant-design/icons': { ClockCircleOutlined: () => null },
      'react-i18next': {
        useTranslation: () => ({
          t: key =>
            ({
              'model.chat': '聊天',
              'model.other': '其他',
              'model.updated': '更新',
              'model.updatedAt': '更新时间：',
              'model.statusEnabled': '已启用',
              'model.statusDisabled': '未启用',
            })[key] || key,
        }),
      },
      i18next: { t: key => key },
      '@/types/model': {
        LLMSource: { OFFICIAL: 1, CUSTOM: 2 },
        ShelfStatus: { WAIT_OFF_SHELF: 1, OFF_SHELF: 2 },
      },
      '../../model-workspace.module.scss': {},
      '../../utils/provider': { getModelProviderLabel: () => 'OpenAI 兼容' },
      '../../utils/model-avatar': {
        defaultModelAvatar: 'default.svg',
        getModelAvatar: () => 'avatar.svg',
      },
    }
  ).default;

  const tree = create(
    React.createElement(ModelInfoDisplay, {
      modelDetail: {
        name: 'Demo Model',
        desc: '',
        llmSource: 2,
        operation: 'chat',
        provider: 'openai',
        enabled: true,
        updateTime: '2026-12-10 12:00:00',
      },
      modelIcon: null,
      modelCategoryTags: [],
      modelScenarioTags: [],
      bottomTexts: ['OpenAI 兼容', '语言：中文', '2026-12-10 更新'],
      llmSource: '2',
    })
  );
  const serialized = JSON.stringify(tree.toJSON());
  assert.equal((serialized.match(/2026-12-10/g) || []).length, 1);
  assert.equal(serialized.includes('语言：中文'), true);
  assert.equal(serialized.includes('已启用'), true);
  tree.unmount();
});

test('AgentList uses ZH/EN locale keys for config status badges and omits decorative summary', async () => {
  const source = readFileSync(
    new URL('../src/pages/agents/list.tsx', import.meta.url),
    'utf8'
  );
  const zhCommon = readFileSync(
    new URL('../src/locales/zh-ZH/common.ts', import.meta.url),
    'utf8'
  );
  const enCommon = readFileSync(
    new URL('../src/locales/en-En/common.ts', import.meta.url),
    'utf8'
  );
  assert.equal(source.includes('连接模型、工具与知识'), false);
  assert.equal(source.includes('尚未填写描述'), false);
  assert.equal(source.includes('关联资源'), false);
  assert.equal(source.includes('已配置模型'), false);
  assert.match(zhCommon, /modelPending:\s*'模型待配置'/);
  assert.match(zhCommon, /legacyKnowledgePending:\s*'旧知识待迁移'/);
  assert.match(enCommon, /modelPending:\s*'Model not configured'/);
  assert.match(
    enCommon,
    /legacyKnowledgePending:\s*'Legacy knowledge migration needed'/
  );

  let locale = 'zh';
  const dicts = {
    zh: {
      'common.agentConfigStatus.modelPending': '模型待配置',
      'common.agentConfigStatus.legacyKnowledgePending': '旧知识待迁移',
    },
    en: {
      'common.agentConfigStatus.modelPending': 'Model not configured',
      'common.agentConfigStatus.legacyKnowledgePending':
        'Legacy knowledge migration needed',
    },
  };
  const Input = Object.assign(props => React.createElement('input', props), {
    Search: props => React.createElement('input', props),
    TextArea: props => React.createElement('textarea', props),
  });
  const AgentList = loadTsModule('../src/pages/agents/list.tsx', {
    react: React,
    'react/jsx-runtime': jsx,
    'react-router-dom': {
      Link: ({ children, ...props }) =>
        React.createElement('a', props, children),
      useNavigate: () => () => undefined,
    },
    'react-i18next': {
      useTranslation: () => ({ t: key => dicts[locale][key] || key }),
    },
    antd: {
      Alert: props => React.createElement('alert-box', props),
      Button: ({ children, ...props }) =>
        React.createElement('button', props, children),
      Dropdown: ({ children }) => React.createElement('div', null, children),
      Empty: ({ children }) => React.createElement('div', null, children),
      Image: () => React.createElement('img'),
      Input,
      Modal: () => null,
      Pagination: () => null,
      Spin: ({ children }) => React.createElement('div', null, children),
    },
    '@ant-design/icons': Object.fromEntries(
      [
        'EllipsisOutlined',
        'PlusOutlined',
        'ReloadOutlined',
        'StarFilled',
        'StarOutlined',
      ].map(name => [name, () => null])
    ),
    '@/store/space-store': {
      __esModule: true,
      default: () => ({ spaceId: '', enterpriseId: '' }),
    },
    '@/services/agents': {
      createAgent: async () => ({ id: 1 }),
      deleteAgent: async () => undefined,
      favoriteAgent: async () => undefined,
      listAgents: async () => ({
        total: 1,
        records: [
          {
            id: 1,
            botName: 'Alpha',
            botDesc: '   ',
            modelId: null,
            model: '',
            legacyDatasetIds: ['legacy-1'],
          },
        ],
      }),
    },
    '@/assets/imgs/avatars/agent-chat-avatar.svg': {
      __esModule: true,
      default: 'bot.svg',
    },
    './catalog.module.scss': { __esModule: true, default: {} },
    './errors': { errorText: () => 'err' },
    './categories': {
      CategoryError: () => null,
      CategorySelect: () => null,
      categoryLabel: () => '通用',
      useCatalogCategories: () => ({ options: [], error: '', retry: () => {} }),
    },
    './catalog-utils': { formatCatalogUpdatedAt: () => '' },
  }).default;

  const renderText = async lang => {
    locale = lang;
    let tree;
    await act(async () => {
      tree = create(React.createElement(AgentList));
    });
    const text = collectText(tree.toJSON());
    act(() => tree.unmount());
    return text;
  };
  const zhText = await renderText('zh');
  assert.equal(zhText.includes('模型待配置'), true);
  assert.equal(zhText.includes('旧知识待迁移'), true);
  const enText = await renderText('en');
  assert.equal(enText.includes('Model not configured'), true);
  assert.equal(enText.includes('Legacy knowledge migration needed'), true);
});

test('Agent editor shows impact notice before save-version and set-current actions and adapts team approval wording', async () => {
  let spaceState = { spaceId: '', enterpriseId: '', spaceType: 'personal' };
  let createVersionCalls = 0;
  let selectVersionCalls = 0;
  const Input = Object.assign(props => React.createElement('input', props), {
    TextArea: props => React.createElement('textarea', props),
  });
  const AgentWorkspace = loadTsModule('../src/pages/agents/editor.tsx', {
    react: React,
    'react/jsx-runtime': jsx,
    antd: {
      Alert: props => React.createElement('alert-box', props),
      Button: ({ children, ...props }) =>
        React.createElement('button', props, children),
      Input,
      InputNumber: props => React.createElement('input', props),
      Modal: ({ open, children, ...props }) =>
        open ? React.createElement('modal-box', props, children) : null,
      Select: () => null,
      Skeleton: () => null,
      Switch: () => null,
      message: { useMessage: () => [{ success: () => {} }, null] },
    },
    '@ant-design/icons': Object.fromEntries(
      [
        'ArrowLeftOutlined',
        'MessageOutlined',
        'SettingOutlined',
        'HistoryOutlined',
        'BulbOutlined',
        'CheckOutlined',
        'EditOutlined',
        'PlusOutlined',
        'ReloadOutlined',
        'DeleteOutlined',
        'FolderOpenOutlined',
      ].map(name => [name, () => null])
    ),
    '@/components/model-generation-select': {
      GenerationBindings: () => null,
    },
    '@/assets/imgs/avatars/agent-chat-avatar.svg': {
      __esModule: true,
      default: 'avatar.svg',
    },
    '@/components/saved-credential-input': {
      __esModule: true,
      default: () => null,
    },
    'react-router-dom': {
      Link: 'a',
      useNavigate: () => () => undefined,
      useParams: () => ({ id: '12' }),
      useSearchParams: () => [new URLSearchParams()],
      useBlocker: () => ({ state: 'unblocked', proceed() {}, reset() {} }),
    },
    '@/store/space-store': {
      __esModule: true,
      default: () => spaceState,
    },
    '@/store/user-store': {
      __esModule: true,
      default: { getState: () => ({ getIsLogin: () => true }) },
    },
    '@/services/agents': {
      getAgent: async () => ({
        id: 12,
        botName: 'Agent 12',
        botDesc: '',
        prompt: '',
        modelId: 1,
        tools: [],
        skills: [],
        mcpServerIds: [],
        mcpServerUrls: [],
        repoIds: [],
        workflows: [],
        maxLoopCount: 5,
        currentVersionId: 101,
        supportContext: true,
        supportUpload: true,
      }),
      updateAgent: async () => ({}),
      buildAgentResourceUpdate: () => ({}),
      getAgentResources: async () => ({
        models: [],
        tools: [],
        mcp: [],
        skills: [],
        repos: [],
        workflows: [],
      }),
      listAgentVersions: async () => [
        { id: 101, definition: { botName: 'Agent 12' } },
        { id: 100, definition: { botName: 'Agent 12' } },
      ],
      createAgentVersion: async () => {
        createVersionCalls += 1;
        return {
          id: 102,
          currentVersionId: 102,
          approvalRequired: false,
          definition: { botName: 'Agent 12' },
        };
      },
      selectAgentVersion: async (_id, versionId) => {
        selectVersionCalls += 1;
        return { currentVersionId: versionId, approvalRequired: false };
      },
      getAgentMemoryConfig: async () => ({}),
      revealAgentMemoryCredential: async () => ({ value: '' }),
      saveAgentMemoryConfig: async () => ({}),
      listAgentMemories: async () => [],
      addAgentMemory: async () => ({}),
      deleteAgentMemory: async () => ({}),
    },
    './conversation': { __esModule: true, default: () => null },
    './agent-model-picker': { __esModule: true, default: () => null },
    '@/components/publishing/editor-publish-menu': {
      __esModule: true,
      default: props => React.createElement('publish-menu', props),
    },
    '@/components/sandbox-file-browser': {
      __esModule: true,
      default: () => null,
    },
    './errors': { errorText: () => 'err' },
    './version-summary': {
      versionModel: () => 'GPT',
      versionPrompt: () => 'prompt',
    },
    './style.css': {},
    './categories': {
      CategoryError: () => null,
      CategorySelect: () => null,
      useCatalogCategories: () => ({ options: [], error: '', retry: () => {} }),
    },
  }).default;

  const collectText = node => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number')
      return String(node);
    if (Array.isArray(node)) return node.map(collectText).join('');
    return collectText(node.children);
  };

  // Personal space: both save-version and set-current show impact notice without team approval wording
  const prevWindow = globalThis.window;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    let tree;
    await act(async () => {
      tree = create(React.createElement(AgentWorkspace, { mode: 'edit' }));
    });
    act(() => {
      tree.root.findByType('publish-menu').props.onSaveVersion();
    });
    assert.equal(createVersionCalls, 0);
    let modal = tree.root.findByType('modal-box');
    let modalText = collectText(modal.children);
    assert.match(modalText, /引用此 Agent 的资源及已启用的发布渠道/);
    assert.equal(modalText.includes('团队成员'), false);
    await act(async () => {
      await modal.props.onOk();
    });
    assert.equal(createVersionCalls, 1);

    // Switch to versions tab: both tab "保存版本" and standalone "设为当前版本" require confirmation
    const versionsTabBtn = tree.root.findByProps({ 'aria-label': '版本记录' });
    await act(async () => {
      versionsTabBtn.props.onClick();
    });
    const tabSaveVersionBtn = tree.root
      .findAllByType('button')
      .find(b => b.props.children === '保存版本');
    act(() => tabSaveVersionBtn.props.onClick());
    assert.equal(createVersionCalls, 1);
    modal = tree.root.findByType('modal-box');
    assert.match(
      collectText(modal.children),
      /引用此 Agent 的资源及已启用的发布渠道/
    );
    act(() => modal.props.onCancel());
    const setCurrentBtn = tree.root
      .findAllByType('button')
      .find(b => b.props.children === '设为当前版本');
    act(() => setCurrentBtn.props.onClick());
    assert.equal(selectVersionCalls, 0);
    modal = tree.root.findByType('modal-box');
    modalText = collectText(modal.children);
    assert.match(modalText, /版本 #101/);
    assert.match(modalText, /引用此 Agent 的资源及已启用的发布渠道/);
    assert.equal(modalText.includes('团队成员'), false);
    await act(async () => {
      await modal.props.onOk();
    });
    assert.equal(selectVersionCalls, 1);
    act(() => tree.unmount());

    // Team space: confirmation modal includes team approval note
    spaceState = { spaceId: '42', enterpriseId: '', spaceType: 'team' };
    await act(async () => {
      tree = create(React.createElement(AgentWorkspace, { mode: 'edit' }));
    });
    act(() => {
      tree.root.findByType('publish-menu').props.onSaveVersion();
    });
    modal = tree.root.findByType('modal-box');
    assert.match(
      collectText(modal.children),
      /团队成员提交的切换可能需要审批通过后生效/
    );
    act(() => tree.unmount());
  } finally {
    globalThis.window = prevWindow;
  }
});

test('SkillPage folder cards do not render isolated 0 for zero-byte files without description and trim whitespace descriptions', async () => {
  const Input = Object.assign(props => React.createElement('input', props), {
    Search: props => React.createElement('input', props),
    TextArea: props => React.createElement('textarea', props),
  });
  const Form = Object.assign(
    ({ children }) => React.createElement('form', null, children),
    {
      useForm: () => [
        {
          resetFields() {},
          setFieldsValue() {},
          validateFields: async () => ({}),
        },
      ],
      Item: ({ children }) => React.createElement('div', null, children),
    }
  );
  const SkillPage = loadTsModule(
    '../src/pages/resource-management/skill-page/index.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      antd: {
        Alert: props => React.createElement('alert-box', props),
        Button: ({ children, ...props }) =>
          React.createElement('button', props, children),
        Empty: Object.assign(() => null, { PRESENTED_IMAGE_SIMPLE: 'simple' }),
        Skeleton: () => null,
        Form,
        Input,
        Modal: Object.assign(() => null, { confirm() {} }),
        Segmented: () => null,
        Tooltip: ({ children }) => React.createElement('span', null, children),
        Tree: props => React.createElement('skill-tree', props),
        Typography: {
          Text: ({ children }) => React.createElement('span', null, children),
        },
        message: { success() {}, error() {}, warning() {} },
      },
      '@ant-design/icons': Object.fromEntries(
        [
          'CodeOutlined',
          'DeleteOutlined',
          'EditOutlined',
          'FileAddOutlined',
          'FileMarkdownOutlined',
          'FileOutlined',
          'FolderAddOutlined',
          'FolderOutlined',
          'HomeOutlined',
          'InfoCircleOutlined',
          'PlusOutlined',
          'ReloadOutlined',
          'RightOutlined',
          'SaveOutlined',
          'UploadOutlined',
        ].map(name => [name, () => null])
      ),
      '@/components/monaco-editor': { __esModule: true, default: () => null },
      '@/components/markdown-render': { __esModule: true, default: () => null },
      '@/services/skill': {
        createSkillFile: async () => ({}),
        createSkillFolder: async () => ({}),
        deleteSkillEntry: async () => ({}),
        getSkillFileContent: async () => ({}),
        listSkillTree: async () => [
          {
            id: 1,
            parentId: 0,
            name: 'demo-skill',
            entryType: 'folder',
            children: [
              {
                id: 2,
                parentId: 1,
                name: 'empty.txt',
                entryType: 'file',
                fileExt: 'txt',
                fileSize: 0,
                skillDescription: '',
              },
              {
                id: 3,
                parentId: 1,
                name: 'spaces-zero.txt',
                entryType: 'file',
                fileExt: 'txt',
                fileSize: 0,
                skillDescription: '   ',
              },
              {
                id: 4,
                parentId: 1,
                name: 'spaces-sized.md',
                entryType: 'file',
                fileExt: 'md',
                fileSize: 2048,
                skillDescription: '   ',
              },
            ],
          },
        ],
        moveSkillEntry: async () => ({}),
        renameSkillEntry: async () => ({}),
        updateSkillFileContent: async () => ({}),
        uploadSkillDirectory: async () => ({}),
        uploadSkillFiles: async () => [],
      },
      './index.module.scss': {
        __esModule: true,
        default: { childCard: 'childCard', childCardMeta: 'childCardMeta' },
      },
    }
  ).default;

  const prevWindow = globalThis.window;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
  try {
    let tree;
    await act(async () => {
      tree = create(React.createElement(SkillPage));
    });
    await act(async () => {
      await tree.root.findByType('skill-tree').props.onSelect([1]);
    });
    const cards = tree.root.findAllByProps({ className: 'childCard' });
    assert.equal(cards.length, 3);
    const cardOf = name =>
      cards.find(card => collectText(card.children).includes(name));
    // empty.txt and spaces-zero.txt render no childCardMeta and no isolated "0"
    for (const fileName of ['empty.txt', 'spaces-zero.txt']) {
      const card = cardOf(fileName);
      assert.equal(
        card.findAllByProps({ className: 'childCardMeta' }).length,
        0
      );
      assert.equal(
        card.children.includes(0) || card.children.includes('0'),
        false
      );
    }
    // spaces-sized.md ignores whitespace-only description and falls back to file size
    const sizedMeta = cardOf('spaces-sized.md').findByProps({
      className: 'childCardMeta',
    });
    assert.equal(sizedMeta.children.join(''), '2 KB');
    act(() => tree.unmount());
  } finally {
    globalThis.window = prevWindow;
  }
});

test('LargeModelDetail removes duplicate long prompt placeholders and links unique label IDs to multiline textbox editors', () => {
  const zhWorkflow = readFileSync(
    new URL('../src/locales/zh-ZH/workflow.ts', import.meta.url),
    'utf8'
  );
  const enWorkflow = readFileSync(
    new URL('../src/locales/en-En/workflow.ts', import.meta.url),
    'utf8'
  );
  const editorSource = readFileSync(
    new URL(
      '../src/components/workflow/ui/flow-template-editor.tsx',
      import.meta.url
    ),
    'utf8'
  );
  assert.equal(zhWorkflow.includes('大模型人设设置'), false);
  assert.equal(enWorkflow.includes('Large model persona setting'), false);
  assert.match(
    editorSource,
    /contentEditable[\s\S]*role="textbox"[\s\S]*aria-multiline=\{true\}[\s\S]*aria-labelledby=\{ariaLabelledBy\}/
  );

  const nodeData = {
    nodeParam: {
      systemTemplate: 'Existing system prompt {{var1}}',
      template: '',
      respFormat: 0,
    },
    outputs: [],
  };
  const { LargeModelDetail } = loadTsModule(
    '../src/components/workflow/nodes/llm/index.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      '@/components/workflow/ui': {
        FlowSelect: () => null,
        FlowTemplateEditor: props =>
          React.createElement('template-editor', props),
        FLowCollapse: ({ label, content }) =>
          React.createElement('div', null, label, content),
      },
      uuid: { v4: () => 'u1' },
      '@/components/workflow/store/use-flows-manager': {
        __esModule: true,
        default: selector =>
          selector({
            canvasesDisabled: false,
            setPromptOptimizeModalInfo: () => {},
            getCurrentStore: () => storeSelector =>
              storeSelector({
                delayCheckNode: () => {},
                updateNodeRef: () => {},
              }),
          }),
      },
      '@/components/workflow/nodes/components/inputs': {
        __esModule: true,
        default: () => null,
      },
      '@/components/workflow/nodes/components/outputs': {
        __esModule: true,
        default: ({ children }) => React.createElement('div', null, children),
      },
      '@/components/workflow/nodes/components/exception-handling': {
        __esModule: true,
        default: () => null,
      },
      'react-i18next': {
        useTranslation: () => ({
          t: key =>
            ({
              'workflow.nodes.largeModelNode.prompt': '提示词',
              'workflow.nodes.largeModelNode.systemPrompt': '系统提示词',
              'workflow.nodes.largeModelNode.userPrompt': '用户提示词',
              'workflow.nodes.largeModelNode.outputFormat': '输出格式：',
              'common.output': '输出',
            })[key] || key,
        }),
      },
      '@/components/workflow/utils/reactflowUtils': {
        checkedNodeOutputData: () => true,
        generateOrUpdateObject: () => ({}),
      },
      '@/utils': { isJSON: () => false },
      '@/components/workflow/hooks/use-node-common': {
        useNodeCommon: () => ({
          currentNode: null,
          isThinkModel: false,
          handleChangeNodeParam: (updater, val) => updater(nodeData, val),
        }),
      },
      '@/components/workflow/nodes/node-common': {
        ModelSection: () => null,
      },
      '@/assets/imgs/workflow/prompt-optimization-icon.png': {
        __esModule: true,
        default: 'opt.png',
      },
    }
  );

  // Mount two instances with the same node id to ensure label IDs do not collide
  const tree = create(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(LargeModelDetail, { id: 'llm-1', data: nodeData }),
      React.createElement(LargeModelDetail, { id: 'llm-1', data: nodeData })
    )
  );
  const systemLabels = tree.root
    .findAllByType('span')
    .filter(node => node.children.join('') === '系统提示词');
  const userLabels = tree.root
    .findAllByType('span')
    .filter(node => node.children.join('') === '用户提示词');
  assert.equal(systemLabels.length, 2);
  assert.equal(userLabels.length, 2);
  const allLabelIds = [
    ...systemLabels.map(node => node.props.id),
    ...userLabels.map(node => node.props.id),
  ];
  assert.equal(allLabelIds.every(Boolean), true);
  assert.equal(new Set(allLabelIds).size, 4);

  const editors = tree.root.findAllByType('template-editor');
  assert.equal(editors.length, 4);
  assert.equal(editors[0].props.placeholder, undefined);
  assert.equal(editors[1].props.placeholder, undefined);
  assert.equal(editors[0].props.ariaLabelledBy, systemLabels[0].props.id);
  assert.equal(editors[1].props.ariaLabelledBy, userLabels[0].props.id);
  assert.equal(editors[2].props.ariaLabelledBy, systemLabels[1].props.id);
  assert.equal(editors[3].props.ariaLabelledBy, userLabels[1].props.id);
  assert.equal(editors[0].props.value, 'Existing system prompt {{var1}}');
  assert.equal(editors[1].props.value, '');
  act(() => {
    editors[1].props.onChange('Hello {{input}}');
  });
  assert.equal(nodeData.nodeParam.template, 'Hello {{input}}');
  tree.unmount();
});

test('ModelCard toggle calls registered enable/disable routes, guards rapid repeats, rolls back to last confirmed state, and ignores stale list updates', async () => {
  const modelTypesSource = readFileSync(
    new URL('../src/types/model.ts', import.meta.url),
    'utf8'
  );
  assert.match(
    modelTypesSource,
    /export type ModelToggleOption\s*=\s*'enable'\s*\|\s*'disable';/
  );

  const putUrls = [];
  let putBehavior = async () => undefined;
  const modelService = loadTsModule('../src/services/model.ts', {
    '@/utils/http': {
      __esModule: true,
      default: {
        put: async url => {
          putUrls.push(url);
          return await putBehavior(url);
        },
        get: async () => ({}),
        post: async () => ({}),
        delete: async () => ({}),
      },
    },
    axios: { CanceledError: Error },
  });

  let refreshCount = 0;
  const successToasts = [];
  const errorToasts = [];
  const ModelCard = loadTsModule(
    '../src/pages/model-management/components/model-card.tsx',
    {
      react: React,
      'react/jsx-runtime': jsx,
      '@/utils/http-error': { shouldShowRequestError: () => true },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      'react-router-dom': { useNavigate: () => () => {} },
      antd: {
        Switch: props => React.createElement('toggle-switch', props),
        Button: ({ children, ...props }) =>
          React.createElement('button', props, children),
        message: {
          success(msg) {
            successToasts.push(msg);
          },
          error(msg) {
            errorToasts.push(msg);
          },
        },
      },
      './modal-component': { DeleteModal: () => null, CreateModal: () => null },
      './status-tag': { __esModule: true, default: () => null },
      '@/services/model': modelService,
      '@/types/model': { LLMSource: { OFFICIAL: 1, CUSTOM: 2 } },
      './model-card.module.scss': { __esModule: true, default: {} },
      classnames: {
        __esModule: true,
        default: (...args) => args.filter(Boolean).join(' '),
      },
      '../utils/provider': { getModelProviderLabel: () => 'OpenAI' },
      '../utils/model-avatar': {
        defaultModelAvatar: 'default.svg',
        getModelAvatar: () => 'avatar.svg',
      },
    }
  ).default;

  const baseModel = {
    id: 42,
    modelId: 42,
    name: 'My Model',
    desc: '',
    llmSource: 2,
    enabled: true,
    operation: 'chat',
  };
  let tree;
  await act(async () => {
    tree = create(
      React.createElement(ModelCard, {
        model: baseModel,
        showShelfOnly: false,
        categoryTree: [],
        getModels: () => {
          refreshCount += 1;
        },
      })
    );
  });
  const toggle = () => tree.root.findByType('toggle-switch');
  assert.equal(toggle().props.checked, true);

  // 1. Disable in-flight blocks rapid duplicate submit, then succeeds (list refresh not returned yet)
  let resolveDisable;
  putBehavior = () =>
    new Promise(resolve => {
      resolveDisable = resolve;
    });
  act(() => {
    toggle().props.onChange(false, { stopPropagation() {} });
  });
  assert.equal(toggle().props.loading, true);
  assert.equal(toggle().props.disabled, true);
  act(() => {
    toggle().props.onChange(true, { stopPropagation() {} });
  });
  assert.equal(putUrls.length, 1);
  await act(async () => {
    resolveDisable();
  });
  assert.equal(toggle().props.checked, false);
  assert.equal(toggle().props.loading, false);
  assert.equal(refreshCount, 1);

  // 2. Immediately re-enable while model.enabled prop is still stale true, and the enable request fails ->
  // must roll back to latest confirmed state (false), NOT stale model.enabled (true)
  putBehavior = async () => {
    throw { message: 'enable failed' };
  };
  await act(async () => {
    toggle().props.onChange(true, { stopPropagation() {} });
  });
  assert.equal(toggle().props.checked, false);
  assert.deepEqual(errorToasts, ['enable failed']);
  assert.deepEqual(putUrls, [
    '/api/model/disable?modelId=42&llmSource=2',
    '/api/model/enable?modelId=42&llmSource=2',
  ]);

  // 3. Stale list refresh returning enabled: true must NOT overwrite confirmed false
  await act(async () => {
    tree.update(
      React.createElement(ModelCard, {
        model: { ...baseModel, enabled: true },
        showShelfOnly: false,
        categoryTree: [],
        getModels: () => {
          refreshCount += 1;
        },
      })
    );
  });
  assert.equal(toggle().props.checked, false);

  // 4. Fresh list refresh matching confirmed false clears pending guard, allowing subsequent external updates
  await act(async () => {
    tree.update(
      React.createElement(ModelCard, {
        model: { ...baseModel, enabled: false },
        showShelfOnly: false,
        categoryTree: [],
        getModels: () => {
          refreshCount += 1;
        },
      })
    );
  });
  assert.equal(toggle().props.checked, false);
  await act(async () => {
    tree.update(
      React.createElement(ModelCard, {
        model: { ...baseModel, enabled: true },
        showShelfOnly: false,
        categoryTree: [],
        getModels: () => {
          refreshCount += 1;
        },
      })
    );
  });
  assert.equal(toggle().props.checked, true);

  // 5. Card unmounts (e.g. filtered out by search) while toggle is in-flight ->
  // server success still notifies parent getModels(), while skipping unmounted card state/toast
  let resolveAfterUnmount;
  putBehavior = () =>
    new Promise(resolve => {
      resolveAfterUnmount = resolve;
    });
  const refreshBeforeUnmount = refreshCount;
  const successBeforeUnmount = successToasts.length;
  act(() => {
    toggle().props.onChange(false, { stopPropagation() {} });
  });
  act(() => tree.unmount());
  await act(async () => {
    resolveAfterUnmount();
  });
  assert.equal(refreshCount, refreshBeforeUnmount + 1);
  assert.equal(successToasts.length, successBeforeUnmount);
});
