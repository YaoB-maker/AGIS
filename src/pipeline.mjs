// 编排主流程：规划 → 执行 → 验收 → 改派 → 落盘。
// 命令行和网页以前各写了一份，改一处漏一处（2026-11-09 的验收 bug 就是这么来的）。
// 现在只有这一份，两边都调它，区别只在怎么把进度说出去。

import { setTimeout as delay } from 'node:timers/promises';
import {resolveUploads} from './uploads.mjs';
import { policySnapshot } from './policy.mjs';
import path from "node:path";
import { makeTask, makeResult, TASK_STATUS } from "./contract.mjs";
import { planTask } from "./planner.mjs";
import { executeAll } from "./orchestrator.mjs";
import { verify } from "./verifier.mjs";
import { planRetries } from "./retry.mjs";
import { pickAdapter } from "./adapters/registry.mjs";
import { createRun, writeJson, writeRaw } from "./store.mjs";
import { prepareTaskPlan } from "./task-plan.mjs";
import { ADAPTERS } from "./adapters/registry.mjs";

/**
 * @param {object} p
 * @param {string} p.goal
 * @param {string} p.cwd
 * @param {string} [p.adapter]          执行器 id 或 "auto"
 * @param {number} [p.concurrency]
 * @param {boolean} [p.doVerify]
 * @param {string} [p.plannerAdapter]
 * @param {string} [p.verifierAdapter]
 * @param {(line:string)=>void} [p.log]       纯文本进度（命令行用）
 * @param {(ev:object)=>void} [p.emit]        结构化事件（网页用）
 * @returns {Promise<{runCtx, tasks, results, verdicts, summary}>}
 */
export async function runPipeline({ goal, cwd, adapter = 'auto', concurrency = 2, doVerify = true,
  plannerAdapter, verifierAdapter, taskPlan, signal, attachments=[], attachmentSnapshot=[], policy = policySnapshot(), sourceRunId, log = () => {}, emit = () => {} }) {
  const suppliedTasks = taskPlan === undefined ? null : prepareTaskPlan(taskPlan, { cwd, allowedAdapters: ADAPTERS.map(a => a.id) });
  const abortError = () => {
    const e = new Error('运行已取消，现场证据已保存', { cause: signal?.reason });
    e.name = 'AbortError'; return e;
  };
  const checkAbort = () => { if (signal?.aborted) throw abortError(); };
  let adapterId = adapter;
  if (adapterId === 'auto' && suppliedTasks?.every(t => t.adapterId)) {
    const ids = new Set(suppliedTasks.map(t => t.adapterId));
    adapterId = ids.size === 1 ? suppliedTasks[0].adapterId : 'mixed';
  }
  checkAbort();
  if (adapterId === 'auto') adapterId = (await pickAdapter({ tag: 'general' }))?.id || 'claude';
  checkAbort();
  const runCtx = createRun({ goal, adapter: adapterId, concurrency, cwd });
  writeJson(path.join(runCtx.dir,'mandate.json'),{policy,sourceRunId:sourceRunId||null,attachments,attachmentSnapshot,cwd,goal,tasks:suppliedTasks});
  const tasks = [], results = new Map(), verdicts = new Map();
  let runError;
  const persist = (t, r) => {
    writeJson(path.join(runCtx.dir, 'tasks', `${t.id}.task.json`), t);
    if (r) writeJson(path.join(runCtx.dir, 'tasks', `${t.id}.result.json`), r);
  };
  const persistPlan = () => writeJson(path.join(runCtx.dir, 'plan.json'), tasks);
  async function execute(batch) {
    emit({type:'phase',phase:'executing',needsUser:false,reason:null});
    resolveUploads(cwd,attachments,attachmentSnapshot);
    const batchResults = await executeAll({ tasks: batch, adapter: adapterId, concurrency, signal,
      log, onTaskStart: t => persist(t), onTaskDone: (t, r, raw) => {
        results.set(t.id, { task: t, result: r, raw });
        writeRaw(runCtx, `${t.id}.raw.txt`, raw || '');
        persist(t, r);
      } });
    for (const [id, entry] of batchResults) {
      results.set(id, entry);
    }
    resolveUploads(cwd,attachments,attachmentSnapshot);
    checkAbort();
    if ([...batchResults.values()].some(entry => entry.result.status === TASK_STATUS.CANCELLED)) throw abortError();
    const interrupted = [...batchResults.values()].find(entry => entry.result.status === TASK_STATUS.INTERRUPTED);
    if (interrupted) throw new Error(interrupted.result.summary || '执行进程停止失败');
  }
  async function accept(task) {
    checkAbort();
    const entry = results.get(task.id);
    if (!entry) return;
    emit({type:'phase',phase:'verifying',needsUser:false,reason:null});
    emit({ type: 'status', text: `验收 ${task.id}…` });
    const v = await verify({ task, result: entry.result, cwd, adapter: verifierAdapter, signal });
    resolveUploads(cwd,attachments,attachmentSnapshot);
    verdicts.set(task.id, v);
    writeJson(path.join(runCtx.dir, 'tasks', `${task.id}.verify.json`), v);
    if (signal?.aborted || v.cancelled || v.interrupted) {
      task.status = entry.result.status = v.interrupted ? TASK_STATUS.INTERRUPTED : TASK_STATUS.CANCELLED;
      entry.result.failure = { blockedAt: v.reason || '验收已取消', changed: '执行证据已保存', nextApproach: '续做时重新验收' };
      persist(task, entry.result);
      throw abortError();
    }
    const eligible = !entry.result.boundaryError && !entry.result.boundaryViolation?.length;
    if (entry.result.status === TASK_STATUS.OK && v.verdict !== 'pass') task.status = entry.result.status = TASK_STATUS.REJECTED;
    else if (entry.result.status === TASK_STATUS.TIMEOUT) {
      task.status = entry.result.status = v.verdict === 'pass' && eligible ? TASK_STATUS.OK : TASK_STATUS.REJECTED;
    }
    persist(task, entry.result);
    log(`${v.verdict === 'pass' ? '✓' : '✗'} ${task.id}：${v.reason}`);
  }
  try {
    emit({ type: 'status', text: '规划中…' });
    const plan = suppliedTasks ? { tasks: suppliedTasks, fallback: false, adapter: 'hermes-main' }
      : await planTask({ goal, cwd, adapter: plannerAdapter });
    writeRaw(runCtx, 'plan.raw.txt', JSON.stringify(plan, null, 2));
    for (const spec of plan.tasks) {
      const task = makeTask({ ...spec, cwd });
      if (spec.adapterId) task.adapterId = spec.adapterId;
      tasks.push(task);
    }
    // All pending contracts exist before the first adapter is dispatched.
    persistPlan();
    for (const task of tasks) persist(task);
    writeJson(path.join(runCtx.dir,'mandate.json'),{policy,sourceRunId:sourceRunId||null,attachments,attachmentSnapshot,cwd,goal,tasks:tasks.map(t=>({...t}))});
    checkAbort();
    emit({ type: 'plan', runId: runCtx.id, tasks: tasks.map(t => ({ id: t.id, title: t.title })) });
    await execute(tasks);
    if (doVerify) {
      for (const task of tasks) await accept(task);
      checkAbort();
      const retries = planRetries(tasks, results, verdicts, {});
      // Persist the entire retry plan before starting any retry.
      for (const { retry } of retries) { tasks.push(retry); persist(retry); }
      persistPlan();
      for (const { original, retry } of retries) {
        checkAbort();
        if(retry.retryDelayMs)await delay(retry.retryDelayMs,undefined,{signal});
        emit({ type: 'status', text: `改派 ${original.id} → ${retry.id}…` });
        await execute([retry]);
        await accept(retry);
      }
    }
    checkAbort();
    return { runCtx, tasks, results, verdicts, summary: buildSummary(tasks, results, verdicts), adapter: adapterId };
  } catch (e) {
    runError = signal?.aborted || e?.name === 'AbortError' ? abortError() : e;
    throw runError;
  } finally {
    const stopped = signal?.aborted || runError?.name === 'AbortError';
    // Only this live run is finalized here. Old interrupted runs remain jobs' responsibility.
    for (const task of tasks) {
      if (task.status !== TASK_STATUS.PENDING && task.status !== TASK_STATUS.RUNNING) continue;
      task.status = stopped ? TASK_STATUS.CANCELLED : TASK_STATUS.INTERRUPTED;
      const result = makeResult({ status: task.status, summary: stopped ? '运行已取消' : '运行异常中断',
        failure: { blockedAt: runError?.message || '运行中断', changed: '保留现场证据', nextApproach: '核查证据后续做' } });
      results.set(task.id, { task, result });
      persist(task, result);
    }
    const latest = new Map(tasks.map(task => [task.id.replace(/-r\d+$/, ''), task]));
    const complete = [...latest.values()].every(task => task.status === TASK_STATUS.OK);
    runCtx.meta = { ...runCtx.meta, sourceRunId:sourceRunId||null, attachments, attachmentSnapshot, policyVersion:policy?.version||null, finishedAt: new Date().toISOString(),
      status: tasks.some(t => t.status === TASK_STATUS.INTERRUPTED) ? TASK_STATUS.INTERRUPTED
        : stopped ? TASK_STATUS.CANCELLED : runError ? 'failed'
        : complete ? 'ok' : 'failed',
      error: runError?.message || (stopped ? '运行已取消' : !complete ? '存在未完成或未通过的任务' : null) };
    writeJson(path.join(runCtx.dir, 'meta.json'), runCtx.meta);
  }
}

/** 把结果压成一段人话。 */
export function buildSummary(tasks, results, verdicts) {
  const groups = new Map();
  for (const t of tasks) {
    const base = t.id.replace(/-r\d+$/, "");
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(t);
  }
  const lines = [];
  let ok = 0;
  let bad = 0;
  for (const [base, attempts] of groups) {
    const last = attempts[attempts.length - 1];
    const r = results.get(last.id)?.result;
    const v = verdicts.get(last.id);
    const good = last.status === TASK_STATUS.OK;
    if (good) ok++;
    else bad++;
    const icon = good ? "✓" : "✗";
    const tried = attempts.length > 1 ? `（第 ${attempts.length} 次才成）` : "";
    lines.push(`${icon} ${base} ${attempts[0].title.replace(/（改派）$/, "")}${tried}`);
    if (r?.summary) lines.push(`  ${r.summary}`);
    if (r?.failure) lines.push(`  卡在：${r.failure.blockedAt}`);
    if (v) lines.push(`  验收：${v.verdict} — ${v.reason}`);
  }
  const head = bad === 0 ? `全部做完了（${ok} 条）` : `做完 ${ok} 条，${bad} 条没成`;
  return `${head}\n\n${lines.join("\n")}`;
}
