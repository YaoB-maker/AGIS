import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {writeJson} from './store.mjs';

const budgets = new AsyncLocalStorage();

/** Share one instance across projects. Active slots last until work actually settles. */
export function createInvocationLimiter({ limit = 2 } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
  let active = 0, closed = false;
  const queue = [];
  const closedError = () => Object.assign(new Error('Invocation limiter is closed'), { code: 'INVOCATION_LIMITER_CLOSED' });
  const abortError = signal => signal.reason ?? new DOMException('Invocation cancelled', 'AbortError');
  const drain = () => {
    while (!closed && active < limit && queue.length) {
      const entry = queue.shift();
      entry.signal?.removeEventListener('abort', entry.onAbort);
      if (entry.signal?.aborted) { entry.reject(abortError(entry.signal)); continue; }
      active++;
      Promise.resolve().then(() => {
        if (entry.signal?.aborted) throw abortError(entry.signal);
        return entry.work();
      }).then(value => { active--; drain(); entry.resolve(value); }, error => { active--; drain(); entry.reject(error); });
    }
  };
  return {
    run({ signal } = {}, work) {
      if (closed) return Promise.reject(closedError());
      if (signal?.aborted) return Promise.reject(abortError(signal));
      return new Promise((resolve, reject) => {
        const entry = { signal, work, resolve, reject, onAbort: undefined };
        entry.onAbort = () => {
          const index = queue.indexOf(entry);
          if (index < 0) return;
          queue.splice(index, 1);
          signal.removeEventListener('abort', entry.onAbort);
          reject(abortError(signal));
        };
        queue.push(entry);
        signal?.addEventListener('abort', entry.onAbort, { once: true });
        drain();
      });
    },
    active: () => active,
    close() {
      closed = true;
      for (const entry of queue.splice(0)) {
        entry.signal?.removeEventListener('abort', entry.onAbort);
        entry.reject(closedError());
      }
    },
  };
}

/** The host owns reservations, settlement and the shared limiter, never this context. */
export function withAgentBudget({ invoke, onProcess }, work) {
  return budgets.run({ invoke, onProcess }, work);
}

function narrowControls(meta, controls = {}) {
  const signals = [...new Set([meta.signal, controls.signal].filter(Boolean))];
  const timeouts = [meta.timeoutMs, controls.timeoutMs].filter(value => value > 0);
  return {
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    timeoutMs: timeouts.length ? Math.min(...timeouts) : undefined,
  };
}

/** Count only the outer invocation; nested entries inherit its tighter controls. */
export function invokeAgent(meta, work) {
  const context = budgets.getStore();
  if (!context) return work();
  if (context.controls) return work(narrowControls(meta, context.controls));
  return context.invoke(meta, controls => {
    const effective = narrowControls(meta, controls);
    return budgets.run({ ...context, controls: effective }, () => work(effective));
  });
}

/** Process recovery evidence is independent of invocation accounting. */
export function recordAgentProcess(info) {
  return budgets.getStore()?.onProcess?.(info);
}

function budgetError(code, message) {
  return Object.assign(new Error(message), {code});
}

/** Host-owned cumulative accounting for every child and relay in one controller work. */
export function createControllerBudget({
  cwd = process.cwd(),
  controllerWorkId,
  maxCalls = 100,
  maxActiveMs = 24 * 60 * 60 * 1000,
  now = () => Date.now(),
} = {}) {
  if (typeof controllerWorkId !== 'string' || !controllerWorkId || controllerWorkId.length > 200)
    throw budgetError('invalid_budget', 'controllerWorkId is required');
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 ||
    !Number.isSafeInteger(maxActiveMs) || maxActiveMs < 1)
    throw budgetError('invalid_budget', 'Controller limits must be positive integers');
  const root = path.resolve(cwd);
  const directory = path.join(root, '.agis', 'controller-budgets');
  const file = path.join(directory, `${crypto.createHash('sha256')
    .update(controllerWorkId).digest('hex')}.json`);
  const lock = `${file}.lock`;
  const empty = () => ({
    schemaVersion: 1,
    controllerWorkId,
    maxCalls,
    maxActiveMs,
    activeCalls: 0,
    callsUsed: 0,
    activeMs: 0,
    reservedMs: 0,
    reservations: {},
    relays: [],
  });
  const read = () => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!value || value.schemaVersion !== 1 || value.controllerWorkId !== controllerWorkId)
        throw new Error('invalid budget');
      if (!Number.isSafeInteger(value.activeCalls) || value.activeCalls < 0)
        value.activeCalls = 0;
      if (!Array.isArray(value.relays)) value.relays = [];
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return empty();
      throw budgetError('budget_store_corrupt', 'Controller budget is corrupt or unsupported; original retained');
    }
  };
  const transact = change => {
    fs.mkdirSync(directory, {recursive: true});
    let fd;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') throw budgetError('budget_store_busy', 'Another budget update is in progress');
      throw error;
    }
    try {
      const state = read();
      const result = change(state);
      writeJson(file, state);
      return structuredClone(result);
    } finally {
      try {fs.closeSync(fd);} catch {}
      try {fs.unlinkSync(lock);} catch {}
    }
  };
  const settle = (state, reservation, {usedMs = 0, status = 'settled'} = {}) => {
    const used = Math.max(0, Math.min(reservation.maxMs, Number(usedMs) || 0));
    state.reservedMs = Math.max(0, state.reservedMs - reservation.maxMs);
    state.activeMs += used;
    reservation.usedMs = used;
    reservation.status = status;
    reservation.finishedAt = new Date(now()).toISOString();
    return reservation;
  };
  return Object.freeze({
    freeze() { return transact(state => state); },
    state() {
      return structuredClone(read());
    },
    reserve({callId, budgetMs, purpose = 'dispatch'} = {}) {
      if (typeof callId !== 'string' || !callId)
        throw budgetError('invalid_budget', 'callId is required');
      if (!Number.isSafeInteger(budgetMs) || budgetMs < 1)
        throw budgetError('invalid_budget', 'budgetMs must be a positive integer');
      return transact(state => {
        const prior = Object.values(state.reservations).find(item => item.callId === callId);
        if (prior) return prior;
        const available = state.maxActiveMs - state.activeMs - state.reservedMs;
        if (state.callsUsed + state.activeCalls >= state.maxCalls || available < 1)
          throw budgetError('controller_budget_exhausted', 'Controller call or time budget is exhausted');
        const reservationId = crypto.randomUUID();
        const reservation = {
          reservationId,
          callId,
          purpose,
          maxMs: Math.min(budgetMs, available),
          usedMs: 0,
          status: 'reserved',
          reservedAt: new Date(now()).toISOString(),
          finishedAt: null,
        };
        state.activeCalls++;
        state.reservedMs += reservation.maxMs;
        state.reservations[reservationId] = reservation;
        return reservation;
      });
    },
    settle(reservationId, {usedMs = 0} = {}) {
      return transact(state => {
        const reservation = state.reservations[reservationId];
        if (!reservation) throw budgetError('reservation_not_found', 'Unknown budget reservation');
        if (reservation.status !== 'reserved') return reservation;
        const result = settle(state, reservation, {usedMs});
        state.activeCalls = Math.max(0, state.activeCalls - 1);
        state.callsUsed++;
        return result;
      });
    },
    chargeUnknown(reservationId) {
      return transact(state => {
        const reservation = state.reservations[reservationId];
        if (!reservation) throw budgetError('reservation_not_found', 'Unknown budget reservation');
        if (reservation.status !== 'reserved') return reservation;
        const result = settle(state, reservation, {usedMs: reservation.maxMs, status: 'charged_unknown'});
        state.activeCalls = Math.max(0, state.activeCalls - 1);
        state.callsUsed++;
        return result;
      });
    },
    expired(reservationId) {
      const reservation = read().reservations[reservationId];
      if (!reservation) return false;
      return now() >= Date.parse(reservation.reservedAt) + reservation.maxMs;
    },
    recordRelay({role, candidateId, connectionId = null, status = 'started'} = {}) {
      return transact(state => {
        const event = {
          relayId: crypto.randomUUID(),
          role,
          candidateId: String(candidateId ?? ''),
          connectionId,
          status,
          time: new Date(now()).toISOString(),
        };
        state.relays.push(event);
        return event;
      });
    },
    claimRelay({role, candidateId} = {}) {
      return transact(state => {
        const used = state.relays.filter(item =>
          item.role === role && ['started', 'succeeded'].includes(item.status));
        if (used.length >= 1)
          return {accepted: false, reason: 'relay_limit_reached'};
        const event = {
          relayId: crypto.randomUUID(),
          role,
          candidateId: String(candidateId ?? ''),
          connectionId: null,
          status: 'started',
          time: new Date(now()).toISOString(),
        };
        state.relays.push(event);
        return {accepted: true, event};
      });
    },
  });
}
