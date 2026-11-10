// Scope/acceptance frozen 2026-11-10: only artifacts.mjs + this test; no server/UI,
// commits, external source or paid models. AGENTS.md SHA256 at task start:
// 8947209f4c861d03042cc2b57ad683dd9df7ef592e4d85aa7bdc2c08fc99c7a5
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listArtifacts, readArtifact } from '../src/artifacts.mjs';
import { snapshot, checkBoundary } from '../src/guard.mjs';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-artifacts-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const runId = '2026-11-10-test';
  const put = (name, value) => {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value);
  };
  put(`runs/${runId}/meta.json`, { runId, cwd });
  const task = (id, observedChanges, allowedPaths = ['out'], changedFiles = []) => {
    put(`runs/${runId}/tasks/${id}.task.json`, { id, cwd, allowedPaths });
    put(`runs/${runId}/tasks/${id}.result.json`, { evidence: { observedChanges, changedFiles } });
  };
  return { cwd, runId, put, task, list: () => listArtifacts(cwd, runId), read: p => readArtifact(cwd, runId, p) };
}

test('only host-observed AND allowed paths qualify; executor claims grant no access', t => {
  const f = fixture(t);
  for (const p of ['out/yes.txt', 'out/claim.txt', 'other/no.txt', 'out/unrecorded.txt']) f.put(p, p);
  f.task('t1', ['out/yes.txt', 'other/no.txt'], ['out'], ['out/claim.txt']);
  assert.deepEqual(f.list().map(a => a.path), ['out/yes.txt']);
  const item = f.list()[0];
  assert.deepEqual(Object.keys(item).sort(), ['path', 'kind', 'size', 'verification', 'taskId', 'available', 'reason'].sort());
  assert.equal(item.verification, 'host-observed-current');
  assert.equal(item.taskId, 't1');
  assert.match(item.reason, /当前内容.*非历史快照/);
  for (const p of ['out/claim.txt', 'out/unrecorded.txt', 'other/no.txt']) assert.throws(() => f.read(p), { code: 'ARTIFACT_NOT_FOUND' });
});

test('missing host evidence never falls back to changedFiles or another task scope', t => {
  const f = fixture(t);
  f.put('out/a.txt', 'a');
  f.task('claim', undefined, ['out'], ['out/a.txt']);
  f.task('wrong-scope', ['out/a.txt'], ['other']);
  assert.deepEqual(f.list(), []);
});

test('normalizes Windows separators, deduplicates evidence and supports strict prefix/glob scope', t => {
  const f = fixture(t);
  f.put('out/a.txt', 'a'); f.put('output/b.txt', 'b'); f.put('out/deep/c.txt', 'c');
  f.task('t1', ['out\\a.txt', 'out/a.txt', 'output/b.txt', 'out/deep/c.txt'], ['out/*.txt']);
  assert.deepEqual(f.list().map(x => x.path), ['out/a.txt']);
  assert.equal(f.read('out\\a.txt').content, 'a');
});

test('rejects traversal, absolute/encoded/ADS/ambiguous Windows paths and unsafe run ids', t => {
  const f = fixture(t);
  f.put('out/a.txt', 'a'); f.task('t1', ['out/a.txt'], ['.']);
  for (const p of ['../out/a.txt', '/out/a.txt', 'C:\\out\\a.txt', '//host/share', 'out/../out/a.txt', './out/a.txt', 'out//a.txt', 'out/a.txt:secret', 'out/%2e%2e/a', 'out/a.txt.', 'out/a.txt ', 'out/CON', 'out/a\0.txt']) {
    assert.throws(() => f.read(p), { code: 'INVALID_PATH' }, p);
  }
  for (const id of ['..', '../x', '.', 'C:x', '%2e', 'a/b', 'a\\b', 'a.']) assert.throws(() => listArtifacts(f.cwd, id), { code: 'INVALID_RUN_ID' }, id);
});

test('excludes secrets and internal paths even under wildcard allowedPaths', t => {
  const f = fixture(t);
  const bad = ['.env', '.env.local', 'out/.ENV.production', '.git/config', '.agis/x', 'runs/x', 'node_modules/x', 'out/.git/config', '.ssh/id_rsa', '.aws/credentials'];
  for (const p of bad) f.put(p, 'secret');
  f.task('t1', bad, ['*']);
  assert.deepEqual(f.list(), []);
  for (const p of bad) assert.throws(() => f.read(p), { code: 'FORBIDDEN_PATH' });
});

test('HTML, SVG and script-like files are inert UTF-8 text; previews read current content', t => {
  const f = fixture(t);
  const files = ['out/a.html', 'out/a.svg', 'out/a.js'];
  for (const p of files) f.put(p, '<script>alert(1)</script>');
  f.task('t1', files);
  for (const p of files) assert.deepEqual(f.read(p), { kind: 'text', mime: 'text/plain; charset=utf-8', content: '<script>alert(1)</script>' });
  f.put(files[0], 'changed after run');
  assert.equal(f.read(files[0]).content, 'changed after run');
  assert.match(f.list()[0].reason, /当前内容.*非历史快照/);
});

test('256 KiB text boundary is inclusive; binary, invalid UTF-8 and oversized files are unavailable', t => {
  const f = fixture(t);
  f.put('out/exact.txt', 'a'.repeat(256 * 1024));
  f.put('out/large.txt', 'a'.repeat(256 * 1024 + 1));
  f.put('out/binary.dat', Buffer.from([0, 1, 2]));
  f.put('out/invalid.txt', Buffer.from([0xff, 0xfe]));
  f.task('t1', ['out/exact.txt', 'out/large.txt', 'out/binary.dat', 'out/invalid.txt']);
  assert.equal(f.read('out/exact.txt').content.length, 256 * 1024);
  const rows = new Map(f.list().map(x => [x.path, x]));
  assert.equal(rows.get('out/large.txt').size, 256 * 1024 + 1);
  assert.equal(rows.get('out/large.txt').available, false);
  assert.throws(() => f.read('out/large.txt'), { code: 'TOO_LARGE' });
  for (const p of ['out/binary.dat', 'out/invalid.txt']) {
    assert.equal(rows.get(p).available, false);
    assert.match(rows.get(p).reason, /不支持/);
    assert.throws(() => f.read(p), { code: 'UNSUPPORTED_BINARY' });
  }
});

test('raster images require matching signature and extension; 5 MiB limit is inclusive', t => {
  const f = fixture(t);
  const samples = [
    ['png', 'image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
    ['jpg', 'image/jpeg', Buffer.from([255, 216, 255, 224])],
    ['webp', 'image/webp', Buffer.from('RIFFxxxxWEBP')],
    ['gif', 'image/gif', Buffer.from('GIF89a')],
  ];
  for (const [ext, mime, content] of samples) {
    f.put(`out/a.${ext}`, content);
    f.task(`t-${ext}`, [`out/a.${ext}`]);
    assert.deepEqual(f.read(`out/a.${ext}`), { kind: 'image', mime, content });
  }
  const large = Buffer.alloc(5 * 1024 * 1024); samples[0][2].copy(large);
  f.put('out/exact.png', large); f.put('out/large.png', Buffer.concat([large, Buffer.from([0])]));
  f.put('out/fake.png', '<html>hello</html>');
  f.task('limits', ['out/exact.png', 'out/large.png', 'out/fake.png']);
  assert.equal(f.read('out/exact.png').content.length, 5 * 1024 * 1024);
  assert.throws(() => f.read('out/large.png'), { code: 'TOO_LARGE' });
  assert.deepEqual(f.read('out/fake.png'), { kind: 'text', mime: 'text/plain; charset=utf-8', content: '<html>hello</html>' });
});

test('missing versions, deleted files and corrupt records fail gracefully', t => {
  const f = fixture(t);
  assert.deepEqual(listArtifacts(f.cwd, 'missing'), []);
  assert.throws(() => readArtifact(f.cwd, 'missing', 'out/a.txt'), { code: 'RUN_NOT_FOUND' });
  f.task('deleted', ['out/gone.txt']);
  f.put(`runs/${f.runId}/tasks/broken.task.json`, '{');
  assert.equal(f.list()[0].available, false);
  assert.match(f.list()[0].reason, /不存在/);
  assert.throws(() => f.read('out/gone.txt'), { code: 'FILE_NOT_FOUND' });
});

test('foreign task cwd and malformed permissions/evidence cannot authorize files', t => {
  const f = fixture(t);
  f.put('out/a.txt', 'a'); f.task('t1', ['out/a.txt']);
  f.put(`runs/${f.runId}/tasks/t1.task.json`, { id: 't1', cwd: path.dirname(f.cwd), allowedPaths: ['.'] });
  f.task('bad-scope', ['out/a.txt'], ['', '../out', '/out', 'out/..', 'out/**']);
  f.task('bad-evidence', [{ path: 'out/a.txt' }]);
  assert.deepEqual(f.list(), []);
});

test('symlinks/junctions cannot expose files or substitute run evidence', t => {
  const f = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-artifacts-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.mkdirSync(path.join(f.cwd, 'out'));
  fs.symlinkSync(outside, path.join(f.cwd, 'out/link'), process.platform === 'win32' ? 'junction' : 'dir');
  f.task('t1', ['out/link/secret.txt']);
  assert.deepEqual(f.list(), []);
  assert.throws(() => f.read('out/link/secret.txt'), { code: 'ARTIFACT_NOT_FOUND' });
  f.put('out/safe.txt', 'safe'); f.task('safe', ['out/safe.txt']);
  fs.renameSync(path.join(f.cwd, 'runs', f.runId), path.join(outside, 'run'));
  fs.symlinkSync(path.join(outside, 'run'), path.join(f.cwd, 'runs', f.runId), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(f.list(), []);
  assert.throws(() => f.read('out/safe.txt'), { code: 'RUN_NOT_FOUND' });
});

test('read rechecks evidence, permissions and size after listing', t => {
  const f = fixture(t);
  f.put('out/a.txt', 'safe'); f.task('t1', ['out/a.txt']);
  assert.equal(f.list()[0].available, true);
  f.put('out/a.txt', 'x'.repeat(256 * 1024 + 1));
  assert.throws(() => f.read('out/a.txt'), { code: 'TOO_LARGE' });
  f.put('out/a.txt', 'new'); f.task('t1', [], ['out'], ['out/a.txt']);
  assert.throws(() => f.read('out/a.txt'), { code: 'ARTIFACT_NOT_FOUND' });
});

test('consumes real guard evidence without treating it as independent acceptance', t => {
  const f = fixture(t);
  const before = snapshot(f.cwd);
  f.put('out/real.txt', 'observed'); f.put('other/outside.txt', 'outside');
  const boundary = checkBoundary(before, snapshot(f.cwd), ['out']);
  f.task('host', [...boundary.inside, ...boundary.outside]);
  f.put(`runs/${f.runId}/tasks/host.verify.json`, { pass: false });
  assert.deepEqual(f.list().map(a => a.path), ['out/real.txt']);
  assert.equal(f.list()[0].verification, 'host-observed-current');
  assert.equal(f.read('out/real.txt').content, 'observed');
});

test('replacement with a junction after listing is checked again during read', t => {
  const f = fixture(t);
  f.put('out/sub/a.txt', 'before'); f.put('private/a.txt', 'private');
  f.task('t1', ['out/sub/a.txt']);
  assert.equal(f.list()[0].available, true);
  fs.renameSync(path.join(f.cwd, 'out/sub'), path.join(f.cwd, 'out/old'));
  fs.symlinkSync(path.join(f.cwd, 'private'), path.join(f.cwd, 'out/sub'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.read('out/sub/a.txt'), { code: 'ARTIFACT_NOT_FOUND' });
  assert.deepEqual(f.list(), []);
});

test('scope is revalidated on read; duplicate tasks cannot borrow permissions', t => {
  const f = fixture(t);
  f.put('out/a.txt', 'a');
  f.task('a', ['out/a.txt'], ['other']); f.task('b', [], ['out']);
  assert.deepEqual(f.list(), []);
  f.task('c', ['out/a.txt'], ['out']);
  assert.equal(f.list()[0].taskId, 'c');
  f.put(`runs/${f.runId}/tasks/c.task.json`, { id: 'c', cwd: f.cwd, allowedPaths: ['other'] });
  assert.throws(() => f.read('out/a.txt'), { code: 'ARTIFACT_NOT_FOUND' });
});

test('missing or foreign run metadata and forged task identity cannot authorize files', t => {
  const f = fixture(t);
  f.put('out/a.txt', 'a'); f.task('t1', ['out/a.txt']);
  f.put(`runs/${f.runId}/tasks/t1.task.json`, { id: 'another-task', cwd: f.cwd, allowedPaths: ['.'] });
  assert.deepEqual(f.list(), []);
  f.task('t1', ['out/a.txt']);
  f.put(`runs/${f.runId}/meta.json`, { runId: f.runId, cwd: path.dirname(f.cwd) });
  assert.deepEqual(f.list(), []);
  assert.throws(() => f.read('out/a.txt'), { code: 'RUN_NOT_FOUND' });
  fs.unlinkSync(path.join(f.cwd, 'runs', f.runId, 'meta.json'));
  assert.deepEqual(f.list(), []);
});

test('directories are unavailable and malformed evidence/scope entries are ignored', t => {
  const f = fixture(t);
  f.put('out/a.txt', 'a');
  f.task('t1', ['out', '../out/a.txt', '/out/a.txt', './out/a.txt', 'out//a.txt', 'out/a.txt:ads', null, 42], ['.']);
  f.task('bad', ['out/a.txt'], [null, 42, {}, '/out', '../out']);
  assert.equal(f.list().length, 1);
  assert.equal(f.list()[0].path, 'out');
  assert.equal(f.list()[0].available, false);
  assert.throws(() => f.read('out'), { code: 'NOT_A_FILE' });
});
