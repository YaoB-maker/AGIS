import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { runManaged, spawnManaged } from '../src/process.mjs';
import { buildHermesInvocation, runHermesMain } from '../src/adapters/hermes.mjs';
import { runClaude } from '../src/adapters/claude.mjs';
import { runCodex } from '../src/adapters/codex.mjs';
import { runQoder } from '../src/adapters/qoder.mjs';
import { runDsh } from '../src/adapters/dsh.mjs';

import { createInvocationLimiter, withAgentBudget, invokeAgent, recordAgentProcess } from '../src/agent-budget.mjs';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const meta = { adapterId: 'native', purpose: 'execute', timeoutMs: 5000 };

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-agent-budget-'));
  t.after(() => {
    const resolved = path.resolve(cwd);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('agis-agent-budget-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return cwd;
}

// Only the OS process boundary is simulated; budget, adapters, parser and records stay real.
function fakeProcesses(t, handler) {
  const mock = t.mock.method(childProcess, 'spawn', (bin, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => handler({ bin, args, options, child, finish(code = 0, text = '') {
      child.stdout.end(text); child.stderr.end(); child.emit('close', code, null);
    } }));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}
const hermesResult = (ok = true) => JSON.stringify({ type: 'result', exit_code: ok ? 0 : 1, text: 'local evidence', error: ok ? null : 'local failure' }) + '\n';
function hermesOptions(cwd, extra = {}) {
  return { cwd, prompt: 'local test only', env: { AGIS_HERMES_ROOT: path.join(cwd, 'runtime'), AGIS_HERMES_PYTHON: 'fake-python', AGIS_HERMES_MODEL: 'frozen-model' }, ...extra };
}

// Missing admission/release, or an early slot release on active cancellation, breaks these tests.
test('limiter defaults to two active calls and drains FIFO across failures', async () => {
  const limiter = createInvocationLimiter();
  const gates = [deferred(), deferred(), deferred(), deferred()];
  const started = [];
  const calls = gates.map((gate, i) => limiter.run({}, async () => { started.push(i); await gate.promise; if (i === 1) throw new Error('worker failure'); return i; }));
  const failure = assert.rejects(calls[1], /worker failure/);
  await tick(); assert.deepEqual(started, [0, 1]); assert.equal(limiter.active(), 2);
  gates[1].resolve(); await failure; await tick(); assert.deepEqual(started, [0, 1, 2]);
  gates[0].resolve(); await calls[0]; await tick(); assert.deepEqual(started, [0, 1, 2, 3]);
  gates[2].resolve(); gates[3].resolve(); await Promise.all([calls[2], calls[3]]);
  assert.equal(limiter.active(), 0); limiter.close();
});

test('limiter rejects cancelled queue entries without starting them or releasing active work', async () => {
  const limiter = createInvocationLimiter({ limit: 1 }), gate = deferred(), controller = new AbortController();
  const first = limiter.run({ signal: controller.signal }, () => gate.promise);
  const queuedController = new AbortController(), reason = new Error('queued stop');
  let started = false;
  const queued = limiter.run({ signal: queuedController.signal }, () => { started = true; });
  const rejected = assert.rejects(queued, error => error === reason);
  queuedController.abort(reason); await rejected;
  controller.abort(); assert.equal(limiter.active(), 1);
  assert.equal(started, false);
  const already = AbortSignal.abort(reason);
  await assert.rejects(limiter.run({ signal: already }, () => assert.fail('pre-aborted work started')), error => error === reason);
  gate.resolve(); await first;
  assert.equal(await limiter.run({}, () => 7), 7); assert.equal(limiter.active(), 0); limiter.close();
});

test('limiter close rejects queued and future work while active work finishes', async () => {
  const limiter = createInvocationLimiter({ limit: 1 }), gate = deferred();
  const first = limiter.run({}, () => gate.promise);
  const queued = limiter.run({}, () => assert.fail('closed queue started'));
  const rejected = assert.rejects(queued, /closed/i);
  limiter.close(); limiter.close(); await rejected;
  await assert.rejects(limiter.run({}, () => 0), /closed/i);
  assert.equal(limiter.active(), 1); gate.resolve(5); assert.equal(await first, 5); assert.equal(limiter.active(), 0);
});

test('limiter validates capacity and releases after synchronous exceptions', async () => {
  for (const limit of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => createInvocationLimiter({ limit }), /limit/i);
  const limiter = createInvocationLimiter({ limit: 1 });
  await assert.rejects(limiter.run({}, () => { throw new Error('sync failure'); }), /sync failure/);
  assert.equal(limiter.active(), 0); assert.equal(await limiter.run({}, () => 3), 3); limiter.close();
});

test('invokeAgent without context returns work directly with no injected arguments', () => {
  const sentinel = {};
  assert.equal(invokeAgent(meta, (...args) => { assert.deepEqual(args, []); return sentinel; }), sentinel);
  const error = new Error('direct'); assert.throws(() => invokeAgent(meta, () => { throw error; }), e => e === error);
});

test('budget contexts isolate overlapping async jobs and restore after errors', async () => {
  const seen = [], gate = deferred();
  await Promise.all(['a', 'b'].map(id => withAgentBudget({ invoke: (m, work) => { seen.push([id, m.purpose]); return work(m); } }, async () => {
    if (id === 'a') await gate.promise; else gate.resolve();
    assert.equal(await invokeAgent({ ...meta, purpose: id }, () => id), id);
  })));
  assert.deepEqual(seen.sort(), [['a', 'a'], ['b', 'b']]);
  const error = Object.assign(new Error('budget denied'), { reason: 'calls_exhausted' });
  await assert.rejects(withAgentBudget({ invoke() { throw error; } }, async () => invokeAgent(meta, () => assert.fail('denied work ran'))), e => e === error);
  assert.equal(invokeAgent(meta, () => 'outside'), 'outside');
});

test('nested invocation is counted once and retains shortened controls', async () => {
  let calls = 0; const signal = new AbortController().signal;
  const result = await withAgentBudget({ invoke(m, work) { calls++; return work({ signal, timeoutMs: 25 }); } }, () =>
    invokeAgent(meta, () => invokeAgent({ ...meta, timeoutMs: 100 }, controls => { assert.equal(controls.signal, signal); assert.equal(controls.timeoutMs, 25); return 'nested'; })));
  assert.equal(result, 'nested'); assert.equal(calls, 1);
});

test('native managed calls preserve legacy results and allow non-agent opt-out', async () => {
  const legacy = await runManaged(process.execPath, ['-e', 'console.log("legacy")']);
  assert.equal(legacy.ok, true); assert.equal(legacy.text, 'legacy');
  const controller = new AbortController(); controller.abort();
  const cancelled = await runManaged('must-not-start', [], { signal: controller.signal });
  assert.equal(cancelled.cancelled, true); assert.equal(cancelled.raw, null);
  const calls = [];
  await withAgentBudget({ invoke: (m, work) => { calls.push(m); return work(m); } }, async () => {
    const result = await runManaged(process.execPath, ['-e', 'console.log("native")'], { adapterId: 'test-native', purpose: 'verify', timeoutMs: 5000 });
    assert.equal(result.ok, true); assert.equal(result.text, 'native');
    const utility = await runManaged(process.execPath, ['-e', 'console.log("preview/git utility")'], { agentCall: false });
    assert.equal(utility.ok, true);
    const child = spawnManaged(process.execPath, ['-e', ''], {}); await child.managedClose;
  });
  assert.equal(calls.length, 1); assert.equal(calls[0].adapterId, 'test-native'); assert.equal(calls[0].purpose, 'verify'); assert.equal(calls[0].timeoutMs, 5000);
});

test('all existing native adapter entries are metered without running their binaries', async t => {
  fakeProcesses(t, p => p.finish(0, '{"result":"local evidence"}\n'));
  const oldKey = process.env.DEEPSEEK_API_KEY; process.env.DEEPSEEK_API_KEY = 'local-placeholder';
  t.after(() => { if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = oldKey; });
  const seen = [];
  await withAgentBudget({ invoke: (m, work) => { seen.push(m); return work(m); } }, async () => {
    for (const run of [runClaude, runCodex, runQoder, runDsh]) {
      const result = await run({ prompt: 'local', bin: 'fake-native', timeoutMs: 3456 }); assert.equal(result.ok, true);
    }
  });
  assert.deepEqual(seen.map(m => m.adapterId), ['claude', 'codex', 'qoder', 'dsh']);
  assert.deepEqual(seen.map(m => m.timeoutMs), [3456, 3456, 3456, 3456]);
});

test('budget errors propagate unchanged before native or Hermes side effects', async t => {
  const cwd = workspace(t), error = Object.assign(new Error('exhausted'), { reason: 'max_calls' });
  fakeProcesses(t, () => assert.fail('denied process spawned'));
  await withAgentBudget({ invoke() { throw error; } }, async () => {
    await assert.rejects(runManaged('fake-native', [], { timeoutMs: 6000 }), e => e === error);
    await assert.rejects(runHermesMain(hermesOptions(cwd)), e => e === error);
  });
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('host can shorten native timeout and replace cancellation signal', async () => {
  const controller = new AbortController(); controller.abort();
  await withAgentBudget({ invoke: (m, work) => work({ signal: controller.signal, timeoutMs: 20 }) }, async () => {
    const result = await runManaged('must-not-start', [], { timeoutMs: 5000 }); assert.equal(result.cancelled, true);
  });
  await withAgentBudget({ invoke: (m, work) => work({ timeoutMs: 80 }) }, async () => {
    const result = await runManaged(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 5000 });
    assert.equal(result.timedOut, true); assert.ok(result.durationMs < 4000);
  });
});

test('Hermes meters the complete failed turn once and preserves env', async t => {
  const cwd = workspace(t), options = hermesOptions(cwd, { timeoutMs: 9000, purpose: 'reflect', projectIdentity: 'stable-project' });
  const seen = [], spawned = []; let settled;
  fakeProcesses(t, p => { spawned.push(p.options); p.finish(1, hermesResult(false)); });
  const result = await withAgentBudget({ invoke: async (m, work) => { seen.push(m); const result = await work({ timeoutMs: 35 }); settled = result; return result; } }, () => runHermesMain(options));
  assert.equal(result.ok, false); assert.equal(settled, result); assert.ok(result.learningVersionId);
  assert.equal(seen.length, 1); assert.equal(seen[0].adapterId, 'hermes'); assert.equal(seen[0].purpose, 'reflect'); assert.equal(seen[0].timeoutMs, 9000);
  assert.equal(spawned[0].env.AGIS_HERMES_INFERENCE_MODEL, 'frozen-model'); assert.equal(spawned[0].cwd, cwd);
});

test('stable project identity separates Hermes home from cwd with legacy default intact', () => {
  const env = { AGIS_HERMES_ROOT: path.join(os.tmpdir(), 'runtime-identity'), AGIS_HERMES_MODEL: 'snapshot' };
  const a = buildHermesInvocation({ cwd: '/source', env, projectIdentity: 'project-a' });
  const b = buildHermesInvocation({ cwd: '/workspace', env, projectIdentity: 'project-a' });
  const c = buildHermesInvocation({ cwd: '/workspace', env, projectIdentity: 'project-b' });
  assert.equal(a.home, b.home); assert.notEqual(a.home, c.home);
  assert.notEqual(buildHermesInvocation({ cwd: '/source', env }).home, buildHermesInvocation({ cwd: '/workspace', env }).home);
  assert.equal(a.env.AGIS_HERMES_INFERENCE_MODEL, 'snapshot');
});

test('native and Hermes calls in separate contexts share the global two-call limiter', async t => {
  const cwd = workspace(t), limiter = createInvocationLimiter(), processes = [];
  fakeProcesses(t, p => { processes.push(p); });
  let counted = 0;
  const invoke = (m, work) => limiter.run({ signal: m.signal }, async () => { counted++; return work(m); });
  const calls = [
    withAgentBudget({ invoke }, () => runManaged('fake-native', [], { timeoutMs: 9000 })),
    withAgentBudget({ invoke }, () => runHermesMain(hermesOptions(cwd, { timeoutMs: 9000 }))),
    withAgentBudget({ invoke }, () => runManaged('fake-native', [], { timeoutMs: 9000 })),
  ];
  await tick(); assert.equal(processes.length, 2); assert.equal(limiter.active(), 2); assert.equal(counted, 2);
  processes[0].finish(0, 'native'); await calls[0]; await tick();
  assert.equal(processes.length, 3); assert.equal(limiter.active(), 2);
  processes[1].finish(0, hermesResult()); processes[2].finish(0, 'native');
  const results = await Promise.all(calls); assert.ok(results.every(r => r.ok)); assert.equal(counted, 3); assert.equal(limiter.active(), 0); limiter.close();
});

test('queued Hermes cancellation does not spawn or consume a call', async t => {
  const cwd = workspace(t), limiter = createInvocationLimiter({ limit: 1 }), gate = deferred();
  const first = limiter.run({}, () => gate.promise), controller = new AbortController();
  let counted = 0;
  fakeProcesses(t, () => assert.fail('cancelled Hermes spawned'));
  const queued = withAgentBudget({ invoke: (m, work) => limiter.run({ signal: m.signal }, () => { counted++; return work(m); }) }, () => runHermesMain(hermesOptions(cwd, { signal: controller.signal })));
  const reason = new Error('stop queued Hermes'), rejected = assert.rejects(queued, e => e === reason);
  await tick(); controller.abort(reason); await rejected;
  assert.equal(counted, 0); assert.deepEqual(fs.readdirSync(cwd), []);
  gate.resolve(); await first; limiter.close();
});

test('host subsecond Hermes timeout is enforced by managed lifecycle', async t => {
  const cwd = workspace(t);
  fakeProcesses(t, p => { setTimeout(() => p.finish(0, hermesResult()), 100); });
  const result = await withAgentBudget({ invoke: (m, work) => work({ timeoutMs: 20 }) }, () => runHermesMain(hermesOptions(cwd, { timeoutMs: 9000 })));
  assert.equal(result.ok, false); assert.equal(result.timedOut, true);
});

test('native timeout alias cannot bypass a shorter host timeout', async t => {
  fakeProcesses(t, p => { setTimeout(() => p.finish(0, 'late'), 100); });
  let admitted;
  const result = await withAgentBudget({ invoke: (m, work) => { admitted = m; return work({ timeoutMs: 20 }); } }, () =>
    runManaged('fake-native', [], { timeoutMs: 7000, timeout: 8000 }));
  assert.equal(admitted.timeoutMs, 8000); assert.equal(result.timedOut, true);
});

test('native caller cancellation survives a distinct host signal', async t => {
  const caller = new AbortController(), host = new AbortController(); caller.abort();
  const result = await withAgentBudget({ invoke: (m, work) => work({ signal: host.signal }) }, () =>
    invokeAgent({ ...meta, signal: caller.signal }, controls => runManaged('must-not-start', [], controls)));
  assert.equal(result.cancelled, true);
});
test('native adapter identity survives custom Qoder permissions', async t => {
  fakeProcesses(t, p => p.finish(0, 'local'));
  let admitted;
  await withAgentBudget({ invoke: (m, work) => { admitted = m; return work(m); } }, () =>
    runQoder({ prompt: 'local', bin: 'fake-native', permissionMode: 'custom-mode' }));
  assert.equal(admitted.adapterId, 'qoder');
});

test('host timeout bounds native calls whose legacy timeout is disabled', async t => {
  fakeProcesses(t, p => { setTimeout(() => p.finish(0, 'late'), 100); });
  const result = await withAgentBudget({ invoke: (m, work) => work({ timeoutMs: 20 }) }, () =>
    runManaged('fake-native', [], { timeoutMs: 0 }));
  assert.equal(result.timedOut, true);
});

test('nested budget controls never widen the caller timeout', async () => {
  await withAgentBudget({ invoke: (m, work) => work({ timeoutMs: 9000 }) }, () =>
    invokeAgent({ ...meta, timeoutMs: 20 }, controls => { assert.equal(controls.timeoutMs, 20); }));
});

test('recordAgentProcess uses the current optional observer without invoking or leaking context', async () => {
  const seen = [], info = { pid: 31, startedAt: new Date().toISOString() };
  assert.equal(recordAgentProcess(info), undefined);
  await withAgentBudget({ invoke: () => assert.fail('evidence counted as invocation'), onProcess: entry => seen.push(entry) }, async () => {
    await tick(); recordAgentProcess(info);
  });
  recordAgentProcess({ pid: 32, closed: true }); assert.deepEqual(seen, [info]);
});

test('native spawn and close record process evidence once and do not count taskkill', async () => {
  const seen = []; let count = 0;
  const result = await withAgentBudget({
    invoke: (m, work) => { count++; return work(m); },
    onProcess: info => seen.push(info),
  }, () => runManaged(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 80 }));
  assert.equal(result.timedOut, true); assert.equal(count, 1); assert.equal(seen.length, 2);
  assert.ok(Number.isInteger(seen[0].pid) && seen[0].pid > 0);
  assert.equal(new Date(seen[0].startedAt).toISOString(), seen[0].startedAt);
  assert.deepEqual(seen[1], { pid: seen[0].pid, closed: true, treeExitConfirmed:result.raw.treeExitConfirmed, stopRequested:result.cancelled||result.timedOut });
});

test('failed spawn does not report a successful process identity', async () => {
  const seen = [];
  const result = await withAgentBudget({ invoke: (m, work) => work(m), onProcess: info => seen.push(info) }, () =>
    runManaged('agis-no-process-budget-evidence-21987', []));
  assert.equal(result.ok, false); assert.deepEqual(seen, []);
});

test('Hermes spawn evidence belongs to its outer context without a second count', async t => {
  const cwd = workspace(t), seen = []; let count = 0;
  fakeProcesses(t, p => { p.child.pid = 31987; p.child.emit('spawn'); p.finish(0, hermesResult()); });
  const result = await withAgentBudget({ invoke: (m, work) => { count++; return work(m); }, onProcess: info => seen.push(info) }, () => runHermesMain(hermesOptions(cwd)));
  assert.equal(result.ok, true); assert.equal(count, 1); assert.equal(seen.length, 2);
  assert.equal(seen[0].pid, 31987); assert.ok(seen[0].startedAt); assert.deepEqual(seen[1], { pid: 31987, closed: true, treeExitConfirmed:false, stopRequested:false });
});

test('process evidence stays with concurrent owners through async invocation nesting', async () => {
  const owners = [[], []];
  await Promise.all(owners.map(seen => withAgentBudget({ invoke: (m, work) => work(m), onProcess: info => seen.push(info) }, () =>
    invokeAgent(meta, async () => { await tick(); return runManaged(process.execPath, ['-e', 'console.log("local")']); }))));
  for (const seen of owners) { assert.equal(seen.length, 2); assert.deepEqual(seen[1], { pid: seen[0].pid, closed: true, treeExitConfirmed:false, stopRequested:false }); }
  assert.notEqual(owners[0][0].pid, owners[1][0].pid);
});

test('Hermes stable identity accepts environment snapshot and explicit identity wins', () => {
  const env = { AGIS_HERMES_ROOT: path.join(os.tmpdir(), 'runtime-env-identity'), AGIS_PROJECT_IDENTITY: 'project-a' };
  const a = buildHermesInvocation({ cwd: '/one', env });
  const b = buildHermesInvocation({ cwd: '/two', env, projectIdentity: 'project-a' });
  assert.equal(a.home, b.home);
  assert.notEqual(a.home, buildHermesInvocation({ cwd: '/one', env, projectIdentity: 'project-b' }).home);
});

test('process observer failure reaches the host after actual close', async t => {
  const error = Object.assign(new Error('evidence storage failed'), { reason: 'process_record_failed' });
  let escaped = false, closed = false;
  fakeProcesses(t, p => {
    p.child.pid = 31988;
    try { p.child.emit('spawn'); } catch { escaped = true; }
    closed = true; p.finish(0, 'local');
  });
  await assert.rejects(withAgentBudget({
    invoke: (m, work) => work(m),
    onProcess: info => { if (info.startedAt) throw error; },
  }, () => runManaged('fake-native', [])), e => e === error);
  assert.equal(escaped, false); assert.equal(closed, true);
});
