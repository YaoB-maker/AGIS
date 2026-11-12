import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Worker} from 'node:worker_threads';
import {policySnapshot} from '../src/policy.mjs';
import {readWorkspaceDispatchSettings, saveWorkspaceDispatchSettings, workspaceDispatchAuthorization} from '../src/workspace-dispatch-settings.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agis-workspace-settings-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const [cwd, workspace, other] = ['host', 'selected', 'other'].map(name => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    return dir;
  });
  const input = {workspace, revision: 0, allowedAdapters: ['codex'], allowedPaths: ['docs/new.txt'], maxCalls: 1};
  return {cwd, workspace, other, input};
}

test('workspace settings stay in the workbench, freeze a normalized host policy, and distinguish an explicit disable', t => {
  const {cwd, workspace, other, input} = fixture(t);
  const defaults = readWorkspaceDispatchSettings(cwd, workspace);
  assert.deepEqual(defaults, {workspace, revision: 0, allowedAdapters: [], allowedPaths: [],
    maxCalls: policySnapshot().limits.maxTasks, maxCallsLimit: policySnapshot().limits.maxTasks, availableAdapters: ['claude', 'codex']});
  assert.equal(workspaceDispatchAuthorization(cwd, workspace), null);
  const first = saveWorkspaceDispatchSettings(cwd, workspace, {...input, allowedPaths: ['docs\\new.txt']});
  assert.deepEqual(first, {...defaults, ...input, revision: 1});
  assert.deepEqual(readWorkspaceDispatchSettings(cwd, workspace), first);
  assert.deepEqual(fs.readdirSync(workspace), []);
  assert.deepEqual(fs.readdirSync(cwd), ['.agis']);
  const auth = workspaceDispatchAuthorization(cwd, workspace);
  assert.deepEqual(auth.allowedAdapters, first.allowedAdapters);
  assert.deepEqual(auth.allowedPaths, first.allowedPaths);
  assert.equal(auth.maxCalls, 1);
  assert.equal(auth.revision, 1);
  assert.match(auth.policyHash, /^[a-f0-9]{64}$/);
  assert.equal(auth.verificationPolicy, 'session');
  assert.deepEqual(workspaceDispatchAuthorization(cwd, workspace), auth);
  assert.equal(workspaceDispatchAuthorization(cwd, other), null);
  if (process.platform === 'win32') assert.deepEqual(workspaceDispatchAuthorization(cwd, workspace.toUpperCase()), auth);
  saveWorkspaceDispatchSettings(cwd, workspace, {...input, revision: 1, allowedAdapters: [], allowedPaths: []});
  const disabled = workspaceDispatchAuthorization(cwd, workspace);
  assert.equal(disabled.id, auth.id);
  assert.equal(disabled.revision, 2);
  assert.deepEqual(disabled.allowedAdapters, []);
  assert.notEqual(disabled.policyHash, auth.policyHash);
});

test('invalid settings cannot grant an unsupported worker, unsafe scope, extra call, or a different workspace', t => {
  const {cwd, workspace, other, input} = fixture(t);
  const rejected = [
    {allowedAdapters: ['qoder']}, {allowedAdapters: ['codex', 'codex']}, {allowedPaths: []}, {allowedPaths: ['src', 'src/']},
    {maxCalls: 0}, {maxCalls: policySnapshot().limits.maxTasks + 1}, {maxCalls: '1'}, {verificationPolicy: 'identity'},
    ...['../outside', 'C:/outside', '.git/config', 'doc/.env.local', 'runs/output', '.agis/private', 'NUL.txt', '*.js', ' .git'].map(scope => ({allowedPaths: [scope]})),
  ];
  for (const patch of rejected) {
    assert.throws(() => saveWorkspaceDispatchSettings(cwd, workspace, {...input, ...patch}), {statusCode: 400}, JSON.stringify(patch));
  }
  assert.throws(() => saveWorkspaceDispatchSettings(cwd, workspace, {...input, workspace: other}), {statusCode: 409});
  assert.equal(readWorkspaceDispatchSettings(cwd, workspace).revision, 0);
});

test('rejects linked task paths and linked workbench state without writing through either link', t => {
  const {cwd, workspace, other, input} = fixture(t);
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(other, path.join(workspace, 'docs'), linkKind);
  assert.throws(() => saveWorkspaceDispatchSettings(cwd, workspace, input), {statusCode: 400});
  fs.symlinkSync(other, path.join(cwd, '.agis'), linkKind);
  assert.throws(() => saveWorkspaceDispatchSettings(cwd, workspace, {...input, allowedPaths: ['artifact.txt']}));
  assert.deepEqual(fs.readdirSync(other), []);
});

test('concurrent writers with the same expected revision publish exactly one complete configuration', async t => {
  const {cwd, workspace, input} = fixture(t);
  const moduleUrl = new URL('../src/workspace-dispatch-settings.mjs', import.meta.url).href;
  function write(allowedAdapters) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(`
        const {parentPort, workerData} = require('node:worker_threads');
        import(workerData.moduleUrl).then(({saveWorkspaceDispatchSettings}) => {
          const {cwd, workspace, input} = workerData;
          try { parentPort.postMessage(saveWorkspaceDispatchSettings(cwd, workspace, input)); }
          catch (error) { parentPort.postMessage({statusCode: error.statusCode, message: error.message}); }
        });
      `, {eval: true, workerData: {moduleUrl, cwd, workspace, input: {...input, allowedAdapters}}});
      worker.once('message', resolve);
      worker.once('error', reject);
    });
  }
  const results = await Promise.all([write(['codex']), write(['claude'])]);
  assert.equal(results.filter(r => r.statusCode === 409).length, 1);
  assert.deepEqual(results.find(r => r.revision === 1), readWorkspaceDispatchSettings(cwd, workspace));
});
