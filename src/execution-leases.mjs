import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {writeJson} from './store.mjs';

const TERMINAL = new Set(['released', 'failed']);
const ACTIVE = new Set(['active', 'stopping', 'unknown']);
const MODES = new Set(['read', 'write', 'coordinate']);

function leaseError(code, message) {
  return Object.assign(new Error(message), {code});
}

function pathContains(left, right) {
  const a = left.replace(/\\/g, '/').replace(/\/+$/, '');
  const b = right.replace(/\\/g, '/').replace(/\/+$/, '');
  if (a === '.' || b === '.') return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function overlap(left, right) {
  return left.allowedPaths.some(a => right.allowedPaths.some(b => pathContains(a, b)));
}

function conflicts(left, right) {
  if (left.projectId !== right.projectId) return false;
  if (left.mode === 'coordinate' || right.mode === 'coordinate') return false;
  if (left.mode === 'read' || right.mode === 'read') return false;
  return overlap(left, right);
}

function validate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw leaseError('invalid_lease', 'Lease input must be an object');
  if (typeof value.leaseId !== 'string' || !value.leaseId || value.leaseId.length > 200)
    throw leaseError('invalid_lease', 'leaseId is required');
  if (typeof value.projectId !== 'string' || !value.projectId || value.projectId.length > 200)
    throw leaseError('invalid_lease', 'projectId is required');
  if (typeof value.controllerId !== 'string' || !value.controllerId || value.controllerId.length > 200)
    throw leaseError('invalid_lease', 'controllerId is required');
  if (!MODES.has(value.mode))
    throw leaseError('invalid_lease', 'mode must be read, write or coordinate');
  if (!Array.isArray(value.allowedPaths) || !value.allowedPaths.length ||
    value.allowedPaths.some(item => typeof item !== 'string' || !item || item.length > 4096))
    throw leaseError('invalid_lease', 'allowedPaths must be non-empty strings');
  return {...value, allowedPaths: [...new Set(value.allowedPaths)]};
}

export function createExecutionLeases({cwd = process.cwd(), now = () => new Date()} = {}) {
  const root = path.resolve(cwd);
  const directory = path.join(root, '.agis', 'leases');
  const stateFile = path.join(directory, 'state.json');
  const lockFile = path.join(directory, 'state.lock');
  const timestamp = () => now().toISOString();
  const controllers = new Map();

  function empty() {
    return {schemaVersion: 1, leases: {}, controllers: {}};
  }

  function read() {
    try {
      const value = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!value || value.schemaVersion !== 1 || !value.leases || !value.controllers)
        throw new Error('invalid state');
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return empty();
      throw leaseError('lease_store_corrupt', 'Lease state is corrupt or unsupported; original retained');
    }
  }

  function transact(change) {
    fs.mkdirSync(directory, {recursive: true});
    let fd;
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') throw leaseError('lease_store_busy', 'Another lease update is in progress');
      throw error;
    }
    try {
      const state = read();
      const result = change(state);
      writeJson(stateFile, state);
      return structuredClone(result);
    } finally {
      try {fs.closeSync(fd);} catch {}
      try {fs.unlinkSync(lockFile);} catch {}
    }
  }

  function controllerRecord(state, controllerId) {
    return state.controllers[controllerId] ??= {
      controllerId,
      status: 'active',
      requestedAt: null,
      reason: null,
      leases: [],
      stoppedAt: null,
    };
  }

  function activeLeases(state) {
    return Object.values(state.leases).filter(item => ACTIVE.has(item.status));
  }

  function canActivate(state, candidate) {
    const controller = state.controllers[candidate.controllerId];
    if (['stopped', 'unknown'].includes(controller?.status)) return false;
    return !activeLeases(state).some(item =>
      item.leaseId !== candidate.leaseId && conflicts(item, candidate));
  }

  function drainQueued(state) {
    for (const item of Object.values(state.leases)) {
      if (item.status !== 'queued' || !canActivate(state, item)) continue;
      item.status = 'active';
      item.activatedAt = timestamp();
      item.updatedAt = item.activatedAt;
    }
  }

  function resolveActivated() {
    const state = read();
    for (const [leaseId, item] of [...controllers]) {
      if (leaseId.startsWith('runtime:')) continue;
      const lease = state.leases[leaseId];
      if (lease?.status !== 'active') continue;
      controllers.delete(leaseId);
      const activated = structuredClone(lease);
      const runtime = controllers.get(`runtime:${leaseId}`);
      if (runtime) {
        Object.defineProperty(activated, 'signal', {
          enumerable: false,
          value: runtime.abortController.signal,
        });
      }
      item.resolve(activated);
    }
  }

  function abortController(controllerId, reason) {
    const state = read();
    for (const [leaseId, item] of [...controllers]) {
      if (!leaseId.startsWith('runtime:')) continue;
      const lease = state.leases[leaseId.slice('runtime:'.length)];
      if (lease?.controllerId !== controllerId) continue;
      item.abortController.abort(Object.assign(new Error(reason), {code: 'controller_stopped'}));
    }
    for (const [leaseId, item] of [...controllers]) {
      if (leaseId.startsWith('runtime:')) continue;
      const lease = state.leases[leaseId];
      if (lease?.controllerId !== controllerId) continue;
      if (lease.status === 'queued') {
        item.reject(Object.assign(new Error(reason), {
          code: 'controller_stopped', leaseId,
        }));
      } else {
        item.resolve(structuredClone(lease));
      }
      controllers.delete(leaseId);
    }
  }

  function finalizeStoppedController(state, controllerId) {
    const controller = controllerRecord(state, controllerId);
    const pending = Object.values(state.leases).filter(item =>
      item.controllerId === controllerId && !TERMINAL.has(item.status));
    if (!pending.length && controller.requestedAt) {
      controller.status = 'stopped';
      controller.stoppedAt = timestamp();
    }
    return controller;
  }

  function visible(state, leaseId) {
    const lease = state.leases[leaseId];
    return lease ? structuredClone(lease) : null;
  }

  const api = {
    acquire(input) {
      const candidate = validate(input);
      const activation = transact(state => {
        const existing = state.leases[candidate.leaseId];
        if (existing && !TERMINAL.has(existing.status))
          throw leaseError('lease_exists', 'leaseId is already active or queued');
        const controller = controllerRecord(state, candidate.controllerId);
    if (controller.requestedAt || ['stopped', 'unknown', 'stopping'].includes(controller.status))
          throw leaseError('controller_stopped', 'Parent controller has already stopped');
    if (!controller.leases.includes(candidate.leaseId))
      controller.leases.push(candidate.leaseId);
        const active = canActivate(state, candidate);
        const lease = {
          ...candidate,
          status: active ? 'active' : 'queued',
          createdAt: timestamp(),
          updatedAt: timestamp(),
          activatedAt: active ? timestamp() : null,
          finishedAt: null,
          cancellation: null,
          evidence: null,
        };
        state.leases[lease.leaseId] = lease;
        controller.status = 'active';
        controller.stoppedAt = null;
        return structuredClone(lease);
      });
      const runtime = {abortController: new AbortController()};
      controllers.set(`runtime:${activation.leaseId}`, runtime);
      Object.defineProperty(activation, 'signal', {
        enumerable: false,
        value: runtime.abortController.signal,
      });
      return activation;
    },
    acquireAsync(input, {signal} = {}) {
      signal?.throwIfAborted();
      const candidate = validate(input);
      const state = read();
      const controller = state.controllers[candidate.controllerId];
      if (controller?.requestedAt || ['stopped', 'unknown', 'stopping'].includes(controller?.status))
        return Promise.reject(leaseError('controller_stopped', 'Parent controller has already stopped'));
      const existing = state.leases[candidate.leaseId];
      if (existing && !TERMINAL.has(existing.status)) {
        const runtime = new AbortController();
        if (existing.status === 'active') {
          const copy = structuredClone(existing);
          Object.defineProperty(existing, 'signal', {
            enumerable: false,
            value: runtime.signal,
          });
          controllers.set(`runtime:${existing.leaseId}`, {abortController: runtime});
          Object.defineProperty(copy, 'signal', {
            enumerable: false,
            value: runtime.signal,
          });
          return Promise.resolve(copy);
        }
        return new Promise((resolve, reject) => {
          controllers.set(existing.leaseId, {resolve, reject});
        });
      }
      const immediate = api.acquire(input);
      if (immediate.status === 'active') {
        return Promise.resolve(immediate);
      }
      let onAbort;
      const pending = new Promise((resolve, reject) => {
        controllers.set(immediate.leaseId, {resolve, reject});
        onAbort = () => {
          controllers.delete(immediate.leaseId);
          api.release(immediate.leaseId, {
            evidence: {reasonCode: 'queue_aborted_before_start'},
          });
          reject(signal.reason);
        };
        signal?.addEventListener('abort', onAbort, {once: true});
        if (signal?.aborted) onAbort();
      });
      return pending.finally(() => signal?.removeEventListener('abort', onAbort));
    },
    state(leaseId) {
      return visible(read(), leaseId);
    },
    list({projectId, controllerId} = {}) {
      return Object.values(read().leases)
        .filter(item => (!projectId || item.projectId === projectId) &&
          (!controllerId || item.controllerId === controllerId))
        .map(item => structuredClone(item));
    },
    requestStop(controllerId, {reason = 'user_stopped', cancellation = 'requested'} = {}) {
      const result = transact(state => {
        const controller = controllerRecord(state, controllerId);
        controller.status = cancellation === 'unknown' ? 'unknown' : 'stopping';
        controller.reason = String(reason).slice(0, 200);
        controller.requestedAt ||= timestamp();
        for (const lease of Object.values(state.leases)) {
          if (lease.controllerId !== controllerId || TERMINAL.has(lease.status)) continue;
          lease.status = 'stopping';
          lease.cancellation = cancellation;
          lease.updatedAt = timestamp();
        }
        return structuredClone(controller);
      });
      abortController(controllerId, String(reason));
      return {requested: true, ...result};
    },
    reconcile({leaseId, controllerId, processReleased = false, evidence = null} = {}) {
      const result = transact(state => {
        const lease = state.leases[leaseId];
        if (!lease) throw leaseError('lease_not_found', 'Unknown execution lease');
        if (controllerId && lease.controllerId !== controllerId)
          throw leaseError('lease_owner_mismatch', 'Lease belongs to another controller');
        if (processReleased === true) {
          lease.status = 'released';
          lease.finishedAt = timestamp();
          lease.updatedAt = lease.finishedAt;
        } else {
          lease.status = 'unknown';
          lease.updatedAt = timestamp();
        }
        lease.evidence = evidence == null ? lease.evidence : structuredClone(evidence);
        finalizeStoppedController(state, lease.controllerId);
        drainQueued(state);
        return lease;
      });
      for (const [activeId, activeLease] of Object.entries(read().leases)) {
        if (activeLease.status === 'released') controllers.delete(`runtime:${activeId}`);
      }
      resolveActivated();
      if (result.status === 'released') controllers.delete(`runtime:${leaseId}`);
      return result;
    },
    release(leaseId, {status = 'released', evidence = null} = {}) {
      const result = transact(state => {
        const lease = state.leases[leaseId];
        if (!lease) throw leaseError('lease_not_found', 'Unknown execution lease');
        const controller = controllerRecord(state, lease.controllerId);
        if (controller.requestedAt && !['released', 'failed'].includes(status))
          throw leaseError('controller_stopped', 'Stopped controller must be reconciled before release');
        if (lease.status === 'queued' && controller.requestedAt) {
          lease.status = 'released';
          lease.finishedAt = timestamp();
          lease.updatedAt = lease.finishedAt;
          lease.evidence = evidence == null ? lease.evidence : structuredClone(evidence);
          finalizeStoppedController(state, lease.controllerId);
          drainQueued(state);
          return lease;
        }
        if (lease.status === 'unknown' && status !== 'unknown')
          throw leaseError('lease_unknown', 'Unknown execution must be reconciled before release');
        lease.status = status === 'failed' ? 'failed' : 'released';
        lease.finishedAt = timestamp();
        lease.updatedAt = lease.finishedAt;
        lease.evidence = evidence == null ? lease.evidence : structuredClone(evidence);
        finalizeStoppedController(state, lease.controllerId);
        drainQueued(state);
        return lease;
      });
      for (const [activeId, activeLease] of Object.entries(read().leases)) {
        if (activeLease.status === 'released') controllers.delete(`runtime:${activeId}`);
      }
      resolveActivated();
      if (result.status === 'released') controllers.delete(`runtime:${leaseId}`);
      return result;
    },
    async waitForStop(controllerId) {
      const state = read();
      const controller = state.controllers[controllerId];
      if (!controller) throw leaseError('controller_not_found', 'Unknown controller');
      const active = Object.values(state.leases).filter(item =>
        item.controllerId === controllerId && !TERMINAL.has(item.status));
      if (!active.length) {
        controller.status = controller.status === 'unknown' ? 'unknown' : 'stopped';
        return structuredClone(controller);
      }
      return new Promise((resolve, reject) => {
        const check = () => {
          const next = read();
          const pending = Object.values(next.leases).filter(item =>
            item.controllerId === controllerId && !TERMINAL.has(item.status));
          if (!pending.length) resolve(structuredClone(next.controllers[controllerId]));
          else setTimeout(check, 10).unref?.();
        };
        setTimeout(check, 10).unref?.();
      });
    },
    async waitFor(leaseId, status, {timeoutMs = 1000} = {}) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
        throw leaseError('invalid_lease', 'timeoutMs must be a positive integer');
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const lease = api.state(leaseId);
        if (lease?.status === status) return lease;
        if (Date.now() >= deadline)
          throw leaseError('lease_wait_timeout', `Lease did not reach ${status}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    },
    close() {
      for (const item of controllers.values()) {
        if (typeof item.reject === 'function')
          item.reject(leaseError('lease_closed', 'Lease service closed'));
        else item.abortController.abort(leaseError('lease_closed', 'Lease service closed'));
      }
      controllers.clear();
    },
  };
  return Object.freeze(api);
}
