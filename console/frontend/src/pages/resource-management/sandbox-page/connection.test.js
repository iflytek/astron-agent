import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const compiled = ts.transpileModule(
  readFileSync(new URL('./connection.ts', import.meta.url), 'utf8'),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.CommonJS,
    },
  }
).outputText;
const exports = {};
new Function('exports', compiled)(exports);
const {
  apiKeyForDomain,
  currentTestResult,
  isEndpointChanged,
  isValidE2BDomain,
} = exports;

const MASK = '********';
const savedConfig = overrides => ({
  provider: 'e2b',
  apiKey: MASK,
  apiKeyMasked: true,
  domain: 'a.example.com',
  defaultDomain: '',
  ...overrides,
});

test('validates explicit ports at their boundaries', () => {
  for (const port of ['1', '65535']) {
    assert.equal(isValidE2BDomain(`sandbox.example.com:${port}`), true, port);
  }
  for (const port of ['', '0', '65536', 'port', '1:2']) {
    assert.equal(isValidE2BDomain(`sandbox.example.com:${port}`), false, port);
  }
});

test('compares effective endpoints, including the deployment default', () => {
  const saved = savedConfig();
  assert.equal(isEndpointChanged(' A.Example.COM ', saved), false);
  assert.equal(isEndpointChanged('a.example.com:8443', saved), true);
  assert.equal(isEndpointChanged('', saved), true);
  assert.equal(
    isEndpointChanged('e2b.app', savedConfig({ domain: '' })),
    false
  );
  const env = savedConfig({ domain: '', defaultDomain: 'env.example.com' });
  assert.equal(isEndpointChanged('env.example.com', env), false);
  assert.equal(isEndpointChanged('e2b.app', env), true);
});

test('clears the masked key for a new endpoint and keeps a fresh key', () => {
  const saved = savedConfig();
  const edit = (domain, apiKey) => apiKeyForDomain({ domain, apiKey }, saved);
  assert.equal(edit('b.example.com', MASK), '');
  assert.equal(edit('', MASK), '');
  assert.equal(edit('b.example.com', 'fresh'), 'fresh');
  assert.equal(edit('A.example.com', MASK), MASK);
  assert.equal(edit('a.example.com', ''), MASK);
});

test('drops the result of A once the form is edited to B', () => {
  const connection = { domain: 'a.example.com', apiKey: 'key-a' };
  const probe = { connection, result: { lastTestStatus: 'success' } };
  const blank = savedConfig({ apiKey: '', apiKeyMasked: false, domain: '' });
  const shown = values => currentTestResult('e2b', values, blank, probe);
  assert.equal(shown(connection), probe.result);
  assert.equal(shown({ ...connection, domain: 'b.example.com' }), null);
  assert.equal(shown({ ...connection, apiKey: 'key-b' }), null);
});

test('drops the saved result while the connection is edited', () => {
  const saved = savedConfig({ lastTestStatus: 'success' });
  const shown = values => currentTestResult('e2b', values, saved, null);
  assert.equal(shown({ domain: 'a.example.com', apiKey: MASK }), saved);
  assert.equal(shown({ domain: 'b.example.com', apiKey: '' }), null);
  assert.equal(shown({ domain: 'a.example.com', apiKey: 'key-b' }), null);
});

test('reopening a saved but untested B shows no earlier success', () => {
  const saved = savedConfig({ domain: 'b.example.com', lastTestStatus: null });
  const values = { domain: 'b.example.com', apiKey: MASK };
  const shown = currentTestResult('e2b', values, saved, null);
  assert.equal(shown.lastTestStatus, null);
});

test('docker results do not depend on the E2B connection fields', () => {
  const saved = savedConfig({ provider: 'docker' });
  const probe = { connection: {}, result: { lastTestStatus: 'success' } };
  const values = { domain: 'b.example.com', apiKey: '' };
  assert.equal(currentTestResult('docker', values, saved, null), saved);
  assert.equal(currentTestResult('docker', values, saved, probe), probe.result);
});
