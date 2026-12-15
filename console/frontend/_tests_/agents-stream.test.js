import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { act, create } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';

function load(path, deps = {}) {
  const source = readFileSync(
    new URL(`../src/${path}`, import.meta.url),
    'utf8'
  );
  const code = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exports = {};
  new Function('require', 'exports', code)(name => deps[name], exports);
  return exports;
}
const { reduceRun, interruptRun } = load('pages/agents/run-state.ts');
const initial = () => ({
  id: 'pending',
  question: 'hello',
  answer: '',
  reasoning: '',
  status: 'running',
  events: [],
});

test('retry preserves request identity only for the same session, ordered files, and regenerate target', () => {
  const { resolveAgentRequest, hasPersistedRequest, mergeStreamRun } = load(
    'pages/agents/run-state.ts'
  );
  const data = {
    sessionId: 's',
    message: 'hello',
    fileIds: ['a', 'b'],
    knownRunIds: ['old'],
  };
  const pending = resolveAgentRequest(null, data, () => 'first');
  assert.equal(pending.regenerateId, null);
  assert.equal(
    resolveAgentRequest(pending, data, () => 'other').requestId,
    'first'
  );
  for (const change of [
    { sessionId: 's2' },
    { message: 'next' },
    { fileIds: ['b', 'a'] },
    { regenerateId: 'run-1' },
  ]) {
    assert.equal(
      resolveAgentRequest(pending, { ...data, ...change }, () => 'other')
        .requestId,
      'other'
    );
  }
  const regen1 = resolveAgentRequest(
    pending,
    { ...data, regenerateId: 'run-1' },
    () => 'regen-req-1'
  );
  assert.equal(regen1.regenerateId, 'run-1');
  assert.equal(
    resolveAgentRequest(
      regen1,
      { ...data, regenerateId: 'run-1' },
      () => 'regen-req-dup'
    ).requestId,
    'regen-req-1'
  );
  assert.equal(
    resolveAgentRequest(
      regen1,
      { ...data, regenerateId: 'run-2' },
      () => 'regen-req-2'
    ).requestId,
    'regen-req-2'
  );
  assert.equal(
    resolveAgentRequest(regen1, data, () => 'orig-req').requestId,
    'orig-req'
  );
  const saved = {
    ...initial(),
    id: 'server',
    files: [{ id: 'a' }, { id: 'b' }],
  };
  assert.equal(hasPersistedRequest([{ ...saved, id: 'old' }], pending), false);
  assert.equal(
    hasPersistedRequest([{ ...saved, regenerateId: 'run-1' }], pending),
    false
  );
  assert.equal(hasPersistedRequest([saved], pending), true);
  assert.equal(hasPersistedRequest([saved], regen1), false);
  assert.equal(
    hasPersistedRequest(
      [{ ...saved, question: 'hello\n\nsteered', regenerateId: 'run-1' }],
      regen1
    ),
    true
  );
  assert.equal(
    hasPersistedRequest(
      [{ ...saved, id: 'old', regenerateId: 'run-1' }],
      regen1
    ),
    false
  );
  assert.equal(mergeStreamRun([initial(), saved], 'pending', saved).length, 1);
});

test('recovery actions allow safe answer recovery even with image or audio output files', () => {
  const { canRegenerateRun, recoveryNotice, regenerateAction } = load(
    'pages/agents/run-state.ts'
  );
  const { canSummarizeSuperRun, upsertSuperRun } = load(
    'pages/super-agents/run-state.ts'
  );
  const imageOutput = {
    id: 'img-1',
    name: 'out.png',
    direction: 'output',
    contentType: 'image/png',
  };
  const audioOutput = {
    id: 'aud-1',
    name: 'out.mp3',
    direction: 'output',
    contentType: 'audio/mpeg',
  };
  const normalImageRun = {
    ...initial(),
    status: 'completed',
    files: [imageOutput],
  };
  assert.equal(canRegenerateRun(normalImageRun), false);
  assert.equal(canRegenerateRun({ ...normalImageRun, files: [] }), true);
  assert.equal(
    canRegenerateRun({
      ...normalImageRun,
      status: 'interrupted',
      recovery: 'answer_only',
    }),
    true
  );
  assert.equal(
    canRegenerateRun({
      ...normalImageRun,
      status: 'interrupted',
      recovery: 'uncertain',
      files: [audioOutput],
    }),
    true
  );
  assert.equal(
    canRegenerateRun({
      ...normalImageRun,
      status: 'running',
      recovery: 'answer_only',
    }),
    false
  );
  const run = { ...initial(), recovery: 'uncertain', status: 'interrupted' };
  assert.match(recoveryNotice(run), /核对/);
  assert.equal(regenerateAction(run, false).label, '仅生成回答');
  assert.equal(
    regenerateAction({ ...run, recovery: 'answer_only' }, false).label,
    '基于已有结果重答'
  );
  assert.equal(canSummarizeSuperRun(run), false);
  const partial = {
    ...run,
    events: [{ type: 'error', data: { code: 'summary_failed' } }],
  };
  assert.equal(canSummarizeSuperRun(partial), true);
  assert.equal(canSummarizeSuperRun({ ...partial, status: 'running' }), false);
  assert.deepEqual(upsertSuperRun([run], partial), [partial]);
});

test('SessionMessages allows recovery regenerate with media outputs, sends scoped requestId, and never auto-resends', async () => {
  const runState = load('pages/agents/run-state.ts');
  const filesMod = load('pages/agents/files.ts');
  let history = [
    {
      id: 'run-media-normal',
      question: '画一张图',
      answer: '已生成图片',
      status: 'completed',
      createdAt: '2026-12-14T00:00:00Z',
      files: [
        {
          id: 'out-img-0',
          name: 'done.png',
          direction: 'output',
          contentType: 'image/png',
        },
      ],
    },
    {
      id: 'run-recovery-img',
      question: '生成并总结',
      answer: '',
      status: 'interrupted',
      recovery: 'answer_only',
      createdAt: '2026-12-14T00:01:00Z',
      files: [
        {
          id: 'in-1',
          name: 'doc.txt',
          direction: 'input',
          contentType: 'text/plain',
        },
        {
          id: 'out-img-1',
          name: 'chart.png',
          direction: 'output',
          contentType: 'image/png',
        },
      ],
    },
    {
      id: 'run-recovery-audio',
      question: '生成并总结',
      answer: '',
      status: 'interrupted',
      recovery: 'uncertain',
      createdAt: '2026-12-14T00:02:00Z',
      files: [
        {
          id: 'in-1',
          name: 'doc.txt',
          direction: 'input',
          contentType: 'text/plain',
        },
        {
          id: 'out-aud-1',
          name: 'voice.mp3',
          direction: 'output',
          contentType: 'audio/mpeg',
        },
      ],
    },
  ];
  let seq = 0;
  const streamCalls = [];
  let readHistory = async () => history;
  let stopRun = async () => undefined;
  let streamImpl = async () => {
    throw new Error('network lost');
  };
  const icon = name => () => React.createElement('i', { 'data-icon': name });
  const { SessionMessages } = load('pages/agents/conversation.tsx', {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'copy-to-clipboard': () => true,
    uuid: { v4: () => `uuid-${++seq}` },
    antd: {
      Alert: 'div',
      Button: ({ children, ...props }) =>
        React.createElement('button', props, children),
      Drawer: 'div',
      Modal: 'div',
      Skeleton: 'div',
    },
    '@ant-design/icons': {
      PaperClipOutlined: icon('clip'),
      DeleteOutlined: icon('del'),
      HistoryOutlined: icon('hist'),
      PlusOutlined: icon('plus'),
      UserOutlined: icon('user'),
      ReloadOutlined: icon('reload'),
      CopyOutlined: icon('copy'),
      CheckOutlined: icon('check'),
      LoadingOutlined: icon('load'),
    },
    '@/components/agent-media': {
      AgentMedia: () => React.createElement('span', null, 'media'),
      validateAttachments: () => undefined,
      attachmentSupport: () => ({ blocked: false, message: '' }),
    },
    '@/components/markdown-render': ({ content }) =>
      React.createElement('p', null, content),
    '@/assets/imgs/avatars/agent-chat-avatar.svg': 'avatar.svg',
    '@/assets/imgs/avatars/agent-debug-robot-icon.svg': 'debug.svg',
    '@/services/agents': {
      getAgentMessages: () => readHistory(),
      streamAgentRun: async (_id, _sid, payload, handlers, signal) => {
        streamCalls.push(payload);
        return streamImpl(payload, handlers, signal);
      },
      stopAgentRun: () => stopRun(),
      steerAgentRun: async () => undefined,
      uploadAgentFile: async () => undefined,
      createAgentSession: async () => undefined,
      deleteAgentSession: async () => undefined,
      listAgentSessions: async () => [],
    },
    './composer': props =>
      React.createElement('div', { 'data-composer': 'true', ...props }),
    './errors': { errorText: err => String(err?.message || err) },
    './files': filesMod,
    './run-state': runState,
  });

  let renderer;
  await act(async () => {
    renderer = create(
      React.createElement(SessionMessages, {
        agent: { id: 1, botName: 'Agent', botDesc: '' },
        session: {
          id: 'sess-1',
          agentId: 1,
          kind: 'chat',
          title: 't',
          updatedAt: '',
        },
        onChanged: () => undefined,
        onGuardChange: () => undefined,
        refreshRevision: 0,
        onRefreshStateChange: () => undefined,
      })
    );
  });

  const buttons = () => renderer.root.findAllByType('button');
  const findAction = label =>
    buttons().find(btn => btn.props['aria-label'] === label);

  // Normal image-output run without recovery keeps regenerate hidden; recovery runs with image/audio stay actionable.
  assert.equal(findAction('重新回答'), undefined);
  assert.ok(findAction('基于已有结果重答'));
  assert.ok(findAction('仅生成回答'));

  // 1) Unacknowledged regenerate failure: no auto-resend, manual retry reuses requestId.
  await act(async () => {
    await findAction('基于已有结果重答').props.onClick();
  });
  assert.equal(streamCalls.length, 1);
  assert.deepEqual(streamCalls[0], {
    message: '生成并总结',
    files: ['in-1'],
    requestId: 'uuid-1',
    regenerateId: 'run-recovery-img',
  });

  await act(async () => {
    await findAction('基于已有结果重答').props.onClick();
  });
  assert.equal(streamCalls.length, 2);
  assert.equal(streamCalls[1].requestId, 'uuid-1');
  assert.equal(streamCalls[1].regenerateId, 'run-recovery-img');

  // 2) Switching to a different regenerateId with identical message/files uses a new requestId.
  await act(async () => {
    await findAction('仅生成回答').props.onClick();
  });
  assert.equal(streamCalls.length, 3);
  assert.equal(streamCalls[2].requestId, 'uuid-2');
  assert.equal(streamCalls[2].regenerateId, 'run-recovery-audio');

  // 3) Sending an original message with the same text gets its own new requestId without regenerateId.
  const composer = () =>
    renderer.root.find(node => node.props['data-composer'] === 'true');
  await act(async () => {
    composer().props.onChange('生成并总结');
  });
  await act(async () => {
    await composer().props.onSend();
  });
  assert.equal(streamCalls.length, 4);
  assert.equal(streamCalls[3].requestId, 'uuid-3');
  assert.equal(streamCalls[3].regenerateId, undefined);

  // 4) Unacknowledged regenerate that server actually persisted: history reconcile clears retry without wiping draft.
  await act(async () => {
    composer().props.onChange('未发送草稿');
  });
  streamImpl = async () => {
    history = [
      ...history,
      {
        id: 'run-regen-persisted',
        question: '生成并总结',
        answer: '服务端已落盘恢复',
        status: 'completed',
        regenerateId: 'run-recovery-img',
        createdAt: '2026-12-14T00:02:30Z',
      },
    ];
    throw new Error('connection reset before run event');
  };
  await act(async () => {
    await findAction('基于已有结果重答').props.onClick();
  });
  assert.equal(streamCalls.length, 5);
  assert.equal(streamCalls[4].requestId, 'uuid-4');
  assert.equal(streamCalls[4].regenerateId, 'run-recovery-img');
  assert.equal(composer().props.value, '未发送草稿');

  // 5) Disconnect after run acknowledgement on regenerate: never auto-resends, next manual attempt gets fresh requestId.
  streamImpl = async (_payload, handlers) => {
    handlers.onRun({ id: 'run-regen-live', sessionId: 'sess-1' });
    throw new Error('stream dropped');
  };
  await act(async () => {
    await findAction('基于已有结果重答').props.onClick();
  });
  assert.equal(streamCalls.length, 6);
  assert.equal(streamCalls[5].requestId, 'uuid-5');
  assert.equal(streamCalls[5].regenerateId, 'run-recovery-img');

  // 6) Next manual regenerate after acknowledged disconnect gets a brand-new requestId.
  streamImpl = async (_payload, handlers) => {
    handlers.onRun({ id: 'run-regen-next', sessionId: 'sess-1' });
    handlers.onEnd({ id: 'run-regen-next', status: 'completed' });
  };
  await act(async () => {
    await findAction('基于已有结果重答').props.onClick();
  });
  assert.equal(streamCalls.length, 7);
  assert.equal(streamCalls[6].requestId, 'uuid-6');
  assert.equal(streamCalls[6].regenerateId, 'run-recovery-img');

  // The stream can end before the stop response. Its final GET then loses
  // to the stop poll, which cancels duplicate requests in the HTTP client.
  let finishStream;
  let finishStop;
  let cancelRead;
  let reads = 0;
  const stopped = {
    ...initial(),
    id: 'stop-race',
    status: 'cancelled',
    answer: '已保留的回答',
    createdAt: '2026-12-14T00:03:00Z',
  };
  streamImpl = async (_payload, handlers) => {
    handlers.onRun({ id: stopped.id, sessionId: 'sess-1' });
    await new Promise(resolve => {
      finishStream = resolve;
    });
    handlers.onEnd({ id: stopped.id, status: 'cancelled' });
  };
  stopRun = () => new Promise(resolve => (finishStop = resolve));
  readHistory = async () => {
    if (++reads === 1)
      return new Promise((_, reject) => {
        cancelRead = reject;
      });
    cancelRead(new Error('get&/agents/1/sessions/sess-1/messages&&&&'));
    return [...history, stopped];
  };
  await act(async () => composer().props.onSend());
  await act(async () => composer().props.onStop());
  await act(async () => finishStream());
  await act(async () => finishStop());
  assert.equal(reads, 2);
  assert.equal(composer().props.active, false);
  const rendered = renderer.root
    .findAll(node => typeof node.props.children === 'string')
    .map(node => node.props.children)
    .join(' ');
  assert.match(rendered, /已保留的回答/);
  assert.doesNotMatch(rendered, /get&\/agents/);

  await act(async () => {
    renderer.unmount();
  });
});

test('tool and retrieval failures preserve partial text and failed terminal status', () => {
  let run = reduceRun(initial(), {
    type: 'delta',
    data: { content: 'Partial ', reasoningContent: 'Thinking' },
  });
  run = reduceRun(run, {
    type: 'tool',
    data: {
      id: 'tool-1',
      function: { response: { code: 1, message: 'Tool unavailable' } },
    },
  });
  run = reduceRun(run, {
    type: 'knowledge',
    data: {
      references: [
        {
          source_id: 'doc',
          chunk: [{ chunk_context: 'Document\nRetrieved text' }],
        },
      ],
    },
  });
  run = reduceRun(run, {
    type: 'error',
    data: { message: 'Retrieval failed' },
  });
  run = reduceRun(run, {
    type: 'end',
    data: { id: 'run-1', status: 'failed' },
  });
  assert.equal(run.answer, 'Partial ');
  assert.equal(run.reasoning, 'Thinking');
  assert.equal(run.events.length, 3);
  assert.equal(run.status, 'failed');
});

test('disconnect preserves received output and cannot overwrite completed run', () => {
  const partial = reduceRun(initial(), {
    type: 'delta',
    data: { content: 'Retained' },
  });
  const interrupted = interruptRun(partial, 'Disconnected');
  assert.equal(interrupted.answer, 'Retained');
  assert.equal(interrupted.status, 'interrupted');
  const completed = reduceRun(partial, {
    type: 'end',
    data: { status: 'completed' },
  });
  assert.equal(interruptRun(completed, 'late error'), completed);
});

function streamHarness() {
  const scope = { spaceId: '5', spaceType: 'personal', enterpriseId: '' };
  let options;
  let resolve;
  const pending = new Promise(done => {
    resolve = done;
  });
  const api = load('services/agents.ts', {
    '@/utils/http': { getLanguageCode: () => 'zh' },
    '@/store/space-store': { getState: () => scope },
    '@/utils/sse-request': {
      fetchSseWithContext: async (_url, config) => {
        options = config;
        await pending;
      },
    },
  });
  return {
    api,
    scope,
    get options() {
      return options;
    },
    resolve,
  };
}

test('SSE validates HTTP response, disables retry and rejects missing terminal event', async () => {
  const harness = streamHarness();
  const result = harness.api.streamAgentRun(
    7,
    'session',
    { message: 'hello' },
    {},
    new AbortController().signal
  );
  const options = harness.options;
  await assert.rejects(
    options.onopen(new Response('{}', { status: 403 })),
    /403/
  );
  await assert.rejects(
    options.onopen(new Response('{}', { status: 200 })),
    /content type/
  );
  assert.doesNotThrow(() => options.onmessage({ event: '', data: '' }));
  assert.throws(() => options.onclose(), /before end/);
  assert.throws(() => options.onerror(new Error('network')), /network/);
  harness.scope.spaceId = 'different-space';
  assert.equal(options.getContext().spaceId, '5');
  options.onmessage({
    event: 'end',
    data: JSON.stringify({ id: 'r', status: 'cancelled' }),
  });
  assert.doesNotThrow(() => options.onclose());
  harness.resolve();
  await result;
});

test('legacy history attachments cannot be downloaded or automatically reused', () => {
  const { isFileAvailable, inputFiles, needsFileUpload } = load(
    'pages/agents/files.ts'
  );
  const legacy = {
    id: 'legacy-file-1',
    name: 'original.pdf',
    size: 42,
    legacy: true,
    available: false,
  };
  const upload = { id: 'uploaded-file', name: 'new.pdf', direction: 'input' };
  const output = { id: 'output-file', name: 'report.txt', direction: 'output' };
  assert.equal(isFileAvailable(legacy), false);
  assert.equal(
    isFileAvailable({ ...legacy, legacy: false, available: true }),
    false
  );
  assert.equal(isFileAvailable({ ...upload, available: false }), false);
  assert.equal(isFileAvailable(upload), true);
  assert.equal(needsFileUpload({ files: [legacy, output] }), true);
  assert.equal(needsFileUpload({ files: [upload, output] }), false);
  assert.deepEqual(inputFiles({ files: [upload, output] }), [upload]);
});

test('ordinary agent edits omit resource references and explicit MCP clearing sends an empty selection', () => {
  const { buildAgentResourceUpdate } = streamHarness().api;
  // Public selections cannot represent every legacy binding/version. Never write them back implicitly.
  const draft = {
    tools: [11],
    skills: [22],
    mcpServerIds: [],
    repoIds: [],
    configuredMcpCount: 2,
  };
  assert.deepEqual(buildAgentResourceUpdate(draft, {}), {});
  assert.deepEqual(buildAgentResourceUpdate(draft, { mcpServerIds: true }), {
    mcpServerIds: [],
  });
  assert.deepEqual(buildAgentResourceUpdate(draft, { tools: true }), {
    tools: [11],
  });
  assert.deepEqual(buildAgentResourceUpdate(draft, { skills: true }), {
    skills: [22],
  });
  assert.deepEqual(buildAgentResourceUpdate(draft, { repoIds: true }), {
    repoIds: [],
  });
  assert.deepEqual(
    buildAgentResourceUpdate(
      { ...draft, mcpServerIds: [33] },
      { mcpServerIds: true }
    ),
    { mcpServerIds: [33] }
  );
  // A successful save/reset or undo omits the field again, rather than repeatedly replacing bindings.
  assert.deepEqual(
    buildAgentResourceUpdate(draft, {
      tools: false,
      skills: false,
      mcpServerIds: false,
      repoIds: false,
    }),
    {}
  );
});

test('knowledge references show escaped source titles and actual excerpts equally live and from history', () => {
  const { EventDetails } = load('pages/agents/conversation.tsx', {
    react: React,
    'react/jsx-runtime': jsxRuntime,
  });
  const references = [
    {
      source_id: 'internal-document-id',
      chunk: [
        {
          chunk_context:
            '操作说明.pdf\nMCP支持自定义URL。\nSkill可访问授权文件。',
        },
        {
          chunk_context:
            '<img src=x onerror=alert(1)>\n<script>alert(2)</script> [原文](javascript:alert(3))',
        },
      ],
    },
  ];
  const live = reduceRun(initial(), {
    type: 'knowledge',
    data: { references },
  });
  const markup = renderToStaticMarkup(
    React.createElement(EventDetails, { events: live.events })
  );
  const history = JSON.parse(JSON.stringify(live.events));
  assert.equal(
    renderToStaticMarkup(
      React.createElement(EventDetails, { events: history })
    ),
    markup
  );
  assert.match(markup, /知识引用/);
  assert.match(markup, /操作说明.pdf/);
  assert.match(markup, /MCP支持自定义URL。\nSkill可访问授权文件。/);
  assert.match(markup, /&lt;img/);
  assert.match(markup, /&lt;script&gt;/);
  assert.doesNotMatch(
    markup,
    /internal-document-id|chunk_context|source_id|<pre|<img|<script|<a[ >]/i
  );
});

test('malformed stored knowledge references display an error rather than empty successful citations', () => {
  const { EventDetails } = load('pages/agents/conversation.tsx', {
    react: React,
    'react/jsx-runtime': jsxRuntime,
  });
  const markup = renderToStaticMarkup(
    React.createElement(EventDetails, {
      events: [
        {
          type: 'knowledge',
          data: { references: [{ source_id: 'doc', chunk: [{}] }] },
        },
      ],
    })
  );
  assert.match(markup, /role="alert"/);
  assert.match(markup, /知识引用格式无效/);
  assert.doesNotMatch(markup, /个片段|<details/);
});

function runEventsHarness() {
  const { RunEvents } = load('pages/agents/conversation.tsx', {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    '@/components/markdown-render': ({ content }) =>
      React.createElement('p', null, content),
    '@ant-design/icons': {
      UserOutlined: () => React.createElement('span'),
      LoadingOutlined: ({ spin }) =>
        React.createElement('span', { 'data-loading': String(spin) }),
    },
  });
  return (run, answer) =>
    renderToStaticMarkup(
      React.createElement(RunEvents, { run, agentName: '测试 Agent' }, answer)
    );
}

const toolEvent = () => ({
  type: 'tool',
  data: {
    index: 0,
    type: 'tool',
    reason: 'Internal tool-selection reasoning must stay hidden.',
    function: {
      name: 'run_command',
      arguments: JSON.stringify({ script: 'date +%Y-%m-%d' }),
      response: JSON.stringify({ output: '2026-11-17', exit_code: 0 }),
    },
  },
});

test('tool traces show real names and request/response with a spinner only while running', () => {
  const render = runEventsHarness();
  let run = reduceRun(initial(), toolEvent());
  const active = render(run);
  assert.equal(active.split('Thinking').length - 1, 1);
  assert.match(active, /<strong class="agent-sr-only">测试 Agent<\/strong>/);
  assert.match(active, /data-loading="true"/);
  assert.match(active, /run_command/);
  assert.match(active, /REQUEST/);
  assert.match(active, /RESPONSE/);
  assert.match(active, /date \+%Y-%m-%d/);
  assert.match(active, /2026-11-17/);
  assert.match(active, /exit_code/);
  assert.doesNotMatch(
    active,
    /Internal tool-selection|思考过程|生成中|正在回复/
  );
  assert.doesNotMatch(active, /<details[^>]*\bopen[\s>]|\d+(?:\.\d+)?s/);
  for (const status of ['completed', 'cancelled', 'failed', 'interrupted']) {
    run = reduceRun(run, { type: 'end', data: { status } });
    const terminal = render(run);
    assert.match(terminal, /Thinking/);
    assert.match(terminal, /run_command/);
    assert.doesNotMatch(terminal, /data-loading/);
  }
});

test('reasoning alone never creates a Thinking or waiting indicator', () => {
  const render = runEventsHarness();
  const run = reduceRun(initial(), {
    type: 'delta',
    data: { reasoningContent: 'This private reasoning must not appear.' },
  });
  assert.equal(render(run), '');
  assert.equal(render({ ...run, answer: '回答内容' }), '');
  for (const status of ['completed', 'cancelled', 'failed', 'interrupted']) {
    assert.equal(render({ ...run, status }), '');
  }
  const { hasVisibleRunOutput } = load('pages/agents/conversation.tsx', {
    react: React,
    'react/jsx-runtime': jsxRuntime,
  });
  assert.equal(hasVisibleRunOutput(run), false);
  assert.equal(hasVisibleRunOutput({ ...run, answer: '回答内容' }), true);
  assert.equal(hasVisibleRunOutput({ ...run, events: [toolEvent()] }), true);
  assert.equal(hasVisibleRunOutput({ ...run, status: 'cancelled' }), true);
});

test('run errors remain visible outside collapsed tool traces', () => {
  const render = runEventsHarness();
  const run = {
    ...initial(),
    status: 'failed',
    events: [
      toolEvent(),
      { type: 'error', data: { message: '工具服务暂时不可用' } },
    ],
  };
  const markup = render(run);
  const alertPosition = markup.indexOf('role="alert"');
  const detailsPosition = markup.indexOf('<details');
  assert.ok(alertPosition >= 0 && alertPosition < detailsPosition);
  assert.equal(markup.split('工具服务暂时不可用').length - 1, 1);
  assert.match(markup, /Thinking/);
  assert.doesNotMatch(markup, /data-loading/);
});

test('knowledge references stay independently accessible and do not trigger Thinking', () => {
  const render = runEventsHarness();
  const run = {
    ...initial(),
    reasoning: 'Do not display reasoning.',
    events: [
      {
        type: 'knowledge',
        data: {
          references: [
            {
              source_id: 'doc-1',
              chunk: [{ chunk_context: '使用指南.pdf\n这里是检索到的原文。' }],
            },
          ],
        },
      },
    ],
  };
  const knowledgeOnly = render(run);
  assert.match(knowledgeOnly, /知识引用/);
  assert.match(knowledgeOnly, /使用指南.pdf/);
  assert.match(knowledgeOnly, /这里是检索到的原文。/);
  assert.doesNotMatch(
    knowledgeOnly,
    /Thinking|agent-tool-trace|data-loading|Do not display/
  );
  const combined = render({ ...run, events: [toolEvent(), ...run.events] });
  // Knowledge is a sibling after the closed trace, rather than inside Thinking.
  const traceEnd = combined.indexOf('</details></div></details>');
  assert.ok(traceEnd >= 0);
  assert.ok(combined.indexOf('知识引用') > traceEnd);
});

test('legacy tool results remain readable without fabricated request data', () => {
  const render = runEventsHarness();
  const markup = render({
    ...initial(),
    status: 'completed',
    events: [
      {
        type: 'tool',
        data: { name: 'legacy_search', result: '<output>Found</output>' },
      },
    ],
  });
  assert.match(markup, /legacy_search/);
  assert.match(markup, /此记录未保存请求参数/);
  assert.match(markup, /&lt;output&gt;Found&lt;\/output&gt;/);
  assert.doesNotMatch(markup, /<output>|data-loading/);
});

test('steering messages sit between collapsible assistant traces and outside answer cards', () => {
  const render = runEventsHarness();
  const markup = render(
    {
      ...initial(),
      events: [
        toolEvent(),
        {
          type: 'steering',
          data: {
            id: 'first',
            message: '昨天的吧',
            previousAnswer: '最初的回答',
          },
        },
        { type: 'tool', data: { name: 'web_search' } },
        { type: 'steering', data: { id: 'second', message: '只保留三条' } },
      ],
      pendingSteering: [{ id: 'third', message: '加上来源' }],
    },
    React.createElement('p', null, '更新后的回答')
  );
  assert.equal(
    markup.match(/<strong class="agent-sr-only">测试 Agent<\/strong>/g)?.length,
    3
  );
  assert.equal(
    markup.match(
      /<details class="agent-tool-trace"><summary class="agent-run-progress">Thinking/g
    )?.length,
    2
  );
  assert.match(
    markup,
    /最初的回答<\/p><\/details><\/div><\/div><\/div><div class="agents-question-row agent-steering-message">/
  );
  assert.match(
    markup,
    /昨天的吧[\s\S]*web_search[\s\S]*只保留三条[\s\S]*更新后的回答[\s\S]*加上来源/
  );
  assert.match(
    markup,
    /更新后的回答<\/p><\/div><\/div><\/div><div class="agents-question-row agent-steering-message">/
  );
  assert.match(markup, /等待接收指令/);
});
