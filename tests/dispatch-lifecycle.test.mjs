import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createExecutionLeases} from '../src/execution-leases.mjs';
import {createControllerBudget} from '../src/agent-budget.mjs';
import {createConnectionStore} from '../src/agents/connection-store.mjs';
import {createAgentRegistry} from '../src/agents/registry.mjs';
import {createDispatcher} from '../src/dispatch.mjs';
import {createJobs} from '../src/jobs.mjs';

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-lifecycle-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  return cwd;
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('parent waits for a child without holding the project write lease', async t => {
  const cwd = workspace(t);
  const leases = createExecutionLeases({cwd});
  const parent = leases.acquire({
    leaseId: 'parent-lease',
    projectId: 'project-one',
    controllerId: 'parent-controller',
    mode: 'coordinate',
    allowedPaths: ['src/parent'],
  });
  let releaseChild;
  let childLease;
  const childGate = new Promise(resolve => { releaseChild = resolve; });
  const child = (async () => {
    await tick();
    const lease = leases.acquire({
      leaseId: 'child-lease',
      projectId: 'project-one',
      controllerId: 'parent-controller',
      mode: 'write',
      allowedPaths: ['src/child'],
    });
    childLease = lease;
    await childGate;
    leases.release(lease.leaseId, {status: 'released'});
  })();
  await tick();
  assert.equal(leases.state('child-lease').status, 'active');
  assert.equal(leases.state('parent-lease').mode, 'coordinate');
  releaseChild();
  await child;
  leases.release(parent.leaseId, {status: 'released'});
  assert.equal(leases.state(childLease.leaseId).status, 'released');
});

test('conflicting writers queue while independent readers and disjoint writers can proceed', async t => {
  const cwd = workspace(t);
  const leases = createExecutionLeases({cwd});
  const first = leases.acquire({
    leaseId: 'writer-one',
    projectId: 'project-one',
    controllerId: 'controller-one',
    mode: 'write',
    allowedPaths: ['src/shared'],
  });
  const events = [];
  const secondPromise = leases.acquireAsync({
    leaseId: 'writer-two',
    projectId: 'project-one',
    controllerId: 'controller-two',
    mode: 'write',
    allowedPaths: ['src/shared'],
  }).then(lease => { events.push('writer-two'); return lease; });
  const reader = leases.acquire({
    leaseId: 'reader-one',
    projectId: 'project-one',
    controllerId: 'controller-three',
    mode: 'read',
    allowedPaths: ['src/shared'],
  });
  await tick();
  const disjoint = leases.acquire({
    leaseId: 'writer-disjoint',
    projectId: 'project-one',
    controllerId: 'controller-four',
    mode: 'write',
    allowedPaths: ['docs/other'],
  });
  await tick();
  assert.deepEqual(events, []);
  assert.equal(leases.state('writer-two').status, 'queued');
  assert.equal(reader.status, 'active');
  assert.equal(disjoint.status, 'active');
  leases.release(first.leaseId, {status: 'released'});
  const second = await leases.waitFor('writer-two', 'active');
  await secondPromise;
  assert.deepEqual(events, ['writer-two']);
  leases.release(reader.leaseId, {status: 'released'});
  leases.release(disjoint.leaseId, {status: 'released'});
  leases.release(second.leaseId, {status: 'released'});
});

test('parent stop propagates to active children, prevents new dispatch and waits for cleanup', async t => {
  const cwd = workspace(t);
  const leases = createExecutionLeases({cwd});
  const parent = leases.acquire({
    leaseId: 'parent-stop',
    projectId: 'project-one',
    controllerId: 'parent-controller',
    mode: 'coordinate',
    allowedPaths: ['src'],
  });
  const child = leases.acquire({
    leaseId: 'child-stop',
    projectId: 'project-one',
    controllerId: 'parent-controller',
    mode: 'write',
    allowedPaths: ['src'],
  });
  let childAborted = false;
  child.signal.addEventListener('abort', () => { childAborted = true; }, {once: true});
  const stopped = leases.requestStop(parent.controllerId, {reason: 'user_stopped'});
  assert.equal(stopped.requested, true);
  assert.equal(childAborted, true);
  assert.equal(child.signal.aborted, true);
  assert.throws(() => leases.acquire({
    leaseId: 'late-child',
    projectId: 'project-one',
    controllerId: 'parent-controller',
    mode: 'write',
    allowedPaths: ['src'],
  }), error => error.code === 'controller_stopped');
  leases.release(child.leaseId, {status: 'released'});
  leases.release(parent.leaseId, {status: 'released'});
  const settled = await leases.waitForStop(parent.controllerId);
  assert.equal(settled.status, 'stopped');
});

test('unknown cancellation keeps the write lease and restart reconciliation never releases it blindly', async t => {
  const cwd = workspace(t);
  const leases = createExecutionLeases({cwd});
  const lease = leases.acquire({
    leaseId: 'unknown-writer',
    projectId: 'project-one',
    controllerId: 'controller-unknown',
    mode: 'write',
    allowedPaths: ['src'],
  });
  const result = leases.requestStop(lease.controllerId, {
    reason: 'user_stopped',
    cancellation: 'unknown',
  });
  assert.equal(result.status, 'unknown');
  assert.equal(leases.state(lease.leaseId).status, 'stopping');
  assert.equal(leases.reconcile({
    leaseId: lease.leaseId,
    controllerId: lease.controllerId,
    processReleased: false,
  }).status, 'unknown');
  const queued = leases.acquire({
    leaseId: 'blocked-writer',
    projectId: 'project-one',
    controllerId: 'controller-new',
    mode: 'write',
    allowedPaths: ['src'],
  });
  assert.equal(queued.status, 'queued');
  const reopened = createExecutionLeases({cwd});
  assert.equal(reopened.state(lease.leaseId).status, 'unknown');
  assert.equal(reopened.state('blocked-writer').status, 'queued');
  assert.throws(() => reopened.release(lease.leaseId, {status: 'released'}),
    error => error.code === 'lease_unknown');
});

test('controller budget accumulates across batches and restarts without resetting reservations', async t => {
  const cwd = workspace(t);
  const budget = createControllerBudget({
    cwd,
    controllerWorkId: 'controller-budget',
    maxCalls: 2,
    maxActiveMs: 1000,
  });
  const first = budget.reserve({callId: 'first-call', budgetMs: 400});
  budget.settle(first.reservationId, {usedMs: 250});
  const second = budget.reserve({callId: 'second-call', budgetMs: 400});
  const reopened = createControllerBudget({
    cwd,
    controllerWorkId: 'controller-budget',
    maxCalls: 2,
    maxActiveMs: 1000,
  });
  assert.equal(reopened.state().callsUsed, 1);
  assert.equal(reopened.state().reservedMs, 400);
  assert.throws(() => reopened.reserve({callId: 'third-call', budgetMs: 100}),
    error => error.code === 'controller_budget_exhausted');
  reopened.chargeUnknown(second.reservationId);
  assert.equal(reopened.state().callsUsed, 2);
  assert.equal(reopened.state().reservedMs, 0);
  assert.equal(reopened.state().activeMs, 650);
});

test('waiting for user does not reset an active task budget', async t => {
  const cwd = workspace(t);
  const budget = createControllerBudget({
    cwd,
    controllerWorkId: 'controller-waiting',
    maxCalls: 1,
    maxActiveMs: 60,
  });
  const reservation = budget.reserve({callId: 'waiting-call', budgetMs: 60});
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(budget.expired(reservation.reservationId), true);
  budget.chargeUnknown(reservation.reservationId);
  assert.equal(budget.state().callsUsed, 1);
  assert.equal(budget.state().reservedMs, 0);
  assert.equal(budget.state().activeMs, 60);
});

test('dispatch waits for project writers and parent stop reaches an active child', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-lifecycle-run-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  const store = createConnectionStore({cwd});
  const created = store.createConnection({
    schemaVersion: 1,
    displayName: 'lifecycle-agent',
    kind: 'agent',
    enabled: true,
    allowedRoles: ['execute'],
    driverId: 'acp-stdio',
    driverVersion: '1',
    transport: 'stdio',
    launch: {executable: process.execPath, args: [], envRefs: {}},
  });
  let started = 0, canceled = 0;
  const drivers = {resolveDriver: () => ({
    async open() { return {status: 'handshake_ok'}; },
    async start() {
      started++;
      return new Promise(resolve => {
        setTimeout(() => resolve({nativeSessionId: 'session', nativeTurnId: 'turn',
          terminal: {type: 'terminal', status: 'completed'}}), 250);
      });
    },
    async read() { return {events: [], cursor: 0, gap: false, terminal: false}; },
    async cancel() { canceled++; return {requested: true, confirmed: true}; },
    async reconcile() { return {status: 'unknown'}; },
    async close() {},
    async continue() { throw new Error('not used'); },
    async respond() { throw new Error('not used'); },
  })};
  const registry = createAgentRegistry({store, drivers});
  const leases = createExecutionLeases({cwd});
  const dispatcher = createDispatcher({cwd, store, registry, drivers, env: process.env, leases});
  t.after(() => dispatcher.close());
  const input = {
    requestId: 'lifecycle-dispatch', controllerWorkId: 'controller-one', workspaceRoot: cwd,
    tasks: [{
      taskId: 'lifecycle-task', role: 'execute', connectionId: created.id, revision: 1,
      goal: 'Run a lifecycle task', allowedPaths: ['src'], acceptance: ['complete'],
      dependsOn: [], budgetMs: 2000,
    }],
  };
  const receipt = await dispatcher.submit({userId: 'user'}, input);
  const taskId = receipt.taskIds[0];
  await dispatcher.wait({userId: 'user'}, taskId, {timeoutMs: 100});
  await dispatcher.stop({userId: 'user'}, 'controller-one');
  await dispatcher.wait({userId: 'user'}, taskId, {timeoutMs: 1000});
  assert.equal(started, 1);
  assert.equal(dispatcher.get({userId: 'user'}, taskId).status, 'cancelled');
  assert.equal(canceled, 1);
});

test('a dispatched writer does not start its driver until a conflicting lease releases', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-queued-writer-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  const store = createConnectionStore({cwd});
  const created = store.createConnection({
    schemaVersion: 1,
    displayName: 'queued-agent',
    kind: 'agent',
    enabled: true,
    allowedRoles: ['execute'],
    driverId: 'acp-stdio',
    driverVersion: '1',
    transport: 'stdio',
    launch: {executable: process.execPath, args: [], envRefs: {}},
  });
  let opened = 0, started = 0;
  let finishFirst;
  const firstGate = new Promise(resolve => { finishFirst = resolve; });
  let firstStart;
  const firstStarted = new Promise(resolve => { firstStart = resolve; });
  const drivers = {resolveDriver: () => ({
    async open() { opened++; return {status: 'handshake_ok'}; },
    async start(_handle, request) {
      started++;
      const current = started;
      if (current === 1) { firstStart(); await firstGate; }
      return {nativeSessionId: `session-${current}`, nativeTurnId: `turn-${current}`,
        terminal: {type: 'terminal', status: 'completed'}};
    },
    async read() { return {events: [], cursor: 0, gap: false, terminal: true}; },
    async cancel() { return {requested: true, confirmed: true}; },
    async reconcile() { return {status: 'unknown'}; },
    async close() {},
    async continue() { throw new Error('not used'); },
    async respond() { throw new Error('not used'); },
  })};
  const registry = createAgentRegistry({store, drivers});
  const leases = createExecutionLeases({cwd});
  const dispatcher = createDispatcher({cwd, store, registry, drivers, env: process.env, leases});
  t.after(() => dispatcher.close());
  const task = (taskId, requestId, controllerWorkId) => ({
    requestId, controllerWorkId, workspaceRoot: cwd,
    tasks: [{
      taskId, role: 'execute', connectionId: created.id, revision: 1,
      goal: `Run ${taskId}`, allowedPaths: ['src'], acceptance: ['complete'],
      dependsOn: [], budgetMs: 5000,
    }],
  });
  const first = await dispatcher.submit(
    {userId: 'user'}, task('first-queued-task', 'first-queued-request', 'first-controller'));
  await firstStarted;
  await dispatcher.wait({userId: 'user'}, first.taskIds[0], {timeoutMs: 100});
  assert.equal(started, 1);
  const second = await dispatcher.submit(
    {userId: 'user'}, task('second-queued-task', 'second-queued-request', 'second-controller'));
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(opened, 1);
  assert.equal(started, 1);
  finishFirst();
  await dispatcher.wait({userId: 'user'}, second.taskIds[0], {timeoutMs: 1000});
  for (let attempt = 0; attempt < 100 &&
    !['succeeded', 'failed', 'execution_unknown', 'cancelled']
      .includes(dispatcher.get({userId: 'user'}, second.taskIds[0]).status); attempt++)
    await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(dispatcher.get({userId: 'user'}, second.taskIds[0]).status, 'succeeded');
  for (let attempt = 0; attempt < 100 && started < 2; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  for (let attempt = 0; attempt < 100 && opened < 2; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(started, 2);
  assert.equal(opened, 2);
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = leases.state(`dispatch:${second.taskIds[0]}`);
    if (state?.status === 'released') return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(leases.state(`dispatch:${second.taskIds[0]}`).status, 'released');
});

test('legacy jobs and dynamic dispatch share the same project write lease', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-legacy-lease-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  const leases = createExecutionLeases({cwd});
  let legacyCalls = 0, releaseLegacy;
  const legacyGate = new Promise(resolve => { releaseLegacy = resolve; });
  const jobs = createJobs({
    cwd,
    leases,
    budgetMs: null,
    createAgent: () => ({handle: async () => {
      legacyCalls++;
      await legacyGate;
    }}),
  });
  t.after(() => jobs.close());
  const legacy = jobs.submit({message: 'Legacy writer', requestId: 'legacy-writer'});
  for (let attempt = 0; attempt < 50 && legacyCalls === 0; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(legacyCalls, 1);
  assert.equal(leases.state(`job:${legacy.id}`).status, 'active');

  const store = createConnectionStore({cwd});
  const created = store.createConnection({
    schemaVersion: 1,
    displayName: 'shared-lease-agent',
    kind: 'agent',
    enabled: true,
    allowedRoles: ['execute'],
    driverId: 'acp-stdio',
    driverVersion: '1',
    transport: 'stdio',
    launch: {executable: process.execPath, args: [], envRefs: {}},
  });
  let dynamicStarts = 0;
  let fakeDriver;
  const drivers = {resolveDriver: () => ({
    async open() { return {status: 'handshake_ok'}; },
    async start(_handle, request) {
      dynamicStarts++;
      return {nativeSessionId: 'shared-session', terminal: {type: 'terminal', status: 'completed'}};
    },
    async read() { return {events: [], cursor: 0, gap: false, terminal: true}; },
    async cancel() { return {requested: true, confirmed: true}; },
    async reconcile() { return {status: 'unknown'}; },
    async close() {},
    async continue() { throw new Error('not used'); },
    async respond() { throw new Error('not used'); },
  })};
  const registry = createAgentRegistry({store, drivers});
  const dispatcher = createDispatcher({cwd, store, registry, drivers, env: process.env, leases});
  t.after(() => dispatcher.close());
  const receipt = await dispatcher.submit({userId: 'user'}, {
    requestId: 'dynamic-after-legacy', controllerWorkId: 'dynamic-controller',
    workspaceRoot: cwd,
    tasks: [{
      taskId: 'dynamic-after-legacy-task', role: 'execute', connectionId: created.id,
      revision: 1, goal: 'Wait for legacy writer', allowedPaths: ['src'],
      acceptance: ['complete'], dependsOn: [], budgetMs: 5000,
    }],
  });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(dynamicStarts, 0);
  releaseLegacy();
  await dispatcher.wait({userId: 'user'}, receipt.taskIds[0], {timeoutMs: 1000});
  for (let attempt = 0; attempt < 100 &&
    !['succeeded', 'failed', 'execution_unknown', 'cancelled']
      .includes(dispatcher.get({userId: 'user'}, receipt.taskIds[0]).status); attempt++)
    await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(dispatcher.get({userId: 'user'}, receipt.taskIds[0]).status, 'succeeded');
  for (let attempt = 0; attempt < 100 && dynamicStarts < 1; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(dynamicStarts, 1);
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = leases.state(`dispatch:${receipt.taskIds[0]}`);
    if (state?.status === 'released') return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(leases.state(`dispatch:${receipt.taskIds[0]}`).status, 'released');
});

test('stop records unknown when the driver only acknowledges cancellation', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-stop-unknown-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  const store = createConnectionStore({cwd});
  const created = store.createConnection({
    schemaVersion: 1,
    displayName: 'unknown-stop-agent',
    kind: 'agent',
    enabled: true,
    allowedRoles: ['execute'],
    driverId: 'acp-stdio',
    driverVersion: '1',
    transport: 'stdio',
    launch: {executable: process.execPath, args: [], envRefs: {}},
  });
  const drivers = {resolveDriver: () => ({
    async open() { return {status: 'handshake_ok'}; },
    async start(_handle, {signal}) {
      await new Promise(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, {once: true});
      });
      return {terminal: {type: 'terminal', status: 'completed'}};
    },
    async read() { return {events: [], cursor: 0, gap: false, terminal: false}; },
    async cancel() { return {requested: true, acknowledged: true, confirmed: false}; },
    async reconcile() { return {status: 'unknown'}; },
    async close() {},
    async continue() { throw new Error('not used'); },
    async respond() { throw new Error('not used'); },
  })};
  const registry = createAgentRegistry({store, drivers});
  const leases = createExecutionLeases({cwd});
  const dispatcher = createDispatcher({cwd, store, registry, drivers, env: process.env, leases});
  t.after(() => dispatcher.close());
  const receipt = await dispatcher.submit({userId: 'user'}, {
    requestId: 'unknown-stop', controllerWorkId: 'controller-unknown-stop',
    workspaceRoot: cwd,
    tasks: [{
      taskId: 'unknown-stop-task', role: 'execute', connectionId: created.id,
      revision: 1, goal: 'Wait indefinitely', allowedPaths: ['src'],
      acceptance: ['never'], dependsOn: [], budgetMs: 5000,
    }],
  });
  const taskId = receipt.taskIds[0];
  await dispatcher.wait({userId: 'user'}, taskId, {timeoutMs: 100});
  await dispatcher.stop({userId: 'user'}, 'controller-unknown-stop');
  assert.equal(dispatcher.get({userId: 'user'}, taskId).status, 'execution_unknown');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(dispatcher.get({userId: 'user'}, taskId).status, 'execution_unknown',
    'a late driver completion must not overwrite the persisted stop result');
  assert.equal(leases.state(`dispatch:${taskId}`).status, 'unknown');
  const queued = leases.acquire({
    leaseId: 'after-unknown-stop', projectId: cwd,
    controllerId: 'another-controller', mode: 'write', allowedPaths: ['src'],
  });
  assert.equal(queued.status, 'queued');
});

test('stopping a purely queued dispatch cancels it and releases the queued writer', async t => {
  const cwd = workspace(t);
  const leases = createExecutionLeases({cwd});
  const blocker = leases.acquire({
    leaseId: 'queue-blocker', projectId: cwd, controllerId: 'blocker',
    mode: 'write', allowedPaths: ['src'],
  });
  const store = createConnectionStore({cwd});
  const created = store.createConnection({
    schemaVersion: 1,
    displayName: 'queued-stop-agent',
    kind: 'agent',
    enabled: true,
    allowedRoles: ['execute'],
    driverId: 'acp-stdio',
    driverVersion: '1',
    transport: 'stdio',
    launch: {executable: process.execPath, args: [], envRefs: {}},
  });
  let starts = 0;
  const drivers = {resolveDriver: () => ({
    async open() { throw new Error('queued task must not open'); },
    async start() { starts++; },
    async read() { return {events: [], cursor: 0, gap: false, terminal: false}; },
    async cancel() { return {requested: true, confirmed: true}; },
    async reconcile() { return {status: 'unknown'}; },
    async close() {},
    async continue() { throw new Error('not used'); },
    async respond() { throw new Error('not used'); },
  })};
  const registry = createAgentRegistry({store, drivers});
  const dispatcher = createDispatcher({cwd, store, registry, drivers, env: process.env, leases});
  t.after(async () => {
    try { await dispatcher.close(); } finally { leases.close(); }
  });
  const receipt = await dispatcher.submit({userId: 'user'}, {
    requestId: 'queued-stop', controllerWorkId: 'controller-queued-stop',
    workspaceRoot: cwd,
    tasks: [{
      taskId: 'queued-stop-task', role: 'execute', connectionId: created.id,
      revision: 1, goal: 'Remain queued', allowedPaths: ['src'],
      acceptance: ['never starts'], dependsOn: [], budgetMs: 5000,
    }],
  });
  const taskId = receipt.taskIds[0];
  for (let attempt = 0; attempt < 100 &&
    leases.state(`dispatch:${taskId}`)?.status !== 'queued'; attempt++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(leases.state(`dispatch:${taskId}`).status, 'queued');
  await dispatcher.stop({userId: 'user'}, 'controller-queued-stop');
  assert.equal(starts, 0);
  assert.equal(dispatcher.get({userId: 'user'}, taskId).status, 'cancelled');
  assert.equal(leases.state(`dispatch:${taskId}`).status, 'released');
  leases.release(blocker.leaseId, {status: 'released'});
});

test('legacy jobs keep the project writer until adapter cleanup settles', async t => {
  const cwd = workspace(t);
  const leases = createExecutionLeases({cwd});
  let signal, finish;
  const cleanup = new Promise(resolve => { finish = resolve; });
  const jobs = createJobs({
    cwd, leases, budgetMs: null,
    createAgent: () => ({
      handle: async (_message, _emit, options) => {
        signal = options.signal;
        await cleanup;
        signal.throwIfAborted();
      },
    }),
  });
  t.after(() => jobs.close());
  const job = jobs.submit({message: 'Hold writer', requestId: 'legacy-cleanup'});
  for (let attempt = 0; attempt < 100 && !signal; attempt++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(signal);
  assert.equal(leases.state(`job:${job.id}`).status, 'active');
  const stopping = jobs.stop(job.id);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(signal.aborted, true);
  assert.equal(jobs.get(job.id).phase, 'stopping');
  assert.equal(leases.state(`job:${job.id}`).status, 'active',
    'abort acknowledgement alone is not evidence that the adapter released the workspace');
  finish();
  await stopping;
  assert.equal(jobs.get(job.id).status, 'cancelled');
  assert.equal(leases.state(`job:${job.id}`).status, 'released');
});

test('relay decisions count every task and batch by controller role, not alias text', async t => {
  const cwd = workspace(t);
  const budget = createControllerBudget({
    cwd,
    controllerWorkId: 'controller-relay',
    maxCalls: 10,
    maxActiveMs: 10_000,
  });
  budget.recordRelay({
    role: 'execute',
    candidateId: 'alias-one',
    connectionId: 'connection-a',
    status: 'started',
  });
  assert.equal(budget.claimRelay({role: 'execute', candidateId: 'alias-one'}).accepted, false);
  assert.equal(budget.claimRelay({role: 'execute', candidateId: 'alias-two'}).accepted, false);
  assert.equal(budget.claimRelay({role: 'verify', candidateId: 'alias-one'}).accepted, true);
  const reopened = createControllerBudget({
    cwd,
    controllerWorkId: 'controller-relay',
    maxCalls: 10,
    maxActiveMs: 10_000,
  });
  assert.equal(reopened.claimRelay({role: 'execute', candidateId: 'alias-three'}).accepted, false);
});

for (const cleanupFails of [false, true]) {
  test(`dispatch keeps its writer until cleanup is confirmed (failure=${cleanupFails})`, async t => {
    const cwd = workspace(t);
    const leases = createExecutionLeases({cwd});
    const store = createConnectionStore({cwd});
    const connection = store.createConnection({
      schemaVersion: 1, displayName: 'cleanup-agent', kind: 'agent', enabled: true,
      allowedRoles: ['execute'], driverId: 'acp-stdio', driverVersion: '1',
      transport: 'stdio', launch: {executable: process.execPath, args: [], envRefs: {}},
    });
    let finishCleanup, cleanupStarted;
    const cleanup = new Promise(resolve => { finishCleanup = resolve; });
    const closing = new Promise(resolve => { cleanupStarted = resolve; });
    const driver = {
      async open() { return {status: 'ready'}; },
      async start() { return {terminal: {status: 'completed'}}; },
      async read() { return {events: [], cursor: 0}; },
      async cancel() { return {confirmed: false}; },
      async reconcile() { return {status: 'unknown'}; },
      async close() {
        cleanupStarted();
        await cleanup;
        if (cleanupFails) throw new Error('cleanup failed');
      },
      async continue() {}, async respond() {},
    };
    const drivers = {resolveDriver: () => driver};
    const registry = createAgentRegistry({store, drivers});
    const dispatcher = createDispatcher({cwd, store, registry, drivers, leases});
    t.after(async () => { finishCleanup(); await dispatcher.close(); });
    const receipt = dispatcher.submit({userId: 'user'}, {
      requestId: 'cleanup-test', controllerWorkId: 'cleanup-controller', workspaceRoot: cwd,
      tasks: [{taskId: 'cleanup-task', role: 'execute', connectionId: connection.id,
        revision: 1, goal: 'Complete work', allowedPaths: ['src'],
        acceptance: ['finished'], dependsOn: [], budgetMs: 5000}],
    });
    const taskId = receipt.taskIds[0];
    await closing;
    const next = leases.acquire({leaseId: 'next-writer', projectId: cwd,
      controllerId: 'next-controller', mode: 'write', allowedPaths: ['src']});
    try {
      assert.equal(next.status, 'queued');
      finishCleanup();
      for (let attempt = 0; attempt < 100 &&
        leases.state(`dispatch:${taskId}`).status === 'active'; attempt++) await tick();
      assert.equal(leases.state(`dispatch:${taskId}`).status, cleanupFails ? 'unknown' : 'released');
      assert.equal(leases.state(next.leaseId).status, cleanupFails ? 'queued' : 'active');
    } finally {
      finishCleanup();
    }
  });
}

test('stopping a legacy job queued behind another writer never calls its agent', async t => {
  const cwd = workspace(t), leases = createExecutionLeases({cwd});
  const blocker = leases.acquire({leaseId: 'legacy-blocker', projectId: cwd,
    controllerId: 'blocker', mode: 'write', allowedPaths: ['.']});
  let starts = 0;
  const jobs = createJobs({cwd, leases, budgetMs: null,
    createAgent: () => ({async handle() { starts++; }})});
  const job = jobs.submit({message: 'Wait for writer', requestId: 'queued-legacy'});
  t.after(() => jobs.close());
  for (let n = 0; n < 100 && leases.state(`job:${job.id}`)?.status !== 'queued'; n++) await tick();
  assert.equal(leases.state(`job:${job.id}`).status, 'queued');
  const stopping = jobs.stop(job.id);
  try {
  for (let n = 0; n < 100 && !jobs.get(job.id).finishedAt; n++) await tick();
  assert.ok(jobs.get(job.id).finishedAt, 'stop must finish without waiting for the other writer');
  await stopping;
  assert.equal(starts, 0);
  assert.equal(leases.state(`job:${job.id}`).status, 'released');
  } finally { leases.release(blocker.leaseId); }
});

test('unconfirmed legacy stop keeps the project writer locked after the job ends', async t => {
  const cwd = workspace(t), leases = createExecutionLeases({cwd});
  const jobs = createJobs({cwd, leases, budgetMs: null,
    createAgent: () => ({async handle() {
      throw Object.assign(new Error('native process may still be running'), {stopUnconfirmed: true});
    }})});
  t.after(() => jobs.close());
  const job = jobs.submit({message: 'Unknown stop', requestId: 'unknown-legacy'});
  for (let n = 0; n < 100 && !jobs.get(job.id).finishedAt; n++) await tick();
  assert.ok(jobs.get(job.id).finishedAt);
  assert.equal(leases.state(`job:${job.id}`).status, 'unknown');
  const next = leases.acquire({leaseId: 'after-unknown-legacy', projectId: cwd,
    controllerId: 'next', mode: 'write', allowedPaths: ['.']});
  assert.equal(next.status, 'queued');
});

test('exhausted controller budget fails before driver open and releases the unstarted writer', async t => {
  const cwd = workspace(t), leases = createExecutionLeases({cwd});
  const budget = createControllerBudget({cwd, controllerWorkId: 'exhausted', maxCalls: 1, maxActiveMs: 10000});
  const spent = budget.reserve({callId: 'previous', budgetMs: 100});
  budget.settle(spent.reservationId, {usedMs: 1});
  const store = createConnectionStore({cwd});
  const connection = store.createConnection({
    schemaVersion: 1, displayName: 'budget-agent', kind: 'agent', enabled: true,
    allowedRoles: ['execute'], driverId: 'acp-stdio', driverVersion: '1', transport: 'stdio',
    launch: {executable: process.execPath, args: [], envRefs: {}},
  });
  let opens = 0;
  const driver = {async open() { opens++; }, async start() {}, async read() {},
    async cancel() {}, async reconcile() {}, async close() {}, async continue() {}, async respond() {}};
  const drivers = {resolveDriver: () => driver}, registry = createAgentRegistry({store, drivers});
  const dispatcher = createDispatcher({cwd, store, registry, drivers, leases});
  t.after(() => dispatcher.close());
  const receipt = dispatcher.submit({userId: 'user'}, {
    requestId: 'exhausted', controllerWorkId: 'exhausted', workspaceRoot: cwd,
    tasks: [{taskId: 'blocked-by-budget', role: 'execute', connectionId: connection.id,
      revision: 1, goal: 'Never execute', allowedPaths: ['src'], acceptance: ['none'], dependsOn: [], budgetMs: 1000}],
  });
  const taskId = receipt.taskIds[0];
  for (let n = 0; n < 100 && dispatcher.get({userId: 'user'}, taskId).status === 'queued'; n++) await tick();
  const task = dispatcher.get({userId: 'user'}, taskId);
  assert.equal(task.status, 'failed');
  assert.equal(task.reasonCode, 'controller_budget_exhausted');
  assert.equal(opens, 0);
  assert.equal(leases.state(`dispatch:${taskId}`).status, 'released');
});

for (const scenario of ['owner', 'shutdown']) {
  test(`dispatch protects writer ownership during ${scenario}`, async t => {
    const cwd = workspace(t), leases = createExecutionLeases({cwd});
    const store = createConnectionStore({cwd});
    const connection = store.createConnection({schemaVersion: 1, displayName: 'owner-agent',
      kind: 'agent', enabled: true, allowedRoles: ['execute'], driverId: 'acp-stdio',
      driverVersion: '1', transport: 'stdio',
      launch: {executable: process.execPath, args: [], envRefs: {}}});
    let signal;
    const driver = {
      async open() { return {status: 'ready'}; },
      async start(_handle, input) { signal = input.signal; return {terminal: {status: 'waiting_user'}}; },
      async read() { return {events: [], cursor: 0}; },
      async cancel() { return {confirmed: false}; },
      async reconcile() { return {status: 'unknown'}; },
      async close() { throw new Error('shutdown not confirmed'); },
      async continue() { return new Promise(() => {}); }, async respond() {},
    };
    const drivers = {resolveDriver: () => driver}, registry = createAgentRegistry({store, drivers});
    const dispatcher = createDispatcher({cwd, store, registry, drivers, leases});
    t.after(() => dispatcher.close());
    const receipt = dispatcher.submit({userId: 'owner'}, {requestId: 'ownership',
      controllerWorkId: 'owned-controller', workspaceRoot: cwd,
      tasks: [{taskId: 'owned-task', role: 'execute', connectionId: connection.id, revision: 1,
        goal: 'Await input', allowedPaths: ['src'], acceptance: ['confirmed'], dependsOn: [], budgetMs: 5000}]});
    const taskId = receipt.taskIds[0];
    for (let n = 0; n < 100 && dispatcher.get({userId: 'owner'}, taskId).status !== 'waiting_user'; n++) await tick();
    assert.equal(dispatcher.get({userId: 'owner'}, taskId).status, 'waiting_user');
    if (scenario === 'owner') {
      await assert.rejects(dispatcher.stop({userId: 'other'}, 'owned-controller'), {code: 'task_not_found'});
      assert.equal(signal.aborted, false);
      assert.equal(leases.state(`dispatch:${taskId}`).status, 'active');
    } else {
      await dispatcher.close();
      assert.equal(leases.state(`dispatch:${taskId}`).status, 'unknown');
      assert.equal(dispatcher.get({userId: 'owner'}, taskId).status, 'execution_unknown');
    }
  });
}
