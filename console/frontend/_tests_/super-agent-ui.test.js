import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const frontendRoot = fileURLToPath(new URL('..', import.meta.url));
const sourceRoot = path.join(frontendRoot, 'src');
const repoRoot = path.resolve(frontendRoot, '../..');
const modules = new Map();

function load(file, mocks = {}) {
  if (modules.has(file)) return modules.get(file);
  const exports = {};
  modules.set(file, exports);
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  new Function('require', 'exports', compiled)(id => {
    if (Object.hasOwn(mocks, id)) return mocks[id];
    if (id.endsWith('.svg')) {
      const target = id.startsWith('@/')
        ? path.join(sourceRoot, id.slice(2))
        : path.resolve(path.dirname(file), id);
      assert.ok(existsSync(target), `SVG asset must exist: ${id}`);
      return target;
    }
    if (id.endsWith('.scss')) {
      return new Proxy(
        {},
        {
          get: (_obj, key) => String(key),
        }
      );
    }
    if (id === '@/components/markdown-render') {
      return {
        __esModule: true,
        default: ({ content }) =>
          React.createElement('div', { 'data-markdown': 'true' }, content),
      };
    }
    if (!id.startsWith('.') && !id.startsWith('@/')) return require(id);
    const target = id.startsWith('@/')
      ? path.join(sourceRoot, id.slice(2))
      : path.resolve(path.dirname(file), id);
    if (existsSync(`${target}.ts`)) return load(`${target}.ts`);
    if (existsSync(`${target}.tsx`)) return load(`${target}.tsx`);
    if (existsSync(path.join(target, 'index.tsx')))
      return load(path.join(target, 'index.tsx'));
    return load(path.join(target, 'index.ts'));
  }, exports);
  return exports;
}

const superAgentSvgPath = path.join(
  sourceRoot,
  'components/resource-navigation/icons/builder/super-agent.svg'
);
const SuperAgentIcon = load(
  path.join(sourceRoot, 'components/super-agent-icon/index.tsx')
).default;
const SuperAgentAnswers = load(
  path.join(sourceRoot, 'components/super-agent-answers/index.tsx')
).default;
const { default: MemberExecutionPanel, summarizeMemberExecution } = load(
  path.join(
    sourceRoot,
    'pages/super-agents/components/member-execution-panel.tsx'
  )
);

test('redesigned Super Agent SVG icon exists and renders inside SuperAgentIcon', () => {
  assert.ok(existsSync(superAgentSvgPath), 'super-agent.svg must exist');
  const svg = readFileSync(superAgentSvgPath, 'utf8');
  assert.match(svg, /<svg\b[^>]*viewBox="0 0 24 24"/);
  assert.match(svg, /<title>Super Agent<\/title>/);

  const markup = renderToStaticMarkup(
    React.createElement(SuperAgentIcon, { size: 'md', variant: 'badge' })
  );
  assert.match(markup, /<img\b/);
  assert.match(markup, /super-agent\.svg/);
});

test('left sidebar navigation exposes Super Agent under build section', () => {
  const navSource = readFileSync(
    path.join(sourceRoot, 'components/resource-navigation/index.tsx'),
    'utf8'
  );
  assert.match(
    navSource,
    /import superAgent from '\.\/icons\/builder\/super-agent\.svg'/
  );
  assert.match(
    navSource,
    /link\('\/space\/super-agents', 'Super Agent', superAgent\)/
  );
});

test('gitignore keeps local Stitch intermediates out of git', () => {
  const gitignore = readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\.stitch\/$/m);
});

test('summarizeMemberExecution aggregates running, completed, and warning states', () => {
  const runningSummary = summarizeMemberExecution(
    [
      {
        taskId: 't1',
        agentId: 1,
        name: 'file',
        task: '查询新闻',
        reason: '负责新闻检索',
        status: 'completed',
      },
      {
        taskId: 't2',
        agentId: 2,
        name: 'ghg',
        task: '写入报告',
        reason: '负责写文件',
        status: 'running',
        dependsOn: ['t1'],
      },
    ],
    true
  );
  assert.deepEqual(runningSummary, {
    total: 2,
    completed: 1,
    running: 1,
    queued: 0,
    issues: 0,
    tone: 'running',
  });

  const warningSummary = summarizeMemberExecution(
    [
      {
        taskId: 't1',
        agentId: 1,
        name: 'file',
        task: '首次查询',
        reason: '',
        status: 'timeout',
      },
      {
        taskId: 't2',
        agentId: 1,
        name: 'file',
        task: '重试查询',
        reason: '',
        status: 'completed',
      },
    ],
    false
  );
  assert.equal(warningSummary.tone, 'warning');
  assert.equal(warningSummary.issues, 1);
  assert.equal(warningSummary.completed, 1);

  const interruptedSummary = summarizeMemberExecution(
    [
      {
        taskId: 't1',
        agentId: 1,
        name: 'file',
        task: '查询新闻',
        reason: '',
        status: 'running',
      },
      {
        taskId: 't2',
        agentId: 2,
        name: 'ghg',
        task: '写文件',
        reason: '',
        status: 'queued',
      },
    ],
    false
  );
  assert.equal(interruptedSummary.tone, 'warning');
  assert.equal(interruptedSummary.running, 1);
  assert.equal(interruptedSummary.queued, 1);
});

test('MemberExecutionPanel uses warning headline for ended runs with incomplete tasks and unique aria-controls per turn', () => {
  const sharedTask = {
    taskId: 'search',
    agentId: 10,
    name: 'file',
    task: '查询新闻',
    reason: '负责查询',
    status: 'running',
  };
  const members = new Map([[sharedTask.taskId, sharedTask]]);
  const markup = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(MemberExecutionPanel, {
        tasks: [sharedTask],
        members,
        activityMap: new Map(),
        active: false,
        progressText: '正在等待成员结果',
        defaultExpanded: true,
        openFiles: () => {},
      }),
      React.createElement(MemberExecutionPanel, {
        tasks: [sharedTask],
        members,
        activityMap: new Map(),
        active: false,
        progressText: '正在等待成员结果',
        defaultExpanded: true,
        openFiles: () => {},
      })
    )
  );
  assert.match(markup, /成员执行 · 0\/1 已完成/);
  assert.doesNotMatch(markup, /成员执行完成/);
  const controls = [...markup.matchAll(/aria-controls="([^"]+)"/g)].map(
    match => match[1]
  );
  const bodyIds = [...markup.matchAll(/<div id="([^"]+)"/g)].map(
    match => match[1]
  );
  assert.equal(controls.length, 2);
  assert.notEqual(controls[0], controls[1]);
  assert.deepEqual(bodyIds, controls);
});

test('dedicated Super Agent avatar asset exists for market and published chat', () => {
  const avatarPath = path.join(
    sourceRoot,
    'assets/imgs/avatars/super-agent-avatar.svg'
  );
  assert.ok(existsSync(avatarPath), 'super-agent-avatar.svg must exist');
  const svg = readFileSync(avatarPath, 'utf8');
  assert.match(svg, /viewBox="0 0 64 64"/);
});

test('MemberExecutionPanel renders structured timeline cards, tool counts, and status pills', () => {
  const tasks = [
    {
      taskId: 't1',
      agentId: 10,
      name: 'file',
      task: '查询今天热点新闻',
      reason: '擅长新闻检索',
      status: 'timeout',
    },
    {
      taskId: 't2',
      agentId: 11,
      name: 'ghg',
      task: '将热点新闻写入文件',
      reason: '擅长文件写入',
      status: 'completed',
      dependsOn: ['t1'],
      hasWorkspace: true,
    },
  ];
  const members = new Map(tasks.map(task => [task.taskId, task]));
  const activityMap = new Map([
    [
      't2',
      [
        { taskId: 't2', kind: 'tool', name: 'write_file' },
        { taskId: 't2', kind: 'result', content: '已写入热点新闻文件' },
      ],
    ],
  ]);

  const markup = renderToStaticMarkup(
    React.createElement(MemberExecutionPanel, {
      tasks,
      members,
      activityMap,
      active: false,
      progressText: '正在整理结果',
      openFiles: () => {},
    })
  );
  assert.match(markup, /成员执行 · 1\/2 已完成/);
  assert.match(markup, /全部展开/);
  assert.match(markup, /file/);
  assert.match(markup, /ghg/);
  assert.match(markup, /已超时/);
  assert.match(markup, /已完成/);
  assert.match(markup, /1 次工具/);
  assert.match(markup, /承接上游/);
});

test('SuperAgentAnswers separates phase replies from the final synthesized answer', () => {
  const markup = renderToStaticMarkup(
    React.createElement(SuperAgentAnswers, {
      messages: [
        { id: 'm1', content: '已完成第一项新闻检索' },
        { id: 'm2', content: '正在安排写入文件' },
      ],
      answer: '最终总结内容',
      isSending: false,
    })
  );
  assert.match(markup, /阶段答复/);
  assert.match(markup, /#1/);
  assert.match(markup, /#2/);
  assert.match(markup, /最终答复/);
  assert.match(markup, /最终总结内容/);
});

test('Super Agent inputs suppress harsh focus outline/glow across pages, modals, and drawers', () => {
  const scss = readFileSync(
    path.join(sourceRoot, 'pages/super-agents/workspace.module.scss'),
    'utf8'
  );
  assert.match(scss, /\.superScope,\s*\.superModal,\s*\.superDrawer/);
  assert.match(scss, /outline:\s*none\s*!important/);
  assert.match(scss, /box-shadow:\s*none\s*!important/);

  for (const rel of [
    'pages/super-agents/catalog.tsx',
    'pages/super-agents/workspace.tsx',
    'pages/super-agents/components/candidate-picker.tsx',
    'pages/super-agents/conversation.tsx',
  ]) {
    const src = readFileSync(path.join(sourceRoot, rel), 'utf8');
    assert.match(src, /superScope|superModal|superDrawer/, rel);
  }
});

test('SandboxFileBrowser wraps long file paths inside a div so names never overlap size column', () => {
  const browserSource = readFileSync(
    path.join(sourceRoot, 'components/sandbox-file-browser/index.tsx'),
    'utf8'
  );
  assert.match(
    browserSource,
    /<div\s+className="[^"]*whitespace-normal[^"]*break-all[^"]*"/
  );
  assert.match(browserSource, /className:\s*'tabular-nums whitespace-nowrap'/);
  const modifiedWidth = browserSource.match(
    /dataIndex:\s*'modifiedAt'[\s\S]*?width:\s*(\d+)/
  );
  assert.ok(modifiedWidth && Number(modifiedWidth[1]) >= 192);
});

test('Super Agent config and chat routes render full-screen outside global sidebar layout', () => {
  const routerSource = readFileSync(
    path.join(sourceRoot, 'router/index.tsx'),
    'utf8'
  );
  const agentListIndex = routerSource.indexOf("path: '/space/agent'");
  const agentChatIndex = routerSource.indexOf("path: '/space/bot/:id/chat'");
  const superWorkspaceIndex = routerSource.indexOf(
    "path: '/space/super-agents/:id/:mode'"
  );
  assert.ok(agentListIndex >= 0 && agentChatIndex > agentListIndex);
  assert.ok(
    superWorkspaceIndex > agentListIndex &&
      superWorkspaceIndex < agentChatIndex,
    'SuperAgentWorkspace route should sit at top level beside AgentWorkspace'
  );
  const betweenLayoutAndSuper = routerSource.slice(
    agentListIndex,
    superWorkspaceIndex
  );
  assert.match(
    betweenLayoutAndSuper,
    /\],\s*\},/,
    'Layout children array must close before /space/super-agents/:id/:mode'
  );
});

test('Super Agent config and composer omit cluttered redundant helper copy', () => {
  const configSource = readFileSync(
    path.join(sourceRoot, 'pages/super-agents/components/config-panel.tsx'),
    'utf8'
  );
  const convSource = readFileSync(
    path.join(sourceRoot, 'pages/super-agents/conversation.tsx'),
    'utf8'
  );
  assert.doesNotMatch(configSource, /留空使用默认值/);
  assert.doesNotMatch(configSource, /整轮时限包含路由和排队/);
  assert.doesNotMatch(convSource, /Enter 发送 · Shift \+ Enter 换行/);
  assert.doesNotMatch(convSource, /这里显示成员固定工作区中的文件/);
});

test('publishing switches the open Super Agent chat to the activated version and its capabilities', async () => {
  const record = {
    name: 'Studio',
    id: 7,
    description: '',
    modelId: 12,
    members: [],
    generationModels: { image: 10, speech: 11 },
    mediaCapabilities: { imageInput: 'unknown', audioInput: 'unknown' },
    currentVersionId: 21,
    currentGenerationOperations: ['image'],
    chatMediaCapabilities: {
      imageInput: 'supported',
      audioInput: 'unsupported',
    },
    ready: true,
    canPublish: true,
    canEdit: true,
    revision: 1,
  };
  const publishedChat = {
    currentGenerationOperations: ['speech'],
    chatMediaCapabilities: {
      imageInput: 'unsupported',
      audioInput: 'supported',
    },
  };
  let response = { approvalRequired: true };
  const PublishMenu = load(
    path.join(sourceRoot, 'components/publishing/editor-publish-menu.tsx'),
    {
      '@/utils/http': { post: async () => response },
      '@/store/space-store': () => null,
      '@/components/channels/wechat-binding': 'wechat',
      './api-call-guide': { ApiCallDialog: 'api-dialog' },
      antd: {
        Button: 'button',
        Dropdown: 'dropdown',
        Modal: 'modal',
        message: { success() {} },
      },
      '@ant-design/icons': { DownOutlined: 'i' },
    }
  ).default;
  const Workspace = load(
    path.join(sourceRoot, 'pages/super-agents/workspace.tsx'),
    {
      'react-router-dom': {
        useParams: () => ({ id: '7', mode: 'chat' }),
        useBlocker: () => ({}),
        Link: 'a',
      },
      '@/components/publishing/editor-publish-menu': PublishMenu,
      '@/components/super-agent-icon': 'super-icon',
      '@/store/space-store': () => ({}),
      '@/services/super-agents': { getSuperAgent: async () => record },
      './components/candidate-picker': 'picker',
      './components/config-panel': 'panel',
      './conversation': 'conversation',
      antd: { Spin: 'progress', Button: 'button' },
      '@ant-design/icons': { ArrowLeftOutlined: 'i', MessageOutlined: 'i' },
    }
  ).default;
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(Workspace));
  });
  const conversation = () => renderer.root.findByType('conversation');
  const publish = async () => {
    const market = renderer.root.findByType('dropdown').props.menu.items[0];
    await act(async () => market.onClick());
    await act(async () => renderer.root.findByType('modal').props.onOk());
  };
  const assertChat = (version, capabilities, operations) => {
    assert.ok(
      renderer.root
        .findAllByType('span')
        .some(span => span.children.join('') === `当前版本 #${version}`)
    );
    assert.deepEqual(conversation().props.mediaCapabilities, capabilities);
    assert.deepEqual(conversation().props.generationOperations, operations);
  };
  assertChat(21, record.chatMediaCapabilities, ['image']);
  await publish();
  assertChat(21, record.chatMediaCapabilities, ['image']);
  response = { approvalRequired: false, versionId: 22, publishedChat };
  await publish();
  assertChat(22, publishedChat.chatMediaCapabilities, ['speech']);
  await act(async () => renderer.unmount());
});
