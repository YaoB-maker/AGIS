import { spawn } from 'node:child_process';
import path from 'node:path';
import { invokeAgent, recordAgentProcess } from './agent-budget.mjs';
import { redactDiagnostics } from './diagnostics.mjs';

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
  let closed = false, agentPid, processRecordError;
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
  const observeProcess = info => {
    try { recordAgentProcess(info); }
    catch (error) { processRecordError ??= error; }
  };
  child.once('spawn', () => {
    agentPid = child.pid;
    observeProcess({ pid: agentPid, startedAt: new Date().toISOString() });
  });
  child.managedClose = new Promise((resolve, reject) => {
    child.on('error', e => { state.error = e.message; });
    child.once('close', async (code, exitSignal) => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      await stopping;
      state.treeExitConfirmed=Boolean(agentPid)&&(state.cancelled||state.timedOut)&&!state.stopError;
      if (agentPid) observeProcess({ pid: agentPid, closed: true, treeExitConfirmed:state.treeExitConfirmed, stopRequested:state.cancelled||state.timedOut });
      if (processRecordError) { reject(processRecordError); return; }
      resolve({ ...state, code, signal: exitSignal });
    });
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  else if (timeout > 0) timer = setTimeout(() => stop('timeout'), timeout);
  return child;
}

/** Shared CLI lifecycle. Partial stdout/stderr survive cancellation and timeout. */
export async function runManaged(command, args, { agentCall = true, adapterId, purpose = 'execute', ...options } = {}) {
  const work = (controls = {}) => runProcess(command, args, {
    ...options, ...controls,
    ...(controls.timeoutMs === undefined ? {} : { timeout: controls.timeoutMs }),
  });
  if (!agentCall || options.signal?.aborted) return work();
  // Existing callers are native adapters. Utilities and previews must pass agentCall:false.
  adapterId ??= nativeAdapterId(command, args);
  return invokeAgent({ adapterId, purpose, timeoutMs: options.timeout === undefined ? options.timeoutMs : options.timeout, signal: options.signal }, work);
}

function nativeAdapterId(command, args = []) {
  args = Array.isArray(args) ? args : [];
  const bin = path.basename(String(command ?? '')).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
  if (args[0] === 'exec') return 'codex';
  if (args.includes('--output-format') && args.includes('json')) return 'claude';
  if (args.includes('--permission-mode')) return 'qoder';
  if (args.includes('@deepseek-ai/dsh')) return 'dsh';
  if (bin.startsWith('qodercli')) return 'qoder';
  return bin;
}

async function runProcess(command, args, { input, signal, timeoutMs, ...options } = {}) {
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
  const safeStderr = redactDiagnostics(stderr);
  const error = [end.cancelled ? '已取消' : end.timedOut ? `超时（${timeoutMs}ms）` : '', end.stopError,
    end.error, inputError, end.code !== 0 ? `退出码 ${end.code}：${safeStderr.trim().slice(0, 500)}` : ''].filter(Boolean).join('；') || null;
  return { ok: !error, text: stdout.trim(), raw: { exitCode: end.code, exitSignal: end.signal, stderr: safeStderr,
      pid:child.pid||null,processExited:Boolean(child.pid),treeExitConfirmed:end.treeExitConfirmed===true },
    cancelled: end.cancelled, timedOut: end.timedOut, interrupted: Boolean(end.stopError),
    durationMs: Date.now() - started, error: error ? redactDiagnostics(error) : null };
}
