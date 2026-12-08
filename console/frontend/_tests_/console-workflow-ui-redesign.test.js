import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import * as jsx from 'react/jsx-runtime';
import { create } from 'react-test-renderer';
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
