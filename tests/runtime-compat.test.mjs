import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import {fileURLToPath} from 'node:url';

// Contract: AGENTS.md SHA256 8947209F4C861D03042CC2B57AD683DD9DF7EF592E4D85AA7BDC2C08FC99C7A5
// Scope: runtime-compat, adapter registry, this test, config/hermes-compat.json.
// Acceptance: local read-only metadata; no launch/update/payment/auto approval;
// native CLI configuration unknown; credential-safe configuration; preserve shared work.

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-compat-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const root = path.join(cwd, 'runtime');
  const python = path.join(root, 'hermes-agent/.venv/bin/python');
  const env = { AGIS_HERMES_ROOT: root, AGIS_HERMES_PYTHON: python, PATH: '' };
  function put(file, data) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  return { cwd, root, env, put };
}

test('missing local evidence remains unknown and never approves runtime', async t => {
  const { runtimeCompatibility } = await import('../src/runtime-compat.mjs');
  const f = fixture(t);
  const result = await runtimeCompatibility(f.cwd, f.env);
  assert.equal(result.status, 'unverified');
  assert.equal(result.detected.hermes, 'unknown');
  assert.equal(result.runtimeVerified, false);
  assert.equal(result.requiresManualTest, true);
  assert.ok(result.reason);
  assert.equal(fs.existsSync(f.root), false);
});

test('matching metadata describes historical baseline, not a real runtime pass', async t => {
  const { runtimeCompatibility } = await import('../src/runtime-compat.mjs');
  const f = fixture(t);
  f.put('hermes-agent/.venv/pyvenv.cfg', 'version = 3.14.1\n');
  f.put('hermes-agent/.venv/lib/python3.14/site-packages/hermes_agent-0.dist-info/METADATA', 'Name: hermes-agent\nVersion: 0.22.5+1606.ge82bf01\n');
  f.put('hermes-agent/.venv/lib/python3.14/site-packages/openai-2.dist-info/METADATA', 'Name: openai\nVersion: 2.8.1\n');
  const r = await runtimeCompatibility(f.cwd, f.env);
  assert.equal(r.status, 'verified_baseline');
  assert.equal(r.runtimeVerified, false);
  assert.equal(r.requiresManualTest, true);
  assert.equal(r.expected.hermes, 'v0.22.5+1606.ge82bf01');
  assert.equal(r.detected.sdk, '2.8.1');
});

test('Git HEAD mismatch and Python SDK drift cannot be auto approved', async t => {
  const { runtimeCompatibility } = await import('../src/runtime-compat.mjs');
  const f = fixture(t);
  f.put('hermes-agent/.git/HEAD', 'ref: refs/heads/main\n');
  f.put('hermes-agent/.git/packed-refs', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main\n');
  f.put('hermes-agent/.venv/pyvenv.cfg', 'version = 3.13.2\n');
  f.put('hermes-agent/.venv/lib/python3.13/site-packages/openai-1.dist-info/METADATA', 'Name: openai\nVersion: 1.9.0\n');
  const r = await runtimeCompatibility(f.cwd, f.env);
  assert.equal(r.status, 'mismatch');
  assert.equal(r.detected.commit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(r.components.python.status, 'mismatch');
  assert.equal(r.components.sdk.status, 'mismatch');
  assert.equal(r.requiresManualTest, true);
});

test('health is local only, native Codex is unknown, and configuration hides URL credentials', async t => {
  const { ADAPTERS, healthCheck } = await import('../src/adapters/registry.mjs');
  const f = fixture(t);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network forbidden'); };
  const originals = ADAPTERS.map(a => a.probe);
  ADAPTERS.forEach(a => { a.probe = () => { throw new Error('paid probe forbidden'); }; });
  t.after(() => { globalThis.fetch = originalFetch; ADAPTERS.forEach((a, i) => { a.probe = originals[i]; }); });
  fs.mkdirSync(path.join(f.cwd, '.agis'));
  fs.writeFileSync(path.join(f.cwd, '.agis/settings.json'), JSON.stringify({ baseUrl: 'https://user:password@example.com/v1?key=hidden#secret', model: 'chosen', apiKey: 'private-key' }));
  const rows = await healthCheck(f.cwd);
  const codex = rows.find(a => a.id === 'codex');
  assert.equal(codex.configuration.source, 'native_cli_unread');
  assert.equal(codex.configuration.model, 'unknown');
  assert.equal(codex.configuration.endpoint, 'unknown');
  assert.equal(codex.configuration.capabilities.scopeSwitch, false);
  const hermes = rows.find(a => a.id === 'hermes');
  assert.equal(hermes.configuration.model, 'chosen');
  assert.equal(hermes.configuration.endpoint, 'https://example.com/v1');
  for (const row of rows) assert.ok(row.configuration.capabilities);
  const encoded = JSON.stringify(rows.map(r => r.configuration));
  for (const secret of ['password', 'hidden', 'secret', 'private-key']) assert.ok(!encoded.includes(secret));
  assert.equal(fs.existsSync(path.join(f.cwd, '.agis/model-health.json')), false);
});

test('compatibility and health cannot spawn, connect, fetch, write or read native CLI credentials', async t => {
  const { runtimeCompatibility } = await import('../src/runtime-compat.mjs');
  const { healthCheck } = await import('../src/adapters/registry.mjs');
  const f = fixture(t);
  const calls = [];
  const forbid = name => (...args) => { calls.push(name); throw new Error(`forbidden ${name}`); };
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) t.mock.method(childProcess, name, forbid(name));
  t.mock.method(net, 'connect', forbid('connect'));
  t.mock.method(globalThis, 'fetch', forbid('fetch'));
  for (const name of ['writeFileSync', 'mkdirSync', 'renameSync']) t.mock.method(fs, name, forbid(name));
  const originalRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    // A managed checkout may itself live under .codex/worktrees; its bundled
    // compatibility baseline is source, not a native CLI credential file.
    const asset=new URL('../config/hermes-compat.json',import.meta.url);
    if(String(file)===String(asset)||path.resolve(String(file))===path.resolve(fileURLToPath(asset)))return originalRead.call(this,file,...args);
    if (/[\\/](?:\.codex|\.claude|\.qoder)[\\/]|(?:auth|credentials)\.json$/i.test(String(file))) return forbid('native credentials')();
    return originalRead.call(this, file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(runtimeCompatibility(f.cwd, f.env).status, 'unverified');
  assert.ok((await healthCheck(f.cwd)).length > 0);
  assert.deepEqual(calls, []);
});

test('matching Git revision alone or conflicting installed versions remain unverified', async t => {
  const { runtimeCompatibility } = await import('../src/runtime-compat.mjs');
  const f = fixture(t);
  f.put('hermes-agent/.git/HEAD', 'e82bf01aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n');
  f.put('hermes-agent/.venv/pyvenv.cfg', 'version = 3.14.1\n');
  f.put('hermes-agent/.venv/Lib/site-packages/openai-2.dist-info/METADATA', 'Name: openai\nVersion: 2.8.1\n');
  let r = runtimeCompatibility(f.cwd, f.env);
  assert.equal(r.components.commit.status, 'verified_baseline');
  assert.equal(r.status, 'unverified');
  f.put('hermes-agent/.venv/Lib/site-packages/openai-1.dist-info/METADATA', 'Name: openai\nVersion: 1.1.0\n');
  r = runtimeCompatibility(f.cwd, f.env);
  assert.equal(r.detected.sdk, 'unknown');
  assert.equal(r.status, 'unverified');
});
