import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { createProjectManager } from '../src/projects.mjs';
import { createExecutionLeases } from '../src/execution-leases.mjs';
import { createInvocationLimiter, invokeAgent } from '../src/agent-budget.mjs';
import { handleProjectsApi } from '../src/web/projects-api.mjs';

// These are host recovery tests, not OS-reboot or model-acceptance tests.
// Every crash window is synthesized ONLY after closing the preceding manager.
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate, message) {
  const deadline = Date.now() + 3000;
  while (!predicate()) { assert.ok(Date.now() < deadline, message); await delay(5); }
}
async function flush() { await turn(); await turn(); }
function onAbort(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
}

function fixture(t, hooks = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-host-recovery-'));
  const cwd = path.join(temp, 'control'), workspaceHome = path.join(temp, 'workspaces');
  fs.mkdirSync(cwd);
  const stateHome = path.join(cwd, '.agis', 'projects');
  const registryFile = path.join(stateHome, 'registry.json');
  const lockFile = path.join(stateHome, 'service.lock');
  const events = [], previews = new Map(), managers = [];
  const clock = { ms: Date.UTC(2026, 10, 10) };
  let sequence = 0, current = null;
  const requestId = prefix => `${prefix}-${++sequence}`;
  const workspaceProvider = {
    validateProjectRoot: root => fs.realpathSync(root),
    createWorkspace({ sourceRoot, directory }) {
      fs.mkdirSync(directory, { recursive: true });
      const bytes = fs.readFileSync(path.join(sourceRoot, 'app.mjs'));
      fs.writeFileSync(path.join(directory, 'app.mjs'), bytes);
      return { root: directory, sourceRoot, head: 'fixture-head', baselineHash: hash(bytes), baseline: { 'app.mjs': { hash: hash(bytes) } } };
    },
    inspectWorkspace(workspace) {
      const contentHash = hash(fs.readFileSync(path.join(workspace.root, 'app.mjs')));
      return { hash: contentHash, changes: contentHash === workspace.baselineHash ? [] : [{ path: 'app.mjs', kind: 'modified', beforeHash: workspace.baselineHash, afterHash: contentHash }], conflicts: [] };
    },
    adoptWorkspace() { throw new Error('Recovery tests must never adopt'); },
  };
  const plan = input => ({
    stages: ['s1', 's2'].map((id, index) => ({ id, title: id, goal: `${input.goal.goal}，实现并验收${id}阶段`, acceptance: ['fixture stage contract'], allowedPaths: ['app.mjs'], adapterId: 'claude', dependsOn: index ? ['s1'] : [] })),
    preview: { entry: 'app.mjs', args: [] },
  });
  const meter = (phase, input, work) => invokeAgent({ adapterId: phase === 'plan' ? 'hermes' : 'claude', purpose: phase, signal: input.signal, timeoutMs: 5000 }, async controls => {
    events.push({ phase, goalId: input.goal.id, stageId: input.stage?.id });
    try { return await work({ ...input, signal: controls.signal }); }
    finally { clock.ms += 7; }
  });
  const runners = {
    runPlanner: input => meter('plan', input, hooks.plan || (async value => plan(value))),
    runStage: input => meter('stage', input, hooks.stage || (async ({ goal, stage }) => {
      fs.writeFileSync(path.join(goal.workspace.root, 'app.mjs'), stage.id);
      return { passed: true, runId: `fixture-${stage.id}` };
    })),
    runFinal: input => meter('final', input, hooks.final || (async () => ({ verdict: 'pass', reason: 'fixture final verdict' }))),
    runRecovery: input => meter('recovery', input, hooks.recovery || (async () => ({ verdict: 'pass', reason: 'fixture interrupted stage verified' }))),
  };
  const previewManager = {
    async start({ key }) {
      events.push({ phase: 'preview-start', key });
      const preview = { key, url: 'http://127.0.0.1:1', status: 'running', pid: null };
      previews.set(key, preview); return preview;
    },
    list: () => [...previews.values()],
    async stop(key) { previews.delete(key); },
    async close() { if (hooks.previewClose) await hooks.previewClose(); previews.clear(); },
  };
  function open(options = {}) {
    assert.equal(current, null, 'close the preceding manager before simulating restart');
    const limiter = createInvocationLimiter({ limit: 2 });
    const manager = createProjectManager({ cwd, workspaceHome, workspaceProvider, previewManager, ...runners, limiter, now: () => clock.ms, processAlive: hooks.processAlive || (() => false), ...options });
    managers.push(manager); current = manager;
    return manager;
  }
  async function close() { if (current) { await current.close(); current = null; } }
  const goalFile = (pid, gid) => path.join(stateHome, pid, 'goals', `${gid}.json`);
  function patchGoal(pid, gid, modify) {
    assert.equal(current, null, 'crash-state edits require a fully closed manager');
    const file = goalFile(pid, gid), value = JSON.parse(fs.readFileSync(file, 'utf8'));
    modify(value); fs.writeFileSync(file, JSON.stringify(value)); return value;
  }
  function project(manager) {
    const root = path.join(temp, requestId('source')); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'app.mjs'), 'baseline'); fs.writeFileSync(path.join(root, 'AGENTS.md'), 'fixture project rules v1');
    fs.mkdirSync(path.join(root, '.agis'));
    fs.writeFileSync(path.join(root, '.agis', 'settings.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:9/v1', model: 'fixture-v1', apiKey: '' }));
    return manager.register({ root, name: '恢复演练项目', requestId: requestId('project') });
  }
  function goal(manager, p, budget = { maxCalls: 10, maxActiveMs: 10000 }) {
    return manager.createGoal(p.id, { requestId: requestId('goal'), goal: '完成两个阶段并核查完整交付的本机演练程序', acceptance: ['fixture complete goal contract'], allowedPaths: ['app.mjs'], adapters: ['claude'], budget });
  }
  async function approved(manager, p, budget) {
    const g = goal(manager, p, budget);
    await manager.plan(p.id, g.id, { revision: g.revision, requestId: requestId('plan') });
    const planned = manager.getGoal(p.id, g.id);
    assert.equal(planned.status, 'planned', 'fixture planning must succeed before recovery assertions');
    return manager.approve(p.id, g.id, { revision: planned.revision, requestId: requestId('approve') });
  }
  t.after(async () => {
    try { await close(); await Promise.all(managers.map(manager => manager.close())); }
    finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });
  return { temp, cwd, workspaceHome, stateHome, registryFile, lockFile, events, previews, open, close, goalFile, patchGoal, project, goal, approved, requestId };
}

for (const scope of ['global', 'project', 'user']) {
  test(`simulated restart preserves ${scope} pause until explicit release`, async t => {
    const f = fixture(t), m = f.open(), p = f.project(m), g = await f.approved(m, p);
    if (scope === 'global') m.setControl({ paused: true, requestId: 'global-pause' });
    if (scope === 'project') m.setProjectControl(p.id, { paused: true, requestId: 'project-pause' });
    if (scope === 'user') m.pause(p.id, g.id, { requestId: 'goal-pause' });
    else m.start(p.id, g.id, { requestId: 'start-paused' });
    await f.close(); const restarted = f.open(); await flush();
    assert.equal(restarted.getGoal(p.id, g.id).status, scope === 'user' ? 'paused' : 'queued');
    assert.deepEqual(f.events.map(e => e.phase), ['plan'], 'persisted pause must prevent any executor/recovery/final call');
    if (scope === 'global') { assert.equal(restarted.control().paused, true); restarted.setControl({ paused: false, requestId: 'release-global' }); }
    if (scope === 'project') { assert.equal(restarted.list().projects.find(item => item.id === p.id).paused, true); restarted.setProjectControl(p.id, { paused: false, requestId: 'release-project' }); }
    if (scope === 'user') { assert.equal(restarted.getGoal(p.id, g.id).reason, 'user_paused'); restarted.resume(p.id, g.id, { requestId: 'release-goal' }); }
    await until(() => restarted.getGoal(p.id, g.id).status === 'delivered', 'explicit release must make the goal runnable');
    assert.equal(restarted.getGoal(p.id, g.id).ledger.callsUsed, 3);
  });
}

for (const limit of ['calls', 'time']) {
  test(`reserved execution budget is conservatively charged once across simulated restarts (${limit})`, async t => {
    const f = fixture(t), m = f.open(), p = f.project(m), g = await f.approved(m, p, { maxCalls: limit === 'calls' ? 2 : 10, maxActiveMs: limit === 'time' ? 100 : 10000 });
    await f.close();
    f.patchGoal(p.id, g.id, value => {
      value.status = 'recovering'; value.ledger.callsUsed = 2; value.ledger.activeMs = 17; value.ledger.reservedMs = 90;
      value.ledger.reservations = [{ id: 'unsettled', status: 'reserved', maxMs: 90, purpose: 'stage', ownerPid: 424242 }];
    });
    let restarted = f.open(); await flush();
    let loaded = restarted.getGoal(p.id, g.id);
    assert.equal(loaded.status, 'paused'); assert.equal(loaded.reason, 'budget_exhausted');
    assert.equal(loaded.ledger.callsUsed, 2); assert.equal(loaded.ledger.activeMs, 107); assert.equal(loaded.ledger.reservedMs, 0);
    assert.equal(loaded.ledger.reservations[0].status, 'charged_after_restart');
    assert.throws(() => restarted.resume(p.id, g.id, { requestId: 'without-extension' }), error => error.reason === 'budget_exhausted');
    await f.close(); restarted = f.open(); await flush(); loaded = restarted.getGoal(p.id, g.id);
    assert.equal(loaded.ledger.activeMs, 107, 'a second manager reconstruction must not charge the same reservation again');
    assert.equal(loaded.ledger.callsUsed, 2); assert.equal(loaded.ledger.reservedMs, 0);
    assert.deepEqual(f.events.map(e => e.phase), ['plan']);
    restarted.extend(p.id, g.id, { revision: loaded.revision, maxCalls: 12, maxActiveMs: 20000, requestId: 'extension' });
    const extended = restarted.getGoal(p.id, g.id);
    assert.deepEqual(extended.ledger, loaded.ledger, 'extension increases cumulative limits and must not reset accounting');
    restarted.extend(p.id, g.id, { revision: loaded.revision, maxCalls: 12, maxActiveMs: 20000, requestId: 'extension' });
    assert.equal(restarted.getGoal(p.id, g.id).extensions.length, 1);
    restarted.resume(p.id, g.id, { requestId: 'with-extension' });
    await until(() => restarted.getGoal(p.id, g.id).status === 'delivered', 'extended budget should permit completion');
    const delivered = restarted.getGoal(p.id, g.id);
    assert.equal(delivered.ledger.callsUsed, 5); assert.equal(delivered.ledger.activeMs, 128);
    assert.equal(delivered.preparation.callsUsed, 1, 'planning accounting remains separate');
  });
}

test('reserved planning budget is charged without restarting interrupted planning', async t => {
  const f = fixture(t), m = f.open(), p = f.project(m), g = f.goal(m, p);
  await f.close(); f.patchGoal(p.id, g.id, value => {
    value.status = 'planning'; value.preparation.callsUsed = 1; value.preparation.activeMs = 11; value.preparation.reservedMs = 80;
    value.preparation.reservations = [{ id: 'preparation-reservation', status: 'reserved', maxMs: 80 }];
  });
  const restarted = f.open(); await flush(); const loaded = restarted.getGoal(p.id, g.id);
  assert.equal(loaded.status, 'paused'); assert.equal(loaded.reason, 'planning_interrupted');
  assert.equal(loaded.preparation.callsUsed, 1); assert.equal(loaded.preparation.activeMs, 91); assert.equal(loaded.preparation.reservedMs, 0);
  assert.equal(loaded.ledger.callsUsed, 0); assert.deepEqual(f.events, []);
});

test('an old live process blocks automatic recovery and explicit resume', async t => {
  const checked = [], f = fixture(t, { processAlive: pid => { checked.push(pid); return pid === 424242; } });
  const m = f.open(), p = f.project(m), g = await f.approved(m, p);
  await f.close(); f.patchGoal(p.id, g.id, value => { value.status = 'recovering'; value.processes = [{ pid: 424242, closed: false, phase: 'stage' }]; });
  const restarted = f.open(); await flush(); const loaded = restarted.getGoal(p.id, g.id);
  assert.equal(loaded.status, 'paused'); assert.equal(loaded.reason, 'process_unverified'); assert.equal(loaded.needsUser, true);
  assert.deepEqual(checked, [424242]); assert.deepEqual(f.events.map(e => e.phase), ['plan']);
  assert.throws(() => restarted.resume(p.id, g.id, { requestId: 'unsafe-resume' }), error => error.reason === 'review_required' || error.reason === 'process_unverified');
});

for (const kind of ['rules', 'configuration']) {
  test(`simulated restart refuses stale approval after ${kind} drift`, async t => {
    const f = fixture(t), m = f.open(), p = f.project(m), g = await f.approved(m, p);
    await f.close(); f.patchGoal(p.id, g.id, value => { value.status = 'recovering'; });
    if (kind === 'rules') fs.writeFileSync(path.join(p.root, 'AGENTS.md'), 'fixture project rules v2');
    else fs.writeFileSync(path.join(p.configurationRoot || p.root, '.agis', 'settings.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:9/v1', model: 'fixture-v2', apiKey: '' }));
    const restarted = f.open(); await flush(); const loaded = restarted.getGoal(p.id, g.id);
    assert.equal(loaded.status, 'paused'); assert.equal(loaded.reason, 'approval_changed'); assert.equal(loaded.needsUser, true);
    assert.throws(() => restarted.resume(p.id, g.id, { requestId: 'stale-resume' }), error => error.reason === 'approval_changed');
    assert.deepEqual(f.events.map(e => e.phase), ['plan']); assert.equal(loaded.ledger.callsUsed, 0);
  });
}

test('simulated restart verifies interrupted stage two before final and never replays passed stage one', async t => {
  const f = fixture(t), m = f.open(), p = f.project(m), g = await f.approved(m, p);
  await f.close(); f.patchGoal(p.id, g.id, value => {
    value.status = 'recovering'; value.currentStageId = 's2'; value.ledger.callsUsed = 2; value.ledger.activeMs = 14;
    value.stageStates = { s1: { status: 'passed', attempts: 1, runId: 'completed-one' }, s2: { status: 'running', attempts: 1, runId: 'interrupted-two' } };
  });
  const restarted = f.open();
  await until(() => restarted.getGoal(p.id, g.id).status === 'delivered', 'recovery must verify stage two and reach final delivery');
  const loaded = restarted.getGoal(p.id, g.id);
  assert.deepEqual(f.events.map(e => [e.phase, e.stageId]), [['plan', undefined], ['recovery', 's2'], ['final', undefined]]);
  assert.equal(loaded.stageStates.s1.attempts, 1); assert.equal(loaded.stageStates.s2.attempts, 1);
  assert.equal(loaded.stageStates.s2.status, 'passed'); assert.equal(loaded.stageStates.s2.recoveryVerdict.verdict, 'pass');
  assert.equal(loaded.ledger.callsUsed, 4); assert.equal(loaded.ledger.activeMs, 28);
});

for (const action of ['pause', 'stop']) {
  test(`pending user ${action} survives a simulated crash window before recovery verification`, async t => {
    const f = fixture(t), m = f.open(), p = f.project(m), g = await f.approved(m, p);
    await f.close(); f.patchGoal(p.id, g.id, value => {
      value.status = 'pausing'; value.requestedStop = action;
      value.stageStates.s1 = { status: 'running', attempts: 1, runId: 'interrupted-one' };
    });
    const restarted = f.open(); await flush(); const loaded = restarted.getGoal(p.id, g.id);
    assert.equal(loaded.status, action === 'stop' ? 'stopped' : 'paused');
    assert.equal(loaded.reason, action === 'stop' ? 'user_stopped' : 'user_paused');
    assert.equal(loaded.requestedStop, null); assert.deepEqual(f.events.map(e => e.phase), ['plan']);
    await f.close(); const again = f.open(); await flush();
    assert.equal(again.getGoal(p.id, g.id).status, action === 'stop' ? 'stopped' : 'paused');
    assert.deepEqual(f.events.map(e => e.phase), ['plan']);
  });
}

test('autoRecover false leaves crash records untouched and does not invoke recovery', async t => {
  const f = fixture(t), m = f.open(), p = f.project(m), g = await f.approved(m, p);
  await f.close(); f.patchGoal(p.id, g.id, value => { value.status = 'recovering'; });
  const before = fs.readFileSync(f.goalFile(p.id, g.id));
  const reopened = f.open({ autoRecover: false }); await flush();
  assert.equal(reopened.getGoal(p.id, g.id).status, 'recovering');
  assert.deepEqual(fs.readFileSync(f.goalFile(p.id, g.id)), before); assert.deepEqual(f.events.map(e => e.phase), ['plan']);
});

test('cancelling an invocation waiting behind both global slots spends no goal budget', async t => {
  const f = fixture(t), m = f.open(), p = f.project(m), g = await f.approved(m, p);
  const entered = [deferred(), deferred()], release = deferred();
  const blockers = entered.map(gate => m.invokeLegacy({}, async () => { gate.resolve(); await release.promise; }));
  try {
    await Promise.all(entered.map(gate => gate.promise));
    const before = m.getGoal(p.id, g.id).ledger;
    m.start(p.id, g.id, { requestId: 'queued-call' });
    await until(() => m.projectBusy(p.id), 'goal must reach the host invocation queue'); await flush();
    assert.deepEqual(m.getGoal(p.id, g.id).ledger, before, 'waiting for a slot cannot reserve calls or milliseconds');
    m.stop(p.id, g.id, { requestId: 'cancel-queued' });
    await until(() => !m.projectBusy(p.id), 'queued cancellation must finish without releasing somebody else\'s slots');
    assert.equal(m.getGoal(p.id, g.id).status, 'stopped');
    assert.deepEqual(m.getGoal(p.id, g.id).ledger, before); assert.deepEqual(f.events.map(e => e.phase), ['plan']);
  } finally { release.resolve(); await Promise.all(blockers); }
  const next = await f.approved(m, p); m.start(p.id, next.id, { requestId: 'after-cancellation' });
  await until(() => m.getGoal(p.id, next.id).status === 'delivered', 'cancelled queue entry must not consume or leak a slot');
  assert.equal(m.getGoal(p.id, next.id).ledger.callsUsed, 3);
});

test('two goals in one project never overlap write stages even with two global slots', async t => {
  let active = 0, peak = 0, first = true;
  const entered = deferred(), release = deferred();
  const f = fixture(t, { stage: async ({ stage }) => {
    active++; peak = Math.max(peak, active);
    try { if (first) { first = false; entered.resolve(); await release.promise; } return { passed: true, runId: `serial-${stage.id}` }; }
    finally { active--; }
  } });
  const m = f.open(), p = f.project(m), a = await f.approved(m, p), b = await f.approved(m, p);
  try {
    m.start(p.id, a.id, { requestId: 'start-a' }); m.start(p.id, b.id, { requestId: 'start-b' });
    await entered.promise; await flush();
    assert.equal(active, 1); assert.equal(m.getGoal(p.id, b.id).ledger.callsUsed, 0);
    assert.equal(f.events.filter(e => e.phase === 'stage').length, 1);
  } finally { release.resolve(); }
  await until(() => [a,b].every(g => m.getGoal(p.id, g.id).status === 'delivered'), 'both serialized goals should eventually finish');
  assert.equal(peak, 1); assert.equal(f.events.filter(e => e.phase === 'stage').length, 4);
  for (const g of [a,b]) assert.equal(m.getGoal(p.id, g.id).ledger.callsUsed, 3);
});

test('stop during planning persists stopped and does not dispatch on reconstructed manager', async t => {
  const entered = deferred();
  const f = fixture(t, { plan: async ({ signal }) => { entered.resolve(); await onAbort(signal); signal.throwIfAborted(); } });
  const m = f.open(), p = f.project(m), g = f.goal(m, p);
  const planning = m.plan(p.id, g.id, { revision: g.revision, requestId: 'planning' });
  await entered.promise; m.stop(p.id, g.id, { requestId: 'stop-planning' }); await planning;
  const stopped = m.getGoal(p.id, g.id);
  assert.equal(stopped.status, 'stopped'); assert.equal(stopped.reason, 'user_stopped'); assert.equal(stopped.ledger.callsUsed, 0);
  assert.equal(stopped.preparation.callsUsed, 1); assert.equal(stopped.preparation.reservedMs, 0);
  await f.close(); const restarted = f.open(); await flush();
  assert.equal(restarted.getGoal(p.id, g.id).status, 'stopped'); assert.deepEqual(f.events.map(e => e.phase), ['plan']);
});

test('stop retains the project writer until interrupted stage cleanup actually settles', async t => {
  const entered = deferred(), aborted = deferred(), release = deferred();
  const f = fixture(t, { stage: async ({ signal, emit }) => {
    emit({ type: 'fixture-run', runId: 'stopped-run' }); entered.resolve();
    await onAbort(signal); aborted.resolve(); await release.promise; signal.throwIfAborted();
  } });
  const m = f.open(), p = f.project(m), g = await f.approved(m, p);
  try {
    m.start(p.id, g.id, { requestId: 'start' }); await entered.promise;
    m.stop(p.id, g.id, { requestId: 'stop' }); await aborted.promise; await flush();
    assert.equal(m.getGoal(p.id, g.id).status, 'stopping'); assert.equal(m.projectBusy(p.id), true);
    assert.equal(m.getGoal(p.id, g.id).ledger.callsUsed, 1); assert.ok(m.getGoal(p.id, g.id).ledger.reservedMs > 0);
  } finally { release.resolve(); }
  await until(() => !m.projectBusy(p.id), 'stopped stage must finish cleanup before the writer is released');
  assert.equal(m.getGoal(p.id, g.id).status, 'stopped'); assert.equal(m.getGoal(p.id, g.id).ledger.reservedMs, 0);
  await f.close(); const restarted = f.open(); await flush();
  assert.equal(restarted.getGoal(p.id, g.id).status, 'stopped'); assert.deepEqual(f.events.map(e => e.phase), ['plan', 'stage']);
});

test('stopping a goal while it waits for the project writer reaches stopped and releases its queue entry', async t => {
  const f = fixture(t);
  const leases = createExecutionLeases({ cwd: f.cwd });
  const m = f.open({ executionLeases: leases });
  const p = f.project(m), g = await f.approved(m, p);
  const blocker = leases.acquire({
    leaseId: 'external-project-writer',
    projectId: path.resolve(p.root),
    controllerId: 'external-writer',
    mode: 'write',
    allowedPaths: ['.'],
  });
  try {
    m.start(p.id, g.id, { requestId: 'start-behind-writer' });
    await until(() => leases.state(`project:${g.id}`)?.status === 'queued',
      'goal must wait behind the project writer');
    m.stop(p.id, g.id, { requestId: 'stop-behind-writer' });
    await until(() => !m.projectBusy(p.id),
      'stopped queued goal must finish cleanup without starting an invocation');
    const stopped = m.getGoal(p.id, g.id);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.reason, 'user_stopped');
    assert.equal(leases.state(`project:${g.id}`).status, 'released');
    assert.deepEqual(f.events.map(e => e.phase), ['plan']);
  } finally {
    leases.release(blocker.leaseId, { status: 'released' });
    leases.close();
  }
});

for (const content of ['{broken', '{"version":1,"paused":false,"projects":{},"requests":{}}']) {
  test(`corrupt registry stays byte-for-byte intact and releases failed initialization lock (${content.startsWith('{broken') ? 'JSON' : 'schema'})`, async t => {
    const f = fixture(t), m = f.open(); f.project(m); await f.close();
    fs.writeFileSync(f.registryFile, content); const before = fs.readFileSync(f.registryFile);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => f.open(), error => error.reason === 'corrupt_state');
      assert.deepEqual(fs.readFileSync(f.registryFile), before); assert.equal(fs.existsSync(f.lockFile), false);
    }
  });
}

test('corrupt goal remains read-only and byte-preserved without blocking a healthy sibling', async t => {
  const f = fixture(t), m = f.open(), p = f.project(m), bad = await f.approved(m, p), healthy = await f.approved(m, p);
  await f.close(); const file = f.goalFile(p.id, bad.id), bytes = Buffer.from('{"goal":"truncated'); fs.writeFileSync(file, bytes);
  const restarted = f.open(); await flush(); const loaded = restarted.getGoal(p.id, bad.id);
  assert.equal(loaded.status, 'corrupt'); assert.equal(loaded.reason, 'corrupt_state'); assert.equal(loaded.readOnly, true);
  assert.throws(() => restarted.stop(p.id, bad.id, { requestId: 'cannot-overwrite' }), error => error.reason === 'corrupt_state');
  restarted.start(p.id, healthy.id, { requestId: 'healthy-start' });
  await until(() => restarted.getGoal(p.id, healthy.id).status === 'delivered', 'healthy sibling remains usable');
  await f.close(); assert.deepEqual(fs.readFileSync(file), bytes);
});

test('close awaits planning cancellation AND preview cleanup before releasing the service lock', async t => {
  const planningEntered = deferred(), plannerAborted = deferred(), plannerRelease = deferred(), previewEntered = deferred(), previewRelease = deferred();
  const f = fixture(t, {
    plan: async ({ signal }) => { planningEntered.resolve(); await onAbort(signal); plannerAborted.resolve(); await plannerRelease.promise; signal.throwIfAborted(); },
    previewClose: async () => { previewEntered.resolve(); await previewRelease.promise; },
  });
  const m = f.open(), p = f.project(m), g = f.goal(m, p);
  const planning = m.plan(p.id, g.id, { revision: g.revision, requestId: 'plan-before-close' });
  await planningEntered.promise; let settled = false;
  const closing = m.close(); closing.then(() => { settled = true; });
  try {
    assert.equal(m.close(), closing, 'repeated close shares the cleanup promise');
    await plannerAborted.promise; await flush(); assert.equal(settled, false); assert.equal(fs.existsSync(f.lockFile), true);
    assert.throws(() => createProjectManager({ cwd: f.cwd, workspaceHome: f.workspaceHome, autoRecover: false }), error => error.reason === 'service_locked');
    plannerRelease.resolve(); await planning; await previewEntered.promise; await flush();
    assert.equal(settled, false, 'planning done alone cannot complete close while preview cleanup is pending');
    assert.equal(fs.existsSync(f.lockFile), true);
  } finally { plannerRelease.resolve(); previewRelease.resolve(); await closing; }
  assert.equal(fs.existsSync(f.lockFile), false); assert.equal(m.getGoal(p.id, g.id).preparation.reservedMs, 0);
  await f.close(); const reopened = f.open({ autoRecover: false }); assert.equal(reopened.getGoal(p.id, g.id).preparation.callsUsed, 1);
});

test('real HTTP GET routes and wrong-method actions do not spawn, invoke models, adopt or start previews', async t => {
  const f = fixture(t), m = f.open(), p = f.project(m), g = await f.approved(m, p);
  m.start(p.id, g.id, { requestId: 'prepare-delivery' });
  await until(() => m.getGoal(p.id, g.id).status === 'delivered', 'prepare an independently labelled fixture delivery');
  const beforeEvents = structuredClone(f.events), beforeGoal = fs.readFileSync(f.goalFile(p.id, g.id)), beforeRegistry = fs.readFileSync(f.registryFile), spawns = [];
  const server = http.createServer(async (req, res) => {
    const handled = await handleProjectsApi({ req, url: new URL(req.url, 'http://127.0.0.1'), manager: m,
      json(status, value) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); },
      readBody() { throw new Error('GET must not read an action body'); },
    });
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) t.mock.method(childProcess, name, () => { spawns.push(name); throw new Error(`GET attempted ${name}`); });
    syncBuiltinESMExports();
    const base = `http://127.0.0.1:${server.address().port}`, route = `/api/projects/${p.id}/goals/${g.id}`;
    for (const endpoint of ['/api/projects', `/api/projects/${p.id}/goals`, route, `${route}/delivery`]) {
      const response = await fetch(base + endpoint); assert.equal(response.status, 200, endpoint); await response.json();
    }
    for (const action of ['plan', 'approve', 'start', 'pause', 'resume', 'stop', 'extend', 'preview', 'adopt']) {
      const response = await fetch(`${base}${route}/${action}`); assert.equal(response.status, 405, action); await response.json();
    }
    assert.deepEqual(spawns, []); assert.deepEqual(f.events, beforeEvents); assert.equal(f.previews.size, 0);
    assert.deepEqual(fs.readFileSync(f.goalFile(p.id, g.id)), beforeGoal); assert.deepEqual(fs.readFileSync(f.registryFile), beforeRegistry);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
