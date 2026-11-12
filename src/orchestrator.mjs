// 执行器：把 N 份任务按并发上限派出去，收回来时先把 JSON 挖出来。
// 这里刻意不做重试——重试是主 agent 的判断，不是管线的默认动作。
//
// 两条硬约束（2026-11-09 修）：
//   1. 任何异常都不能让任务停在 running。执行器抛错也要落成结构化失败。
//   2. 每个任务一有结论就回调出去落盘，不等整批跑完。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { makeResult, renderTaskPrompt, TASK_STATUS } from "./contract.mjs";
import { getAdapter } from "./adapters/registry.mjs";
import { runMock } from "./adapters/mock.mjs";
import { checkBoundary, snapshot } from "./guard.mjs";
import { sanitizeExecutionResult } from "./diagnostics.mjs";

/**
 * @param {object} p
 * @param {object[]} p.tasks
 * @param {string} p.adapter
 * @param {number} p.concurrency
 * @param {(msg:string)=>void} [p.log]
 * @param {(task:object)=>void} [p.onTaskStart]  任务开跑时回调（用于落 running 状态）
 * @param {(task:object, result:object)=>void} [p.onTaskDone] 任务一有结论就回调
 */
export async function executeAll({ tasks, adapter, concurrency = 2, log = () => {},
  onTaskStart, onTaskDone, enforceBoundary = true, signal, adapterRunners = {},
  resolveExecutionIdentity, requireExecutionIdentity = false }) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('concurrency 必须是正整数');
  const results = new Map();
  let cursor = 0;
  // Persistence callback failures must propagate; otherwise a run can silently lose evidence.
  async function finish(task, result, raw = '') {
    task.status = result.status;
    results.set(task.id, { task, result, raw });
    await onTaskDone?.(task, result, raw);
    log(`${result.status === TASK_STATUS.OK ? '✓' : '✗'} ${task.id} 结束：${result.status}`);
  }
  const cancelled = () => makeResult({ status: TASK_STATUS.CANCELLED, summary: '已取消，保留现场证据',
    failure: { blockedAt: '用户取消', changed: '保留已产生的改动', nextApproach: '续做前核查证据' } });
  function takeSnapshot(cwd, allowedPaths) {
    // guard.snapshot historically swallows missing-root errors. Refuse that false empty snapshot.
    const base = path.resolve(cwd), parsed = path.parse(base);
    let current = parsed.root;
    for (const part of base.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error('工作目录包含符号链接或目录联接');
    }
    if (!fs.lstatSync(base).isDirectory()) throw new Error('工作目录不是目录');
    fs.readdirSync(base);
    return snapshot(base, { allowedPaths });
  }
  async function worker() {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      if (signal?.aborted) { await finish(task, cancelled()); continue; }
      const adapterId = task.adapterId || adapter;
      const invocationId=crypto.randomUUID();
      let executionSource=Array.isArray(task.executionSource)&&task.executionSource.find(source=>
        source?.adapterId===adapterId&&source.identityVerified===true
        &&['modelId','providerId','accountId'].every(key=>typeof source[key]==='string'&&source[key]))||null;
      let identityError=null;
      if(!executionSource&&typeof resolveExecutionIdentity==='function'){
        try{
          const proof=await resolveExecutionIdentity(adapterId,{invocationId,taskId:task.id,cwd:task.cwd},signal);
          if(proof?.adapterId===adapterId&&proof.identityVerified===true&&proof.source==='host_bound_native'
            &&proof.invocationId===invocationId
            &&['observationId','modelId','providerId','accountId'].every(key=>typeof proof[key]==='string'&&proof[key])){
            executionSource={
              candidateId:`host:${proof.observationId}`,adapterId,providerId:proof.providerId,
              accountId:proof.accountId,modelId:proof.modelId,identityVerified:true,
            };
          }else identityError='主机未返回与本次调用绑定的可信执行身份';
        }catch(error){
          identityError=signal?.aborted?'执行已取消':`读取主机执行身份失败：${error?.message||error}`;
        }
      }
      if(executionSource)task.executionSource=[executionSource];
      task.status = TASK_STATUS.RUNNING;
      task.adapterId = adapterId;
      await onTaskStart?.(task);
      if (signal?.aborted) { await finish(task, cancelled()); continue; }
      if(requireExecutionIdentity&&!executionSource){
        await finish(task,makeResult({
          status:TASK_STATUS.FAILED,
          summary:identityError||'严格验收模式缺少主机绑定的执行身份，已在启动执行器前阻断',
          failure:{
            blockedAt:identityError||'执行身份未验证',
            changed:'未启动执行器，未产生业务改动',
            nextApproach:'由主机解析本次调用的可信身份，或由用户明确选择带主机复核的独立会话模式',
          },
        }));
        continue;
      }
      log(`▶ 开始 ${task.id}（${task.title}）→ ${adapterId}`);
      let before, after, boundaryError, res;
      if (enforceBoundary && adapterId !== 'mock') {
        try { before = takeSnapshot(task.cwd, task.allowedPaths); }
        catch (e) { boundaryError = `执行前边界检查失败：${e.message}`; }
      }
      try {
        if (boundaryError) res = { ok: false, text: '', error: boundaryError };
        else if (adapterId === 'mock') res = await runMock({ task, signal });
        else {
          const custom = adapterRunners[adapterId];
          const run = typeof custom === 'function' ? custom : custom?.run;
          res = run
            ? await run({ prompt: renderTaskPrompt(task), cwd: task.cwd, timeoutMs: task.budgetMs, signal, invocationId, executionSource })
            : await getAdapter(adapterId).run({ prompt: renderTaskPrompt(task), cwd: task.cwd, timeoutMs: task.budgetMs, signal, invocationId, executionSource });
        }
      } catch (e) {
        res = { ok: false, text: '', error: `执行器异常：${e?.message || e}`, cancelled: signal?.aborted || e?.name === 'AbortError' };
      }
      if (!res || typeof res !== 'object') res = { ok: false, text: '', error: '执行器没有返回结果对象' };
      res = sanitizeExecutionResult(res);
      const extracted = extractResult(res);
      const result = makeResult({ ...extracted, durationMs: Number(res.durationMs) || 0 });
      if (task.role === 'verify' && result.status === TASK_STATUS.OK && ['pass', 'fail'].includes(extracted.verdict)) {
        result.verdict = extracted.verdict;
        result.reason = typeof extracted.reason === 'string' ? extracted.reason.trim() : '';
      }
      result.execution = { ok: res.ok === true, error: res.error || null, raw: res.raw ?? null,
        cancelled: Boolean(res.cancelled), timedOut: Boolean(res.timedOut), interrupted: Boolean(res.interrupted) };
      if (before) {
        try {
          after = takeSnapshot(task.cwd, task.allowedPaths);
          const boundary = checkBoundary(before, after, task.allowedPaths);
          result.evidence.observedChanges = [...boundary.inside, ...boundary.outside];
          if (boundary.outside.length) {
            result.boundaryViolation = boundary.outside;
            result.evidence.notes += `；越界改动：${boundary.outside.join('、')}`;
            if (![TASK_STATUS.CANCELLED, TASK_STATUS.INTERRUPTED].includes(result.status)) {
              result.status = TASK_STATUS.FAILED;
              result.failure = { blockedAt: '改动了允许范围之外的文件', changed: boundary.outside.join('、'), nextApproach: '核查现场并限定边界' };
            }
          } else if (res.timedOut && boundary.inside.length && !res.interrupted) {
            result.status = TASK_STATUS.TIMEOUT;
          }
        } catch (e) { boundaryError = `执行后边界检查失败：${e.message}`; }
      }
      if (before && (before.complete !== true || after?.complete !== true)) {
        const reason = before.complete !== true
          ? `执行前边界快照不完整：${before.incompleteReason || '原因未知'}`
          : `执行后边界快照不完整：${after?.incompleteReason || '原因未知'}`;
        boundaryError ||= reason;
        result.evidence.notes = [result.evidence.notes, reason].filter(Boolean).join('；');
      }
      if (boundaryError) {
        result.boundaryError = boundaryError;
        if (![TASK_STATUS.CANCELLED, TASK_STATUS.INTERRUPTED].includes(result.status)) result.status = TASK_STATUS.FAILED;
        result.failure = { blockedAt: boundaryError, changed: '保留现场，未回滚', nextApproach: '恢复边界检查后再验收' };
      }
      result.evidence.boundaryChecked = Boolean(before && after)
        && before.complete === true
        && after.complete === true
        && !boundaryError;
      if (signal?.aborted && !res.interrupted) {
        result.status = TASK_STATUS.CANCELLED;
        result.failure ||= cancelled().failure;
      }
      await finish(task, result, String(res.text || ''));
    }
  }
  // Wait for every active adapter even if another worker or persistence callback fails.
  const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  const failure = settled.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
  return results;
}

/** 从 worker 的输出里取结果 JSON。取不到就当失败处理——绝不当成功。 */
export function extractResult(res) {
  const text = String(res?.text || '');
  const stderr = String(res?.raw?.stderr || '');
  const diagnostic = stderr.trim().split(/\r?\n/).filter(line => /^\s*(?:ERROR|FATAL)\b|insufficient[ _-]*(?:balance|quota|credits?|funds)|usage[ _-]*limit|out of (?:credits|quota)|余额不足|额度(?:不足|耗尽|用尽)/i.test(line)).slice(-4).join(' | ');
  const error = [res?.error, diagnostic && !String(res?.error || '').includes(diagnostic) ? `原生诊断：${diagnostic}` : ''].filter(Boolean).join('；');
  let obj;
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try { obj = JSON.parse(text.slice(start, end + 1)); } catch { /* retain raw evidence below */ }
  }
  if (res?.ok === true && !res.cancelled && !res.timedOut && !res.interrupted && ['ok', 'failed'].includes(obj?.status)) return obj;
  const status = res?.interrupted ? TASK_STATUS.INTERRUPTED : res?.cancelled ? TASK_STATUS.CANCELLED : TASK_STATUS.FAILED;
  const reason = error || (res?.ok ? '执行器没有按契约交回 JSON' : '执行器没有成功返回');
  return { status, summary: reason,
    evidence: { ...obj?.evidence, notes: [obj?.evidence?.notes, text.slice(0, 4000)].filter(Boolean).join('；') },
    failure: obj?.failure || { blockedAt: res?.ok ? '交差格式不合规' : reason,
      changed: '保留已产生的改动和输出', nextApproach: '核查现场证据后续做' } };
}
