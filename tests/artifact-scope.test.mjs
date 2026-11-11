// Scope frozen 2026-11-10: guard/orchestrator/artifacts + this test only.
// AGENTS.md SHA256: 8947209f4c861d03042cc2b57ad683dd9df7ef592e4d85aa7bdc2c08fc99c7a5
// Acceptance: explicit demo scopes produce host evidence and previews; defaults,
// broad scopes, internal paths and links stay excluded; claims never grant reads.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshot, diffSnapshots } from '../src/guard.mjs';
import * as artifacts from '../src/artifacts.mjs';
import { executeAll } from '../src/orchestrator.mjs';
import { ADAPTERS } from '../src/adapters/registry.mjs';
import { makeTask } from '../src/contract.mjs';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-artifact-scope-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const runId = 'scope-test';
  const put = (p, data) => {
    const file = path.join(cwd, p);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'object' && !Buffer.isBuffer(data) ? JSON.stringify(data) : data);
  };
  put(`runs/${runId}/meta.json`, { runId, cwd });
  const task = (id, evidence, allowedPaths = ['demo-workspace/out']) => {
    put(`runs/${runId}/tasks/${id}.task.json`, { id, cwd, allowedPaths });
    put(`runs/${runId}/tasks/${id}.result.json`, { evidence });
  };
  return { cwd, runId, put, task, describe: () => artifacts.describeArtifactAvailability(cwd, runId) };
}

for (const scope of ['demo-workspace/out/result.txt', 'demo-workspace/out']) {
  test(`explicit scope ${scope}: execution snapshots become readable host evidence`, async t => {
    const f = fixture(t);
    const existing = 'demo-workspace/out/existing.txt';
    f.put(existing, 'old');
    const id = `artifact-scope-${scope.includes('result') ? 'file' : 'dir'}`;
    const adapter = { id, run: async () => {
      f.put('demo-workspace/out/result.txt', 'new artifact');
      if (scope.endsWith('/out')) f.put(existing, 'updated');
      return { ok: true, text: JSON.stringify({ status: 'ok', summary: 'created', evidence: {
        changedFiles: ['demo-workspace/out/claim.txt'], observedChanges: ['forged.txt'],
      } }) };
    } };
    ADAPTERS.push(adapter);
    t.after(() => ADAPTERS.splice(ADAPTERS.indexOf(adapter), 1));
    const task = makeTask({ id: 't1', cwd: f.cwd, title: 'artifact scope', goal: 'Create a host observed demo artifact',
      acceptance: ['new artifact is previewable'], allowedPaths: [scope] });
    const results = await executeAll({ tasks: [task], adapter: id, concurrency: 1 });
    const result = results.get('t1').result;
    assert.equal(result.status, 'ok');
    const expected = scope.endsWith('/out') ? [existing, 'demo-workspace/out/result.txt'] : ['demo-workspace/out/result.txt'];
    assert.deepEqual(result.evidence.observedChanges, expected);
    f.task('t1', result.evidence, [scope]);
    assert.deepEqual(artifacts.listArtifacts(f.cwd, f.runId).map(x => x.path), expected);
    assert.equal(artifacts.readArtifact(f.cwd, f.runId, 'demo-workspace/out/result.txt').content, 'new artifact');
    assert.deepEqual(f.describe(), { status: 'available', reason: f.describe().reason, claimedCount: 1,
      observedCount: expected.length, availableCount: expected.length });
    assert.throws(() => artifacts.readArtifact(f.cwd, f.runId, 'demo-workspace/out/claim.txt'), { code: 'ARTIFACT_NOT_FOUND' });
  });
}

test('default/broad/glob scopes never enumerate ignored directories', t => {
  const f = fixture(t);
  f.put('demo-workspace/out/a.txt', 'hidden');
  f.put('node_modules/a.txt', 'hidden');
  f.put('src/a.txt', 'visible');
  const readDir = fs.readdirSync.bind(fs);
  const enumerated = [];
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    const rel = path.relative(f.cwd, dir).replace(/\\/g, '/');
    enumerated.push(rel);
    return readDir(dir, ...args);
  });
  for (const allowedPaths of [undefined, ['.'], ['*'], ['demo-workspace'], ['demo-workspace/*'], ['*/out'], ['node_modules/a.txt']]) {
    assert.deepEqual([...snapshot(f.cwd, { allowedPaths }).keys()], ['src/a.txt']);
  }
  assert.ok(enumerated.every(p => !/^(demo-workspace|node_modules|runs)(\/|$)/.test(p)));
});

test('explicit file snapshots do not enumerate siblings; narrow directory snapshots stay narrow', t => {
  const f = fixture(t);
  f.put('demo-workspace/out/a.txt', 'a');
  f.put('demo-workspace/other/b.txt', 'b');
  const readDir = fs.readdirSync.bind(fs);
  const enumerated = [];
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    const rel = path.relative(f.cwd, dir).replace(/\\/g, '/');
    enumerated.push(rel);
    return readDir(dir, ...args);
  });
  for (const scope of ['demo-workspace/out/a.txt', 'demo-workspace\\out\\']) {
    assert.deepEqual([...snapshot(f.cwd, { allowedPaths: [scope] }).keys()], ['demo-workspace/out/a.txt']);
  }
  assert.ok(enumerated.every(p => p !== 'demo-workspace' && !p.startsWith('demo-workspace/other')));
});

test('scoped snapshots capture creation, same-size modification and deletion', t => {
  const f = fixture(t), options = { allowedPaths: ['demo-workspace/out'] };
  f.put('demo-workspace/out/existing.txt', 'v1');
  f.put('demo-workspace/out/gone.txt', 'gone');
  const before = snapshot(f.cwd, options);
  f.put('demo-workspace/out/existing.txt', 'v2');
  f.put('demo-workspace/out/new.txt', 'new');
  fs.unlinkSync(path.join(f.cwd, 'demo-workspace/out/gone.txt'));
  assert.deepEqual(diffSnapshots(before, snapshot(f.cwd, options)), {
    added: ['demo-workspace/out/new.txt'], modified: ['demo-workspace/out/existing.txt'], removed: ['demo-workspace/out/gone.txt'],
  });
});

test('snapshots never read credential/internal paths even when explicitly requested', t => {
  const f = fixture(t);
  const secrets = ['.env', '.env.local', '.ssh/key', '.aws/credentials', '.codex/auth.json', '.agents/config',
    '.agis/state', 'runs/private.txt', '.dsh-private/key', 'node_modules/x', '.git/config'];
  for (const p of secrets) { f.put(p, 'private'); f.put(`demo-workspace/out/${p}`, 'private'); }
  f.put('demo-workspace/out/safe.txt', 'safe');
  const opened = [], open = fs.openSync.bind(fs);
  t.mock.method(fs, 'openSync', (file, ...args) => {
    opened.push(path.relative(f.cwd, file).replace(/\\/g, '/'));
    return open(file, ...args);
  });
  assert.deepEqual([...snapshot(f.cwd, { allowedPaths: ['.', 'demo-workspace/out', ...secrets.map(p => `demo-workspace/out/${p}`)] }).keys()],
    ['demo-workspace/out/safe.txt']);
  assert.deepEqual(opened, ['demo-workspace/out/safe.txt']);
});

test('unsafe scope spellings cannot expand ignored directories', t => {
  const f = fixture(t);
  f.put('demo-workspace/out/a.txt', 'a');
  for (const scope of ['../demo-workspace/out', '/demo-workspace/out', 'demo-workspace/out/../out',
    'demo-workspace/out:stream', 'demo-workspace/out.', 'demo-workspace/**', 'demo-workspace/out/*']) {
    assert.equal(snapshot(f.cwd, { allowedPaths: [scope] }).size, 0, scope);
  }
});

test('links/junctions in scope ancestors, scan entries and root are never followed', t => {
  const f = fixture(t);
  f.put('private/secret.txt', 'private');
  f.put('demo-workspace/out/safe.txt', 'safe');
  const link = (target, p) => fs.symlinkSync(path.join(f.cwd, target), path.join(f.cwd, p), process.platform === 'win32' ? 'junction' : 'dir');
  link('private', 'demo-workspace/link');
  link('private', 'demo-workspace/out/link');
  const followed = [], readDir = fs.readdirSync.bind(fs), open = fs.openSync.bind(fs);
  const watch = file => { if (String(file).replace(/\\/g, '/').includes('/link')) followed.push(file); };
  t.mock.method(fs, 'readdirSync', (dir, ...args) => { watch(dir); return readDir(dir, ...args); });
  t.mock.method(fs, 'openSync', (file, ...args) => { watch(file); return open(file, ...args); });
  const options = { allowedPaths: ['demo-workspace/link/secret.txt', 'demo-workspace/out'] };
  const keys = [...snapshot(f.cwd, options).keys()];
  assert.ok(keys.includes('demo-workspace/out/safe.txt'));
  assert.ok(keys.every(p => !p.includes('/link/')));
  assert.equal(snapshot(path.join(f.cwd, 'demo-workspace/link')).size, 0);
  assert.equal(snapshot(path.join(f.cwd, 'demo-workspace/link/child')).size, 0);
  assert.deepEqual(followed, []);
  f.task('t1', { observedChanges: ['demo-workspace/link/secret.txt'] }, ['demo-workspace/link']);
  assert.deepEqual(artifacts.listArtifacts(f.cwd, f.runId), []);
  assert.throws(() => artifacts.readArtifact(f.cwd, f.runId, 'demo-workspace/link/secret.txt'), { code: 'ARTIFACT_NOT_FOUND' });
});

test('historical claims return unobserved without opening or authorizing their files', t => {
  const f = fixture(t);
  f.put('demo-workspace/out/old.txt', 'historical');
  f.task('old', { changedFiles: ['demo-workspace/out/old.txt', 'demo-workspace/out/old.txt'] });
  const opened = [], open = fs.openSync.bind(fs);
  t.mock.method(fs, 'openSync', (file, ...args) => {
    opened.push(String(file));
    return open(file, ...args);
  });
  const summary = f.describe();
  assert.deepEqual(summary, { status: 'unobserved', reason: summary.reason, claimedCount: 1, observedCount: 0, availableCount: 0 });
  assert.match(summary.reason, /主机.*证据/);
  assert.deepEqual(artifacts.listArtifacts(f.cwd, f.runId), []);
  assert.throws(() => artifacts.readArtifact(f.cwd, f.runId, 'demo-workspace/out/old.txt'), { code: 'ARTIFACT_NOT_FOUND' });
  assert.ok(opened.every(p => !p.endsWith('old.txt')));
});

test('orchestrator refuses linked working directories before enumeration or adapter execution', async t => {
  const f = fixture(t);
  f.put('actual/child/a.txt', 'private');
  fs.symlinkSync(path.join(f.cwd, 'actual'), path.join(f.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const enumerated = [], readDir = fs.readdirSync.bind(fs);
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    enumerated.push(String(dir));
    return readDir(dir, ...args);
  });
  let calls = 0;
  const adapter = { id: 'artifact-linked-cwd', run: async () => {
    calls++;
    return { ok: true, text: '{"status":"ok","summary":"unsafe"}' };
  } };
  ADAPTERS.push(adapter);
  t.after(() => ADAPTERS.splice(ADAPTERS.indexOf(adapter), 1));
  for (const name of ['linked', 'linked/child']) {
    const task = makeTask({ id: 'linked', cwd: path.join(f.cwd, name), title: 'linked cwd',
      goal: 'Refuse linked working directory before any execution', acceptance: ['no access'], allowedPaths: ['.'] });
    const results = await executeAll({ tasks: [task], adapter: adapter.id, concurrency: 1 });
    assert.equal(results.get('linked').result.status, 'failed');
    assert.match(results.get('linked').result.boundaryError, /链接|联接/);
  }
  assert.equal(calls, 0);
  assert.deepEqual(enumerated, []);
});

test('availability counts claims without sharing permissions across tasks or trusting unsafe paths', t => {
  const f = fixture(t), p = 'demo-workspace/out/a.txt';
  f.put(p, 'unowned');
  f.task('owner', { changedFiles: [p], observedChanges: [] });
  f.task('other', { changedFiles: [p], observedChanges: [p, '.env'] }, ['different']);
  assert.deepEqual(f.describe(), { status: 'unavailable', reason: f.describe().reason, claimedCount: 1, observedCount: 2, availableCount: 0 });
  assert.deepEqual(artifacts.listArtifacts(f.cwd, f.runId), []);
  assert.throws(() => artifacts.readArtifact(f.cwd, f.runId, p), { code: 'ARTIFACT_NOT_FOUND' });
});

test('unreadable task evidence reports unavailable, not an empty successful inventory', t => {
  const f = fixture(t);
  f.task('broken', {});
  f.put(`runs/${f.runId}/tasks/broken.result.json`, '{');
  assert.equal(f.describe().status, 'unavailable');
  assert.deepEqual(artifacts.describeArtifactAvailability(f.cwd, '../invalid'), {
    status: 'unavailable', reason: '运行版本不存在或证据不可用。', claimedCount: 0, observedCount: 0, availableCount: 0,
  });
});

test('availability distinguishes no artifacts, unavailable versions and observed but unpreviewable files', t => {
  const f = fixture(t);
  f.task('empty', { changedFiles: [], observedChanges: [] });
  assert.equal(f.describe().status, 'no_artifacts');
  assert.deepEqual(artifacts.describeArtifactAvailability(f.cwd, 'missing'), {
    status: 'unavailable', reason: '运行版本不存在或证据不可用。', claimedCount: 0, observedCount: 0, availableCount: 0,
  });
  f.task('gone', { changedFiles: ['demo-workspace/out/gone.txt'], observedChanges: ['demo-workspace/out/gone.txt'] });
  assert.deepEqual(f.describe(), { status: 'unavailable', reason: f.describe().reason, claimedCount: 1, observedCount: 1, availableCount: 0 });
  assert.match(f.describe().reason, /不存在|预览/);
});
