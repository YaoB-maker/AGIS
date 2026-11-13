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

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validState(value) {
  return record(value) && value.schemaVersion === 1 &&
    record(value.batches) && record(value.tasks) && record(value.responses) &&
    Object.entries(value.tasks).every(([id, task]) => record(task) && task.taskId === id &&
      record(task.pendingRequests) && record(task.responses) && Array.isArray(task.events) &&
      (task.promptGenerations === undefined || record(task.promptGenerations)) &&
      (task.quarantinedPendingRequests === undefined || record(task.quarantinedPendingRequests)) &&
      (task.pendingRequestsTrusted === undefined || typeof task.pendingRequestsTrusted === 'boolean'));
}

function validGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function callIdentity(task, value, binding = task.binding) {
  return {
    attemptId: value.attemptId ?? task.attempt?.attemptId ?? null,
    sessionId: value.sessionId ?? value.nativeSessionId ?? binding?.nativeSessionId ?? null,
    turnId: value.turnId ?? value.nativeTurnId ?? binding?.nativeTurnId ?? null,
    promptId: value.promptId,
  };
}

function sameCall(left, right) {
  return ['attemptId', 'sessionId', 'turnId'].every(key => left[key] === right[key]);
}

function currentCall(task, value, binding = task.binding) {
  const identity = callIdentity(task, value, binding);
  if (Object.values(identity).some(item => typeof item !== 'string' || !item)) return null;
  if (identity.attemptId !== task.attempt?.attemptId) return null;
  const session = task.binding?.nativeSessionId || binding?.nativeSessionId;
  const turn = task.binding?.nativeTurnId || binding?.nativeTurnId;
  if ((session && identity.sessionId !== session) || (turn && identity.turnId !== turn)) return null;
  return identity;
}

function generationRecord(task, identity) {
  const key = JSON.stringify([identity.attemptId, identity.sessionId, identity.turnId, identity.promptId]);
  return task.promptGenerations[key] ||= {...identity, highestGeneration: -1, settledGeneration: -1};
}

function applyPromptEvent(task, event, binding, {updatePending = true} = {}) {
  if (!['user_request', 'user_settled'].includes(event.type) || !validGeneration(event.generation)) return;
  const identity = currentCall(task, event, binding);
  if (!identity) return;
  const history = generationRecord(task, identity);
  if (event.generation < history.highestGeneration) return;
  history.highestGeneration = event.generation;
  if (event.type === 'user_settled') {
    history.settledGeneration = Math.max(history.settledGeneration, event.generation);
    const pending = task.pendingRequests[identity.promptId];
    if (updatePending && pending && sameCall(callIdentity(task, pending), identity) &&
        pending.generation <= event.generation) delete task.pendingRequests[identity.promptId];
    return;
  }
  if (!updatePending || event.generation <= history.settledGeneration) return;
  const previous = task.pendingRequests[identity.promptId];
  if (previous && sameCall(callIdentity(task, previous), identity) && previous.generation === event.generation) return;
  task.pendingRequests[identity.promptId] = {...clone(event), ...identity, generation: event.generation};
  if (!['stopping', 'cancelled', 'succeeded', 'failed', 'execution_unknown'].includes(task.status))
    task.status = 'waiting_user';
}

function preparePromptState(task) {
  const legacy = task.promptGenerations === undefined;
  task.promptGenerations ||= {};
  task.quarantinedPendingRequests ||= {};
  task.pendingRequestsTrusted ??= task.eventGap !== true;
  if (legacy) {
    for (const event of task.events) applyPromptEvent(task, event, task.binding, {updatePending:false});
    for (const pending of Object.values(task.pendingRequests)) {
      const identity = currentCall(task, pending);
      if (identity && validGeneration(pending.generation)) {
        const history = generationRecord(task, identity);
        history.highestGeneration = Math.max(history.highestGeneration, pending.generation);
      }
    }
  }
  if (!task.pendingRequestsTrusted) quarantinePending(task);
}

function quarantinePending(task) {
  task.pendingRequestsTrusted = false;
  task.quarantinedPendingRequests = {...task.quarantinedPendingRequests, ...task.pendingRequests};
  task.pendingRequests = {};
}

function requireReadOnlyEvidence(value) {
  if (!record(value?.evidence) || value.evidence.authoritative !== true || value.evidence.readOnly !== true)
    throw dispatchError('invalid_recovery_evidence', 'An authoritative read-only receipt or snapshot is required');
}

function requireRecoveryCall(task, value) {
  const binding = value?.binding;
  if (value?.attemptId !== task.attempt?.attemptId || !record(binding) ||
      typeof binding.nativeSessionId !== 'string' || !binding.nativeSessionId ||
      typeof binding.nativeTurnId !== 'string' || !binding.nativeTurnId ||
      binding.nativeSessionId !== task.binding?.nativeSessionId ||
      binding.nativeTurnId !== task.binding?.nativeTurnId)
    throw dispatchError('stale_response', 'Recovery evidence does not belong to the original native call');
}

function workspaceIdentity(workspaceRoot) {
  try {
    const realPath = fs.realpathSync(workspaceRoot);
    const stat = fs.statSync(realPath, {bigint:true});
    if (!stat.isDirectory()) throw new Error('not a directory');
    return {realPath:process.platform === 'win32' ? realPath.toLowerCase() : realPath,
      device:String(stat.dev), inode:String(stat.ino)};
  } catch {
    throw dispatchError('invalid_workspace', 'The accepted workspace must be an existing host directory');
  }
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
      for (const task of Object.values(value.tasks)) preparePromptState(task);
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

  function existingBatch(state, ownerId, input) {
    if (typeof ownerId !== 'string' || !ownerId)
      throw dispatchError('invalid_auth_context', 'Authenticated owner is required');
    if (!input || typeof input.requestId !== 'string' || !input.requestId ||
        typeof input.fingerprint !== 'string' || !input.fingerprint)
      throw dispatchError('invalid_dispatch', 'A normalized request identity is required');
    const existing = state.batches[`${ownerId}:${input.requestId}`];
    if (!existing) return null;
    if (existing.fingerprint !== input.fingerprint)
      throw dispatchError('request_conflict', 'requestId was already used for a different dispatch');
    return clone(existing.receipt);
  }

  function updateResponse(state, task, responseId, ack, reconciled = false) {
    const key = `${task.taskId}:${responseId}`;
    const response = state.responses[key] ?? task.responses[responseId];
    if (!response) throw dispatchError('response_not_found', 'Unknown response intent');
    const status = ack?.status === 'unknown' ? 'unknown' :
      ack?.accepted === true ? 'acknowledged' : ack?.accepted === false ? 'failed' : null;
    if (!status || (status === 'unknown' && ack.accepted === true))
      throw dispatchError('invalid_response_ack', 'A response acknowledgement must be explicit');
    if (response.status === 'acknowledged') {
      if (status !== 'acknowledged')
        throw dispatchError('response_conflict', 'A confirmed response cannot be downgraded');
      return response;
    }
    const updated = {
      ...response,
      accepted: status === 'unknown' ? null : ack.accepted === true,
      status,
      reasonCode: ack.reasonCode ?? null,
      acknowledgedAt: status === 'unknown' ? null : timestamp(),
      ...(status === 'unknown' ? {uncertainAt:timestamp()} : {}),
      ...(reconciled ? {reconciledAt:timestamp(), recoveryEvidence:clone(ack.evidence)} : {}),
    };
    state.responses[key] = updated;
    task.responses[responseId] = updated;
    task.updatedAt = timestamp();
    return updated;
  }

  return Object.freeze({
    cwd: root,
    getExistingBatch({ownerId, input}) {
      return existingBatch(read(), ownerId, input);
    },
    beginBatch({ownerId, input, snapshots}) {
      if (typeof ownerId !== 'string' || !ownerId)
        throw dispatchError('invalid_auth_context', 'Authenticated owner is required');
      if (!input || !Array.isArray(input.tasks) || !Array.isArray(snapshots) ||
        snapshots.length !== input.tasks.length)
        throw dispatchError('invalid_dispatch', 'Dispatch snapshots are incomplete');
      const key = `${ownerId}:${input.requestId}`;
      return transact(state => {
        const existing = existingBatch(state, ownerId, input);
        if (existing) return existing;
        const identity = workspaceIdentity(input.workspaceRoot);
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
            workspaceIdentity: clone(identity),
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
            pendingRequestsTrusted: true,
            quarantinedPendingRequests: {},
            promptGenerations: {},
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
        preparePromptState(task);
        if (gap === true || events.some(event => event.type === 'gap')) {
          task.eventGap = true;
          quarantinePending(task);
        }
        for (const event of events) {
          const stored = {
            ...clone(event),
            eventId: task.eventCursor + 1,
            attemptId: event.attemptId ?? task.attempt?.attemptId ?? null,
            recordedAt: timestamp(),
          };
          delete stored.sourceEventId;
          task.eventCursor = stored.eventId;
          task.events.push(stored);
          applyPromptEvent(task, stored, binding ?? task.binding, {updatePending:task.pendingRequestsTrusted});
        }
        if (task.events.length > 4096) {
          const removed = task.events.splice(0, task.events.length - 4096);
          task.firstAvailableEventId = removed.at(-1).eventId + 1;
          // Client history truncation does not invalidate the complete host-side pending state.
          task.eventGap = true;
        }
        if (Number.isSafeInteger(cursor) && cursor >= 0)
          task.driverCursor = Math.max(task.driverCursor ?? 0, cursor);
        if (terminal) task.terminal = clone(terminal);
        if (binding) task.binding = {...(task.binding ?? {}), ...clone(binding)};
        task.updatedAt = timestamp();
        return task;
      });
    },
    reconcilePendingRequests(taskId, snapshot) {
      requireReadOnlyEvidence(snapshot);
      if (snapshot.complete !== true || !Array.isArray(snapshot.pendingRequests))
        throw dispatchError('invalid_recovery_evidence', 'A complete pending-request snapshot is required');
      return transact(state => {
        const task = requireTask(state, taskId);
        preparePromptState(task);
        requireRecoveryCall(task, snapshot);
        if (snapshot.expectedEventCursor !== undefined &&
            (!validGeneration(snapshot.expectedEventCursor) || snapshot.expectedEventCursor !== task.eventCursor))
          throw dispatchError('stale_snapshot', 'New events arrived after the recovery snapshot was requested');
        const live = new Map();
        for (const request of snapshot.pendingRequests) {
          const event = {...clone(request), type:'user_request', attemptId:request.attemptId ?? snapshot.attemptId};
          const identity = currentCall(task, event, snapshot.binding);
          if (!identity || !validGeneration(event.generation) || live.has(identity.promptId))
            throw dispatchError('invalid_recovery_evidence', 'Pending-request snapshot contains invalid native bindings');
          const history = generationRecord(task, identity);
          if (event.generation < history.highestGeneration || event.generation <= history.settledGeneration)
            throw dispatchError('stale_response', 'Pending-request snapshot contains an obsolete generation');
          live.set(identity.promptId, {...event,...identity});
        }
        const active = {attemptId:snapshot.attemptId,sessionId:snapshot.binding.nativeSessionId,
          turnId:snapshot.binding.nativeTurnId};
        for (const history of Object.values(task.promptGenerations)) {
          if (sameCall(history, active) && !live.has(history.promptId))
            history.settledGeneration = Math.max(history.settledGeneration, history.highestGeneration);
        }
        task.pendingRequests = {};
        task.quarantinedPendingRequests = {};
        for (const event of live.values()) applyPromptEvent(task, event, snapshot.binding);
        task.pendingRequestsTrusted = true;
        task.pendingSnapshotEvidence = {...clone(snapshot.evidence),attemptId:snapshot.attemptId,
          binding:clone(snapshot.binding),checkedAt:timestamp()};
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
        preparePromptState(task);
        if (!task.pendingRequestsTrusted)
          throw dispatchError('response_state_unconfirmed', 'Pending requests require an authoritative snapshot');
        const pending = task.pendingRequests[response.promptId];
        const identity = currentCall(task, response);
        if (!pending || !identity || response.attemptId !== task.attempt?.attemptId ||
            !validGeneration(response.generation) || response.generation !== pending.generation ||
            !sameCall(callIdentity(task, pending), identity))
          throw dispatchError('stale_response', 'Response no longer belongs to the active native question');
        const history = generationRecord(task, identity);
        if (response.generation !== history.highestGeneration || response.generation <= history.settledGeneration)
          throw dispatchError('stale_response', 'Response generation is no longer current');
        if (Object.values(task.responses).some(previous =>
          ['intent', 'unknown', 'acknowledged'].includes(previous.status) &&
          previous.promptId === response.promptId && previous.generation === response.generation &&
          sameCall(callIdentity(task, previous), identity)))
          throw dispatchError('response_pending', 'This native question already has a response intent');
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
      return transact(state => updateResponse(state, requireTask(state, taskId), responseId, ack));
    },
    reconcileResponse(taskId, responseId, ack) {
      requireReadOnlyEvidence(ack);
      return transact(state => {
        const task = requireTask(state, taskId);
        const response = state.responses[`${taskId}:${responseId}`] ?? task.responses[responseId];
        if (!response) throw dispatchError('response_not_found', 'Unknown response intent');
        if (ack.attemptId !== response.attemptId || ack.promptId !== response.promptId ||
            ack.generation !== response.generation ||
            ack.binding?.nativeSessionId !== response.nativeSessionId ||
            ack.binding?.nativeTurnId !== response.nativeTurnId)
          throw dispatchError('stale_response', 'Response receipt belongs to a different native question');
        return updateResponse(state, task, responseId, ack, true);
      });
    },
    listResponses(taskId) {
      return clone(Object.values(requireTask(read(), taskId).responses));
    },
    getResponse(taskId, responseId) {
      const state = read();
      return state.responses[`${taskId}:${responseId}`]
        ? clone(state.responses[`${taskId}:${responseId}`]) : null;
    },
  });
}
