import { spawn } from 'node:child_process';

/** Return the real ChildProcess; managedClose waits for both close and tree termination. */
export function spawnManaged(command, args, options) {
  if (!Array.isArray(args)) { options = args ?? options; args = []; }
  const { signal, timeoutMs, timeout = timeoutMs, ...spawnOptions } = options || {};
  const child = spawn(command, args, {
    ...spawnOptions,
    ...(process.platform === 'win32' ? {} : { detached: true }),
  });
  const state = { cancelled: false, timedOut: false, stopError: null, error: null };
  child.managedState = state;
  let closed = false;
  let stopping;
  let timer;
  const stop = (reason = 'cancelled') => {
    if (stopping || closed) return stopping;
    state.cancelled = reason === 'cancelled';
    state.timedOut = reason === 'timeout';
    // Do not resolve on a kill request: close is the evidence the process stopped.
    stopping = new Promise(resolve => {
      if (!child.pid) return resolve(); // failed spawn will emit error then close
      if (process.platform === 'win32') {
        let killer;
        try {
          killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (e) { state.stopError = e.message; resolve(); return; }
        let stderr = '';
        killer.stderr.on('data', d => { stderr += d; });
        killer.on('error', e => { state.stopError = e.message; });
        killer.on('close', code => {
          if (code !== 0) state.stopError ||= `停止进程树失败（${code}）：${stderr.trim()}`;
          resolve();
        });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (e) { if (e.code !== 'ESRCH') state.stopError = e.message; }
        resolve();
      }
    });
    return stopping;
  };
  child.stop = stop;
  const onAbort = () => stop('cancelled');
  child.managedClose = new Promise(resolve => {
    child.on('error', e => { state.error = e.message; });
    child.once('close', async (code, exitSignal) => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      await stopping;
      resolve({ ...state, code, signal: exitSignal });
    });
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  else if (timeout > 0) timer = setTimeout(() => stop('timeout'), timeout);
  return child;
}

/** Shared CLI lifecycle. Partial stdout/stderr survive cancellation and timeout. */
export async function runManaged(command, args, { input, signal, timeoutMs, ...options } = {}) {
  const started = Date.now();
  if (signal?.aborted) return { ok: false, text: '', raw: null, cancelled: true, durationMs: 0, error: '已取消（未启动）' };
  let child;
  try { child = spawnManaged(command, args, { ...options, signal, timeoutMs }); }
  catch (e) { return { ok: false, text: '', raw: null, durationMs: Date.now() - started, error: `启动失败：${e.message}` }; }
  let stdout = '', stderr = '', inputError;
  child.stdout?.on('data', d => { stdout += d.toString('utf8'); });
  child.stderr?.on('data', d => { stderr += d.toString('utf8'); });
  if (child.stdin) {
    child.stdin.on('error', e => { inputError = e.message; });
    child.stdin.end(input);
  }
  const end = await child.managedClose;
  const error = [end.cancelled ? '已取消' : end.timedOut ? `超时（${timeoutMs}ms）` : '', end.stopError,
    end.error, inputError, end.code !== 0 ? `退出码 ${end.code}：${stderr.trim().slice(0, 500)}` : ''].filter(Boolean).join('；') || null;
  return { ok: !error, text: stdout.trim(), raw: { exitCode: end.code, exitSignal: end.signal, stderr },
    cancelled: end.cancelled, timedOut: end.timedOut, interrupted: Boolean(end.stopError),
    durationMs: Date.now() - started, error };
}
