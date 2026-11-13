import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {writeJson} from './store.mjs';
import {dispatchError} from './dispatch-contract.mjs';

function clone(value) {
  return structuredClone(value);
}

function emptyState() {
  return {schemaVersion: 1, batches: {}, tasks: {}, responses: {}};
}

function validState(value) {
  return value && typeof value === 'object' && value.schemaVersion === 1 &&
    value.batches && typeof value.batches === 'object' && !Array.isArray(value.batches) &&
    value.tasks && typeof value.tasks === 'object' && !Array.isArray(value.tasks) &&
    value.responses && typeof value.responses === 'object' && !Array.isArray(value.responses);
}

export function createDispatchStore({cwd = process.cwd(), now = () => new Date()} = {}) {
  const root = path.resolve(cwd);
  const directory = path.join(root, '.agis', 'dispatch');
  const file = path.join(directory, 'state.json');
  const lock = path.join(directory, 'state.lock');
  const timestamp = () => now().toISOString();

  function read() {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!validState(value))
        throw new Error('Invalid dispatch state');
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      throw dispatchError('dispatch_store_corrupt',
        'Dispatch state is corrupt or unsupported; original retained');
    }
  }

  function transact(change) {
    fs.mkdirSync(directory, {recursive: true});
    let fd;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST')
        throw dispatchError('dispatch_store_busy', 'Another dispatch update is in progress');
      throw error;
    }
    try {
      const state = read();
      const result = change(state);
      writeJson(file, state);
      return clone(result);
    } finally {
      try {fs.closeSync(fd);} catch {}
      try {fs.unlinkSync(lock);} catch {}
    }
  }

  function requireTask(state, taskId) {
    const task = state.tasks[String(taskId)];
    if (!task) throw dispatchError('task_not_found', 'Unknown dispatch task');
    return task;
  }

  return Object.freeze({
    cwd: root,
    beginBatch({ownerId, input, snapshots}) {
      if (typeof ownerId !== 'string' || !ownerId)
        throw dispatchError('invalid_auth_context', 'Authenticated owner is required');
      if (!input || !Array.isArray(input.tasks) || !Array.isArray(snapshots) ||
        snapshots.length !== input.tasks.length)
        throw dispatchError('invalid_dispatch', 'Dispatch snapshots are incomplete');
      const key = `${ownerId}:${input.requestId}`;
      return transact(state => {
        const existing = state.batches[key];
        if (existing) {
          if (existing.fingerprint !== input.fingerprint)
            throw dispatchError('request_conflict', 'requestId was already used for a different dispatch');
          return existing.receipt;
        }
        const batchId = crypto.randomUUID();
        const logicalToHost = new Map();
        const tasks = input.tasks.map((task, index) => {
          const taskId = crypto.randomUUID();
          logicalToHost.set(task.taskId, taskId);
          return {
            schemaVersion: 1,
            taskId,
            batchId,
            requestId: input.requestId,
            ownerId,
            controllerWorkId: input.controllerWorkId,
            logicalTaskId: task.taskId,
            role: task.role,
            connectionId: task.connectionId,
            revision: task.revision,
            goal: task.goal,
            allowedPaths: [...task.allowedPaths],
            acceptance: [...task.acceptance],
            dependsOn: [...task.dependsOn],
            budgetMs: task.budgetMs,
            budget: {
              reservationId: crypto.randomUUID(),
              maxMs: task.budgetMs,
              reservedMs: task.budgetMs,
              usedMs: 0,
              status: 'reserved',
              startedAt: null,
              finishedAt: null,
            },
            cwd: input.workspaceRoot,
            snapshot: clone(snapshots[index]),
            status: 'queued',
            reasonCode: null,
            acceptedAt: timestamp(),
            createdAt: timestamp(),
            updatedAt: timestamp(),
            attempt: null,
            binding: null,
            terminal: null,
            pendingRequests: {},
            responses: {},
            events: [],
            firstAvailableEventId: 1,
            eventCursor: 0,
            eventGap: false,
          };
        });
        for (const task of tasks) {
          task.dependsOn = task.dependsOn.map(id => logicalToHost.get(id));
          state.tasks[task.taskId] = task;
        }
        const receipt = {
          requestId: input.requestId,
          batchId,
          taskIds: tasks.map(task => task.taskId),
          status: 'accepted',
          acceptedAt: timestamp(),
        };
        state.batches[key] = {
          fingerprint: input.fingerprint,
          receipt,
          logicalTaskIds: tasks.map(task => task.logicalTaskId),
        };
        return receipt;
      });
    },
    get(taskId) {
      const task = read().tasks[String(taskId)];
      return task ? clone(task) : null;
    },
    list() {
      return clone(Object.values(read().tasks));
    },
    updateTask(taskId, change) {
      if (typeof change !== 'function')
        throw dispatchError('invalid_dispatch', 'Task update must be a function');
      return transact(state => {
        const task = requireTask(state, taskId);
        change(task);
        task.updatedAt = timestamp();
        return task;
      });
    },
    appendEvents(taskId, {events = [], cursor, gap = false, terminal = null, binding = null}) {
      return transact(state => {
        const task = requireTask(state, taskId);
        for (const event of events) {
          const stored = {
            ...clone(event),
            eventId: task.eventCursor + 1,
            attemptId: task.attempt?.attemptId ?? null,
            recordedAt: timestamp(),
          };
          delete stored.sourceEventId;
          task.eventCursor = stored.eventId;
          task.events.push(stored);
          if (stored.type === 'user_request') {
            task.pendingRequests[stored.promptId] = {
              promptId: stored.promptId,
              generation: stored.generation,
              requestId: stored.requestId ?? null,
              sessionId: stored.sessionId ?? binding?.nativeSessionId ?? null,
              turnId: stored.turnId ?? binding?.nativeTurnId ?? null,
              kind: stored.kind ?? null,
            };
            if (!['stopping', 'cancelled', 'succeeded', 'failed', 'execution_unknown'].includes(task.status))
              task.status = 'waiting_user';
          }
          if (stored.type === 'user_settled' && stored.promptId)
            delete task.pendingRequests[stored.promptId];
        }
        if (task.events.length > 4096) {
          const removed = task.events.splice(0, task.events.length - 4096);
          task.firstAvailableEventId = removed.at(-1).eventId + 1;
          task.eventGap = true;
        }
        if (Number.isSafeInteger(cursor) && cursor >= 0)
          task.driverCursor = Math.max(task.driverCursor ?? 0, cursor);
        if (gap) task.eventGap = true;
        if (terminal) task.terminal = clone(terminal);
        if (binding) task.binding = {...(task.binding ?? {}), ...clone(binding)};
        task.updatedAt = timestamp();
        return task;
      });
    },
    reserveResponse(taskId, response) {
      return transact(state => {
        const task = requireTask(state, taskId);
        const key = response.responseId;
        const existing = state.responses[`${taskId}:${key}`] ?? task.responses[key];
        if (existing) {
          if (existing.fingerprint !== response.fingerprint)
            throw dispatchError('response_conflict',
              'responseId was already used for a different response');
          return {existing: true, response: clone(existing)};
        }
        const intent = {
          ...clone(response),
          taskId,
          status: 'intent',
          accepted: false,
          persistedAt: timestamp(),
          acknowledgedAt: null,
          reasonCode: 'response_intent_persisted',
        };
        state.responses[`${taskId}:${key}`] = intent;
        task.responses[key] = intent;
        task.updatedAt = timestamp();
        return {existing: false, response: clone(intent)};
      });
    },
    acknowledgeResponse(taskId, responseId, ack) {
      return transact(state => {
        const task = requireTask(state, taskId);
        const key = `${taskId}:${responseId}`;
        const response = state.responses[key] ?? task.responses[responseId];
        if (!response) throw dispatchError('response_not_found', 'Unknown response intent');
        const updated = {
          ...response,
          ...clone(ack),
          taskId,
          responseId,
          status: ack?.accepted === true ? 'acknowledged' : 'failed',
          acknowledgedAt: timestamp(),
        };
        state.responses[key] = updated;
        task.responses[responseId] = updated;
        task.updatedAt = timestamp();
        return updated;
      });
    },
    getResponse(taskId, responseId) {
      const state = read();
      return state.responses[`${taskId}:${responseId}`]
        ? clone(state.responses[`${taskId}:${responseId}`]) : null;
    },
  });
}
