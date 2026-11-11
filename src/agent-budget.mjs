import { AsyncLocalStorage } from 'node:async_hooks';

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