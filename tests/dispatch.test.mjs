import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createConnectionStore} from '../src/agents/connection-store.mjs';
import {createAgentRegistry} from '../src/agents/registry.mjs';
import {createDriverRegistry} from '../src/agents/driver-registry.mjs';
import {createDispatchInput} from '../src/dispatch-contract.mjs';
import {createDispatchStore} from '../src/dispatch-store.mjs';
import {createDispatcher} from '../src/dispatch.mjs';

const acpFixture = fileURLToPath(new URL('./fixtures/agents/acp-agent.mjs', import.meta.url));

async function removeWorkspace(cwd) {
  let last;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.rmSync(cwd, {recursive: true, force: true});
      return;
    } catch (error) {
      last = error;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  throw last;
}

function connection(displayName, patch = {}) {
  return {
    schemaVersion: 1,
    displayName,
    kind: 'agent',
    enabled: true,
    allowedRoles: ['execute'],
    driverId: 'acp-stdio',
    driverVersion: '1',
    transport: 'stdio',
    launch: {
      executable: process.execPath,
      args: [acpFixture],
      envRefs: {AGENT_NAME: `env:${displayName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_AGENT`},
    },
    ...patch,
  };
}

function setup(t, {driverPatch, envPatch = {}} = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-'));
  const store = createConnectionStore({cwd});
  const base = createDriverRegistry().resolveDriver('acp-stdio');
  const counts = {plannerCalls: 0, driverCalls: 0, startCalls: 0, respondCalls: 0, closeCalls: 0};
  const driver = {
    ...base,
    async open(snapshot, context) {
      counts.driverCalls++;
      return base.open(snapshot, context);
    },
    async start(handle, request) {
      counts.startCalls++;
      return base.start(handle, request);
    },
    async respond(handle, request) {
      counts.respondCalls++;
      return base.respond(handle, request);
    },
    async close(handle) {
      counts.closeCalls++;
      return base.close(handle);
    },
    ...driverPatch,
  };
  const drivers = {resolveDriver: () => driver};
  const registry = createAgentRegistry({store, drivers});
  const dispatchStore = createDispatchStore({cwd});
  const dispatcher = createDispatcher({
    cwd, store, registry, drivers, dispatchStore,
    env: {...process.env, 'TASK_ONE_AGENT': 'dispatch-agent', ...envPatch},
    planner: () => { counts.plannerCalls++; throw new Error('planner must not run'); },
  });
  t.after(async () => {
    await dispatcher.close();
    await removeWorkspace(cwd);
  });
  return {cwd, store, registry, dispatchStore, dispatcher, counts};
}

function input(patch = {}) {
  return {
    requestId: 'request-one',
    controllerWorkId: 'controller-one',
    workspaceRoot: patch.workspaceRoot ?? process.cwd(),
    tasks: [{
      taskId: 'task-one',
      role: 'execute',
      connectionId: patch.connectionId,
      revision: patch.revision ?? 1,
      goal: 'Run the exact requested task',
      allowedPaths: ['src'],
      acceptance: ['Return the exact task result'],
      dependsOn: [],
      budgetMs: 5000,
      ...patch.task,
    }],
  };
}

test('submit freezes the selected connection and calls only that driver, never a planner', async t => {
  const {cwd, store, dispatcher, dispatchStore, counts} = setup(t);
  const created = store.createConnection(connection('dispatch', {
    launch: {
      executable: process.execPath,
      args: [acpFixture],
      envRefs: {AGENT_NAME: 'env:TASK_ONE_AGENT'},
    },
  }));
  const receipt = await dispatcher.submit({userId: 'local-user'}, input({
    workspaceRoot: cwd, connectionId: created.id,
  }));
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.taskIds.length, 1);
  const taskId = receipt.taskIds[0];
  let result;
  for (let attempt = 0; attempt < 100; attempt++) {
    result = dispatcher.get({userId: 'local-user'}, taskId);
    if (['succeeded', 'failed', 'execution_unknown', 'cancelled'].includes(result.status)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(result.status, 'succeeded');
  assert.equal(result.terminal.status, 'completed');
  assert.equal(result.binding.connectionId, created.id);
  assert.equal(result.binding.revision, 1);
  assert.equal(result.binding.nativeSessionId, 'session-dispatch-agent');
  assert.match(result.binding.nativeTurnId, /^[a-f0-9-]{36}$/);
  assert.equal(result.budget.status, 'settled');
  assert.ok(result.budget.usedMs >= 0);
  const reopened = createDispatchStore({cwd: dispatchStore.cwd}).get(taskId);
  assert.equal(reopened.binding.nativeSessionId, result.binding.nativeSessionId);
  assert.equal(reopened.binding.nativeTurnId, result.binding.nativeTurnId);
  assert.equal(reopened.budget.status, 'settled');
  assert.equal(counts.driverCalls, 1);
  assert.equal(counts.startCalls, 1);
  assert.equal(counts.plannerCalls, 0);
});

test('same requestId and payload reuses a receipt; different payload conflicts', async t => {
  const {store, dispatcher} = setup(t, {driverPatch: {
    async open() {
      return {status: 'handshake_ok'};
    },
    async start() {
      return {nativeSessionId: 'native-session', terminal: {type: 'terminal', status: 'completed'}};
    },
    async read() { return {events: [], cursor: 0, gap: false, terminal: true}; },
    async close() {},
  }});
  const created = store.createConnection(connection('reuse'));
  const value = input({connectionId: created.id});
  const first = await dispatcher.submit({userId: 'local-user'}, value);
  const second = await dispatcher.submit({userId: 'local-user'}, value);
  assert.deepEqual(second, first);
  assert.throws(() => dispatcher.submit({userId: 'local-user'}, {
    ...value, tasks: [{...value.tasks[0], goal: 'A different request'}],
  }), error => error.code === 'request_conflict');
});

test('unknown revision, role and connection are rejected before driver start', async t => {
  const {store, dispatcher, counts} = setup(t);
  const created = store.createConnection(connection('reject'));
  const badInputs = [
    input({connectionId: 'missing-connection'}),
    input({connectionId: created.id, revision: 2}),
    input({connectionId: created.id, task: {role: 'verify'}}),
  ];
  for (const value of badInputs) {
    assert.throws(() => dispatcher.submit({userId: 'local-user'}, value));
  }
  assert.equal(counts.driverCalls, 0);
});

test('read returns cursor-bounded events and terminal results can be re-read after restart', async t => {
  const {store, dispatcher, dispatchStore, counts} = setup(t, {driverPatch: {
    async open() { return {status: 'handshake_ok'}; },
    async start() {
      return {nativeSessionId: 'native-session', nativeTurnId: 'native-turn',
        terminal: {type: 'terminal', status: 'completed', reasonCode: null}};
    },
    async read(handle, {cursor = 0} = {}) {
      const events = [{eventId: 1, type: 'progress'}, {eventId: 2, type: 'terminal'}];
      return {events: events.filter(event => event.eventId > cursor),
        cursor: events.at(-1)?.eventId ?? 0, gap: false, terminal: true};
    },
    async close() {},
  }});
  const created = store.createConnection(connection('cursor'));
  const receipt = await dispatcher.submit({userId: 'local-user'}, input({connectionId: created.id}));
  const taskId = receipt.taskIds[0];
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = dispatcher.get({userId: 'local-user'}, taskId);
    if (state.status === 'succeeded') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const page = await dispatcher.wait({userId: 'local-user'}, taskId, {cursor: 0, timeoutMs: 1});
  assert.equal(page.cursor, 2);
  assert.deepEqual(page.events.map(event => event.eventId), [1, 2]);
  const later = await dispatcher.wait({userId: 'local-user'}, taskId, {cursor: 1, timeoutMs: 1});
  assert.equal(later.cursor, 2);
  assert.deepEqual(later.events.map(event => event.eventId), [2]);
  const reopened = createDispatchStore({cwd: dispatchStore.cwd});
  const persisted = reopened.get(taskId);
  assert.equal(persisted.status, 'succeeded');
  assert.equal(persisted.terminal.status, 'completed');
  assert.ok(persisted.binding.nativeSessionId);
});

test('respond binds the native request, persists intent before driver.respond and deduplicates by responseId', async t => {
  const {store, dispatcher, dispatchStore, counts} = setup(t, {
    envPatch: {PERMISSION_REQUIRED: '1'},
  });
  const created = store.createConnection(connection('respond', {
    launch: {
      executable: process.execPath,
      args: [acpFixture],
      envRefs: {
        AGENT_NAME: 'env:TASK_ONE_AGENT',
        AGENT_REQUIRE_PERMISSION: 'env:PERMISSION_REQUIRED',
      },
    },
  }));
  const receipt = await dispatcher.submit({userId: 'local-user'}, input({connectionId: created.id}));
  const taskId = receipt.taskIds[0];
  let waiting;
  for (let attempt = 0; attempt < 100; attempt++) {
    waiting = dispatcher.get({userId: 'local-user'}, taskId);
    if (waiting.status === 'waiting_user' && waiting.pendingRequests.length) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(waiting.status, 'waiting_user');
  assert.equal(waiting.pendingRequests.length, 1);
  assert.ok(waiting.binding.nativeSessionId);
  assert.ok(waiting.binding.nativeTurnId);
  const waitingEvents = await dispatcher.wait(
    {userId: 'local-user'}, taskId, {cursor: 0, timeoutMs: 1});
  assert.equal(
    waitingEvents.events.filter(event => event.type === 'user_request').length, 1);
  const pending = waiting.pendingRequests[0];
  const value = {
    taskId,
    attemptId: waiting.attempt.attemptId,
    promptId: pending.promptId,
    generation: pending.generation,
    responseId: 'response-1',
    answer: {id: 'allow-once'},
  };
  await assert.rejects(dispatcher.respond({userId: 'local-user'}, {
    ...value, attemptId: 'wrong-attempt',
  }), error => error.code === 'stale_response');
  await assert.rejects(dispatcher.respond({userId: 'local-user'}, {
    ...value, generation: value.generation + 1,
  }), error => error.code === 'stale_response');
  assert.equal(counts.respondCalls, 0);
  const ack = await dispatcher.respond({userId: 'local-user'}, value);
  assert.equal(ack.accepted, true);
  let completed;
  for (let attempt = 0; attempt < 100; attempt++) {
    completed = dispatcher.get({userId: 'local-user'}, taskId);
    if (completed.status === 'succeeded') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(completed.status, 'succeeded');
  const repeated = await dispatcher.respond({userId: 'local-user'}, value);
  assert.deepEqual(
    {responseId: repeated.responseId, taskId: repeated.taskId,
      accepted: repeated.accepted, status: repeated.status},
    {responseId: ack.responseId, taskId: ack.taskId,
      accepted: ack.accepted, status: ack.status});
  assert.equal(repeated.acknowledgedAt, ack.acknowledgedAt);
  assert.equal(counts.respondCalls, 1);
  assert.equal(dispatcher.getResponse({userId: 'local-user'}, taskId, 'response-1').accepted, true);
  const reopened = createDispatchStore({cwd: dispatchStore.cwd});
  assert.equal(reopened.getResponse(taskId, 'response-1').accepted, true);
  await assert.rejects(dispatcher.respond({userId: 'local-user'}, {...value, answer: {id: 'deny'}}),
    error => error.code === 'response_conflict');
  assert.equal(counts.respondCalls, 1);
});

test('restart never repeats a business dispatch after an attempt intent is persisted', async t => {
  const windows = [
    ['attempt persisted before open', {status: 'running', phase: 'intent_persisted'}],
    ['native request accepted before binding', {status: 'running', phase: 'start_accepted'}],
    ['terminal observed before host persistence', {status: 'running', phase: 'terminal_received'}],
  ];
  for (const [name, patch] of windows) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-recovery-'));
    const store = createConnectionStore({cwd});
    const created = store.createConnection(connection(`recovery-${windows.indexOf(windows.find(row => row[0] === name))}`));
    const counts = {open: 0, start: 0};
    const drivers = {
      resolveDriver() {
        return {
          async open() {
            counts.open++;
            return {status: 'handshake_ok'};
          },
          async start() {
            counts.start++;
            return {terminal: {type: 'terminal', status: 'completed'}};
          },
          async read() { return {events: [], cursor: 0, gap: false, terminal: true}; },
          async respond() { return {accepted: true}; },
          async continue(_handle, run) { return run; },
          async cancel() { return {requested: true}; },
          async reconcile() { return {status: 'unknown'}; },
          async close() {},
        };
      },
    };
    const registry = createAgentRegistry({store, drivers});
    const dispatchStore = createDispatchStore({cwd});
    const raw = input({workspaceRoot: cwd, connectionId: created.id});
    const normalized = createDispatchInput(raw);
    const snapshot = registry.freezeConnection(created.id, 1, {role: 'execute'});
    const receipt = dispatchStore.beginBatch({
      ownerId: 'local-user', input: normalized, snapshots: [snapshot],
    });
    const taskId = receipt.taskIds[0];
    const startedAt = new Date().toISOString();
    dispatchStore.updateTask(taskId, task => {
      task.status = patch.status;
      task.startedAt = startedAt;
      task.attempt = {
        attemptId: `attempt-${windows.indexOf(windows.find(row => row[0] === name))}`,
        status: 'running',
        phase: patch.phase,
        startedAt,
        finishedAt: null,
      };
      task.binding = {
        driverId: 'acp-stdio',
        driverVersion: '1',
        connectionId: created.id,
        revision: 1,
        fingerprint: snapshot.fingerprint,
        nativeSessionId: patch.phase === 'terminal_received' ? 'native-session' : null,
        nativeTurnId: patch.phase === 'terminal_received' ? 'native-turn' : null,
      };
    });
    const dispatcher = createDispatcher({cwd, store, registry, drivers, dispatchStore, env: process.env});
    t.after(async () => {
      await dispatcher.close();
      await removeWorkspace(cwd);
    });
    await dispatcher.submit({userId: 'local-user'}, raw);
    const recovered = dispatcher.get({userId: 'local-user'}, taskId);
    assert.equal(recovered.status, 'execution_unknown', name);
    assert.equal(recovered.reasonCode, 'host_restarted_during_attempt', name);
    assert.equal(recovered.budget.status, 'charged_after_restart', name);
    assert.equal(counts.open, 0, name);
    assert.equal(counts.start, 0, name);
  }
});

test('an accepted batch persisted before launch resumes once and settles its reservation', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-queued-'));
  const store = createConnectionStore({cwd});
  const created = store.createConnection(connection('queued'));
  const counts = {open: 0, start: 0};
  const drivers = {
    resolveDriver() {
      return {
        async open() {
          counts.open++;
          return {status: 'handshake_ok'};
        },
        async start() {
          counts.start++;
          return {nativeSessionId: 'native-session', nativeTurnId: 'native-turn',
            terminal: {type: 'terminal', status: 'completed'}};
        },
        async read() { return {events: [], cursor: 0, gap: false, terminal: true}; },
        async respond() { return {accepted: true}; },
        async continue(_handle, run) { return run; },
        async cancel() { return {requested: true}; },
        async reconcile() { return {status: 'unknown'}; },
        async close() {},
      };
    },
  };
  const registry = createAgentRegistry({store, drivers});
  const dispatchStore = createDispatchStore({cwd});
  const raw = input({workspaceRoot: cwd, connectionId: created.id});
  const normalized = createDispatchInput(raw);
  const snapshot = registry.freezeConnection(created.id, 1, {role: 'execute'});
  const receipt = dispatchStore.beginBatch({
    ownerId: 'local-user', input: normalized, snapshots: [snapshot],
  });
  const taskId = receipt.taskIds[0];
  assert.equal(dispatchStore.get(taskId).budget.status, 'reserved');
  const dispatcher = createDispatcher({cwd, store, registry, drivers, dispatchStore, env: process.env});
  t.after(async () => {
    await dispatcher.close();
    await removeWorkspace(cwd);
  });
  const repeated = await dispatcher.submit({userId: 'local-user'}, raw);
  assert.deepEqual(repeated, receipt);
  let task;
  for (let attempt = 0; attempt < 100; attempt++) {
    task = dispatcher.get({userId: 'local-user'}, taskId);
    if (task.status === 'succeeded') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(task.status, 'succeeded');
  assert.equal(task.budget.status, 'settled');
  assert.ok(task.budget.usedMs >= 0);
  assert.equal(counts.open, 1);
  assert.equal(counts.start, 1);
  await dispatcher.submit({userId: 'local-user'}, raw);
  assert.equal(counts.open, 1);
  assert.equal(counts.start, 1);
});

test('task budget expires while waiting for permission and never resumes the native turn', async t => {
  const {store, dispatcher, counts} = setup(t, {
    envPatch: {PERMISSION_REQUIRED: '1'},
  });
  const created = store.createConnection(connection('waiting-budget', {
    launch: {
      executable: process.execPath,
      args: [acpFixture],
      envRefs: {
        AGENT_NAME: 'env:TASK_ONE_AGENT',
        AGENT_REQUIRE_PERMISSION: 'env:PERMISSION_REQUIRED',
      },
    },
  }));
  const receipt = await dispatcher.submit({userId: 'local-user'}, input({
    connectionId: created.id,
    task: {budgetMs: 80},
  }));
  const taskId = receipt.taskIds[0];
  let task;
  for (let attempt = 0; attempt < 100; attempt++) {
    task = dispatcher.get({userId: 'local-user'}, taskId);
    if (task.status === 'execution_unknown') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(task.status, 'execution_unknown');
  assert.equal(task.reasonCode, 'task_budget_exhausted');
  assert.equal(task.budget.status, 'charged_unknown');
  assert.equal(counts.respondCalls, 0);
});
