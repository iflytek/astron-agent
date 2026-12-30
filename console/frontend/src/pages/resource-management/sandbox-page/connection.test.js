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
const { apiKeyForDomain, currentTestResult, isValidE2BDomain, needsFreshKey } =
  exports;

const MASK = '********';
const savedConfig = overrides => ({
  provider: 'e2b',
  apiKey: MASK,
  apiKeyMasked: true,
  domain: 'a.example.com',
  apiKeyDomain: 'a.example.com',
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

test('compares the effective endpoint with the one the key is bound to', () => {
  const saved = savedConfig();
  assert.equal(needsFreshKey(' A.Example.COM ', saved), false);
  assert.equal(needsFreshKey('a.example.com:8443', saved), true);
  assert.equal(needsFreshKey('', saved), true);
  const official = savedConfig({ domain: '', apiKeyDomain: 'e2b.app' });
  assert.equal(needsFreshKey('', official), false);
  assert.equal(needsFreshKey('e2b.app', official), false);
  assert.equal(needsFreshKey('', savedConfig({ apiKeyDomain: '' })), true);
  assert.equal(needsFreshKey('', savedConfig({ apiKeyMasked: false })), false);
});

test('asks for a key when only the deployment default changed', () => {
  const saved = savedConfig({
    domain: '',
    apiKeyDomain: 'e2b.app',
    defaultDomain: 'b.example.com',
  });
  assert.equal(needsFreshKey(saved.domain, saved), true);
  assert.equal(apiKeyForDomain(saved, saved), '');
  // Naming the endpoint of the key explicitly makes the key usable again.
  assert.equal(needsFreshKey('e2b.app', saved), false);
  assert.equal(apiKeyForDomain({ domain: 'e2b.app', apiKey: '' }, saved), MASK);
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
