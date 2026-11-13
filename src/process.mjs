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
  const state = { cancelled: false, timedOut: false, stopError: null, error: null, treeStopped: false };
  child.managedState = state;
  let closed = false, agentPid, processRecordError, treeSnapshot;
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
        const rootPid = child.pid;
        terminateWindowsTree(rootPid).then(result => {
          treeSnapshot = result.capturedPids;
          state.treeStopped = result.survivorPids.length === 0;
          if (!state.treeStopped) {
            state.stopError ||= result.error ||
              `进程树关闭未确认：${result.survivorPids.join(',')}`;
          }
          resolve();
        }).catch(error => {
          state.stopError ||= `无法终止Windows进程树：${error.message}`;
          try { child.kill('SIGKILL'); } catch {}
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
  const naturalClose = new Promise(resolve => child.once('close', resolve));
  child.managedClose = new Promise((resolve, reject) => {
    child.on('error', e => { state.error = e.message; });
    child.once('close', async (code, exitSignal) => {
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (stopping) await Promise.race([stopping, new Promise(resolve => setTimeout(resolve, 8000))]);
      if (agentPid) observeProcess({ pid: agentPid, closed: true });
      if (processRecordError) { reject(processRecordError); return; }
      let capturedSurvivors = [];
      if (process.platform === 'win32' && treeSnapshot?.length) {
        capturedSurvivors = treeSnapshot.filter(pid => {
          try { process.kill(pid, 0); return true; } catch { return false; }
        });
      }
      const verified = process.platform !== 'win32' || !stopping || state.treeStopped;
      resolve({ ...state, code, signal: exitSignal,
        processReleased: (!stopping || state.treeStopped || (process.platform !== 'win32' && !state.stopError)) &&
          capturedSurvivors.length === 0 && verified,
        capturedPids: treeSnapshot ? [...treeSnapshot] : [], survivorPids: capturedSurvivors });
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

/** Return the exact process records for a root's captured tree on Windows. */
export async function captureProcessTree(rootPid) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1) throw new Error('Invalid process id');
  if (process.platform !== 'win32') return [{ pid: rootPid, startTime: null }];
  const script = `$all=@(Get-CimInstance Win32_Process|Select-Object ProcessId,ParentProcessId,CreationDate);$ids=New-Object System.Collections.Generic.List[int];$ids.Add(${rootPid});do{$added=$false;foreach($p in $all){$id=[int]$p.ProcessId;$parent=[int]$p.ParentProcessId;if($ids.Contains($parent)-and -not $ids.Contains($id)){$ids.Add($id);$added=$true}}}while($added);@($all|Where-Object{$ids.Contains([int]$_.ProcessId)}|ForEach-Object{[pscustomobject]@{pid=[int]$_.ProcessId;startTime=[string]$_.CreationDate}})|ConvertTo-Json -Compress`;
  const result = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
      { windowsHide: true, stdio: ['ignore','pipe','pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout) :
      reject(new Error(`Process tree capture failed (${code}): ${stderr.trim()}`)));
  });
  const parsed = JSON.parse(result.trim());
  return (Array.isArray(parsed) ? parsed : [parsed]).map(item => ({
    pid: Number(item.pid), startTime: item.startTime ? String(item.startTime) : null,
  })).filter(item => Number.isSafeInteger(item.pid) && item.pid > 0);
}

/**
 * Capture and terminate one Windows process tree in a single PowerShell
 * transaction. Detached descendants are frozen by PID before any parent dies.
 */
export async function terminateWindowsTree(rootPid) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1) throw new Error('Invalid process id');
  if (process.platform !== 'win32') {
    try { process.kill(rootPid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    return { capturedPids: [rootPid], survivorPids: [], error: null };
  }
  const script = `$ErrorActionPreference='Stop'
$root=${rootPid}
try {
  $all=@(Get-CimInstance Win32_Process|Select-Object ProcessId,ParentProcessId,CreationDate)
  $ids=New-Object System.Collections.Generic.List[int]
  $ids.Add($root)
  do {
    $added=$false
    foreach($p in $all) {
      $id=[int]$p.ProcessId
      $parent=[int]$p.ParentProcessId
      if($ids.Contains($parent)-and -not $ids.Contains($id)) {$ids.Add($id);$added=$true}
    }
  } while($added)
  $captured=@($ids.ToArray())
  & taskkill.exe /PID $root /T /F *> $null
  foreach($id in @($captured|Sort-Object -Descending)) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  }
  $deadline=[DateTime]::UtcNow.AddSeconds(1)
  do {
    $survivors=@($captured|Where-Object {Get-Process -Id $_ -ErrorAction SilentlyContinue})
    if($survivors.Count -eq 0) {break}
    Start-Sleep -Milliseconds 25
  } while([DateTime]::UtcNow -lt $deadline)
  [pscustomobject]@{capturedPids=$captured;survivorPids=@($survivors|ForEach-Object{[int]$_.Id});error=$null}|ConvertTo-Json -Compress -Depth 3
} catch {
  [pscustomobject]@{capturedPids=@($root);survivorPids=@($root);error=[string]$_.Exception.Message}|ConvertTo-Json -Compress -Depth 3
}`;
  const output = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
      { windowsHide: true, stdio: ['ignore','pipe','pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout) :
      reject(new Error(`Process tree termination failed (${code}): ${stderr.trim()}`)));
  });
  const parsed = JSON.parse(output.trim());
  const capturedPids = [...new Set((parsed.capturedPids ?? []).map(Number))]
    .filter(pid => Number.isSafeInteger(pid) && pid > 0);
  const survivorPids = [...new Set((parsed.survivorPids ?? []).map(Number))]
    .filter(pid => Number.isSafeInteger(pid) && pid > 0);
  return { capturedPids, survivorPids, error: parsed.error ? String(parsed.error) : null };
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
  return { ok: !error, text: stdout.trim(), raw: { exitCode: end.code, exitSignal: end.signal, stderr: safeStderr },
    cancelled: end.cancelled, timedOut: end.timedOut, interrupted: Boolean(end.stopError),
    durationMs: Date.now() - started, error: error ? redactDiagnostics(error) : null };
}
