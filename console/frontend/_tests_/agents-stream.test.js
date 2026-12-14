import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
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

test('retry preserves request identity only for the same session and ordered files', () => {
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
  assert.equal(
    resolveAgentRequest(pending, data, () => 'other').requestId,
    'first'
  );
  for (const change of [
    { sessionId: 's2' },
    { message: 'next' },
    { fileIds: ['b', 'a'] },
  ]) {
    assert.equal(
      resolveAgentRequest(pending, { ...data, ...change }, () => 'other')
        .requestId,
      'other'
    );
  }
  const saved = {
    ...initial(),
    id: 'server',
    files: [{ id: 'a' }, { id: 'b' }],
  };
  assert.equal(hasPersistedRequest([{ ...saved, id: 'old' }], pending), false);
  assert.equal(hasPersistedRequest([saved], pending), true);
  assert.equal(mergeStreamRun([initial(), saved], 'pending', saved).length, 1);
});

test('recovery actions distinguish unresolved tools and summary only', () => {
  const { recoveryNotice, regenerateAction } = load(
    'pages/agents/run-state.ts'
  );
  const { canSummarizeSuperRun, upsertSuperRun } = load(
    'pages/super-agents/run-state.ts'
  );
  const run = { ...initial(), recovery: 'uncertain', status: 'interrupted' };
  assert.match(recoveryNotice(run), /核对/);
  assert.equal(regenerateAction(run, false).label, '仅生成回答');
  assert.equal(canSummarizeSuperRun(run), false);
  const partial = {
    ...run,
    events: [{ type: 'error', data: { code: 'summary_failed' } }],
  };
  assert.equal(canSummarizeSuperRun(partial), true);
  assert.equal(canSummarizeSuperRun({ ...partial, status: 'running' }), false);
  assert.deepEqual(upsertSuperRun([run], partial), [partial]);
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
