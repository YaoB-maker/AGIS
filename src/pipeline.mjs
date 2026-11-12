// 编排主流程：规划 → 执行 → 验收 → 改派 → 落盘。
// 命令行和网页以前各写了一份，改一处漏一处（2026-11-09 的验收 bug 就是这么来的）。
// 现在只有这一份，两边都调它，区别只在怎么把进度说出去。

import { setTimeout as delay } from 'node:timers/promises';
import crypto from 'node:crypto';
import {resolveUploads} from './uploads.mjs';
import { policySnapshot } from './policy.mjs';
import path from "node:path";
import { makeTask, makeResult, TASK_STATUS, taskBaseId } from "./contract.mjs";
import { planTask } from "./planner.mjs";
import { executeAll } from "./orchestrator.mjs";
import { verify } from "./verifier.mjs";
import { makeRelayTask, planRetries } from "./retry.mjs";
import { pickAdapter } from "./adapters/registry.mjs";
import { createRun, writeJson, writeRaw } from "./store.mjs";
import { prepareTaskPlan } from "./task-plan.mjs";
import { ADAPTERS } from "./adapters/registry.mjs";
import { loadRoutingConfig, relayDecision, selectModelCandidate } from "./model-routing.mjs";
import {reserveRoleRelay,inheritedRelayBudget} from './work-relay-budget.mjs';
import { collectModelInventory } from "./model-inventory.mjs";
import {snapshot as takeFilesSnapshot,checkBoundary,diffSnapshots,snapshotHash} from './guard.mjs';

function freezeRoutingConfig(config) {
  Object.freeze(config.fundingOrder);
  Object.freeze(config.roleOrder);
  for (const values of Object.values(config.roleOrder)) Object.freeze(values);
  return Object.freeze(config);
}

function safeCandidate(candidate) {
  const remaining = candidate?.remaining == null || candidate?.remaining === '' ? null : Number(candidate?.remaining);
  return {
    candidateId: candidate?.candidateId || null,
    adapterId: candidate?.adapterId || null,
    providerId: candidate?.providerId || null,
    accountId: candidate?.accountId || null,
    modelId: candidate?.modelId || null,
    identityVerified: candidate?.identityVerified === true,
    funding: candidate?.funding || 'unknown',
    remaining: Number.isFinite(remaining) ? remaining : null,
    unit: candidate?.unit || null,
  };
}

function safeReason(value) {
  return String(value || '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/sk-[\w-]+/g, '[已隐藏]')
    .slice(0, 1000);
}

function sourceForAdapter(adapterId) {
  return {
    candidateId: `adapter:${adapterId}`,
    adapterId,
    providerId: adapterId,
    accountId: null,
    modelId: null,
    identityVerified: false,
  };
}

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
  plannerAdapter, verifierAdapter, taskPlan, signal, attachments=[], attachmentSnapshot=[], policy = policySnapshot(), sourceRunId, log = () => {}, emit = () => {},
  routingConfig, modelInventory, adapterRunners = {}, maxTaskBudgetMs=180000, preflight,
  verificationMode='identity', verificationChecks, resolveExecutionIdentity }) {
  if(!Number.isSafeInteger(maxTaskBudgetMs)||maxTaskBudgetMs<1||maxTaskBudgetMs>policy.limits.jobBudgetMs)throw new Error('任务预算超过主机整项预算');
  if(!['identity','session'].includes(verificationMode))throw new Error('不支持的验收模式');
  const resolvedVerifierAdapter = verifierAdapter || process.env.AGIS_VERIFIER || 'claude';
  const frozenRouting = freezeRoutingConfig(routingConfig || loadRoutingConfig(cwd));
  const suppliedTasks = taskPlan === undefined ? null : prepareTaskPlan(taskPlan, {
    cwd,
    maxBudgetMs:maxTaskBudgetMs,
    allowedAdapters: [...new Set([...ADAPTERS.map(a => a.id), ...Object.keys(adapterRunners || {})])],
  });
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
  const routingDir = path.join(runCtx.dir, 'routing');
  const relayEvidence = sourceRunId?Object.keys(inheritedRelayBudget(cwd,sourceRunId).roleRelays).map(role=>({decision:'selected',role,inheritedFrom:sourceRunId,status:'previously_consumed'})):[];
  const initialRouting = {
    version: 1,
    config: frozenRouting,
    sourceRunId: sourceRunId || null,
    startedAt: runCtx.meta.startedAt,
    sources: [],
  };
  writeJson(path.join(routingDir, 'initial.json'), initialRouting);
  writeJson(path.join(routingDir, 'relays.json'), relayEvidence);
  const tasks = [], results = new Map(), verdicts = new Map();
  let runError;
  const persist = (t, r) => {
    writeJson(path.join(runCtx.dir, 'tasks', `${t.id}.task.json`), t);
    if (r) writeJson(path.join(runCtx.dir, 'tasks', `${t.id}.result.json`), r);
  };
  const persistPlan = () => writeJson(path.join(runCtx.dir, 'plan.json'), tasks);
  const recordRelayDecision = entry => {
    const at = entry.startedAt || entry.time || new Date().toISOString();
    const safe = {
      relayId: entry.relayId || crypto.randomUUID(),
      sequence: relayEvidence.length + 1,
      decision: entry.decision,
      status: entry.status || (entry.decision === 'selected' ? 'started' : 'stopped'),
      taskId: entry.taskId || null,
      targetTaskId: entry.targetTaskId || null,
      role: entry.role || 'execute',
      reason: safeReason(entry.reason),
      selectionReason: safeReason(entry.selectionReason || entry.reason),
      failureCategory: entry.failureCategory || null,
      fromAdapterId: entry.fromAdapterId || null,
      toAdapterId: entry.toAdapterId || null,
      from: entry.from ? safeCandidate(entry.from) : null,
      to: entry.to ? safeCandidate(entry.to) : null,
      fromFunding: entry.from?.funding || null,
      toFunding: entry.to?.funding || null,
      excluded: (Array.isArray(entry.excluded) ? entry.excluded : []).map(item => ({
        candidateId: item?.candidateId == null ? null : safeReason(item.candidateId),
        reason: safeReason(item?.reason),
      })),
      observedChanges: Array.isArray(entry.observedChanges) ? [...entry.observedChanges] : [],
      startedAt: at,
      finishedAt: entry.finishedAt || null,
      time: at,
      outcome: entry.outcome ? { reason: safeReason(entry.outcome.reason) } : null,
    };
    relayEvidence.push(safe);
    writeJson(path.join(routingDir, 'relays.json'), relayEvidence);
    return safe;
  };
  const finishRelayDecision = (relayId, { status, outcome }) => {
    const entry = relayEvidence.find(item => item.relayId === relayId);
    if (!entry) return null;
    entry.status = status;
    entry.finishedAt = new Date().toISOString();
    entry.outcome = outcome ? { reason: safeReason(outcome) } : null;
    writeJson(path.join(routingDir, 'relays.json'), relayEvidence);
    return entry;
  };
  let inventoryPromise;
  const loadInventory = async () => {
    if (!inventoryPromise) {
      inventoryPromise = (async () => {
        if (typeof modelInventory === 'function') return modelInventory({cwd,config:frozenRouting});
        if (modelInventory && typeof modelInventory === 'object') return modelInventory;
        return collectModelInventory({cwd,config:frozenRouting});
      })();
    }
    return inventoryPromise;
  };
  const hasRunnableAdapter = adapterId => {
    if (!adapterId || adapterId === 'mock') return false;
    return Boolean(adapterRunners?.[adapterId]) || ADAPTERS.some(item => item.id === adapterId);
  };
  async function createExecutionRelays(batch) {
    const relayTasks = [];
    const usedAdapters = new Set();
    const usedCandidateIds = new Set();
    for (const task of tasks) {
      if (task.adapterId) usedAdapters.add(task.adapterId);
      for (const source of task.executionSource || []) {
        if (source.adapterId) usedAdapters.add(source.adapterId);
        if (source.candidateId) usedCandidateIds.add(source.candidateId);
      }
      usedCandidateIds.add(`adapter:${task.adapterId || adapterId}`);
    }
    for (const task of batch) {
      if (task.relayOf) continue;
      const entry = results.get(task.id);
      const result = entry?.result;
      if (!result) continue;
      const decision = relayDecision({
        summary: result.summary,
        failure: result.failure,
        error: result.execution?.error,
        text: result.evidence?.notes,
      }, {
        role: 'execute',
        relays: relayEvidence.filter(e=>e.decision==='selected'),
        maxHopsPerRole: frozenRouting.maxHopsPerRole,
      });
      if (decision.category !== 'balance') continue;
      const observedChanges = Array.isArray(result.evidence?.observedChanges)
        ? result.evidence.observedChanges.map(value => String(value).replace(/\\/g, '/'))
        : [];
      if (signal?.aborted) throw abortError();
      if (result.execution?.cancelled || result.execution?.interrupted || result.execution?.timedOut
        || [TASK_STATUS.CANCELLED, TASK_STATUS.INTERRUPTED, TASK_STATUS.TIMEOUT].includes(result.status)) {
        recordRelayDecision({
          decision: 'stopped',
          status: 'stopped',
          taskId: task.id,
          reason: '执行被取消、中断或超时，不允许自动接力',
          failureCategory: 'balance',
          fromAdapterId: task.adapterId,
          observedChanges,
        });
        continue;
      }
      if (result.boundaryError || result.boundaryViolation?.length) {
        recordRelayDecision({
          decision: 'stopped',
          status: 'stopped',
          taskId: task.id,
          reason: `余额失败前存在未知改动或越界，${result.boundaryError || result.boundaryViolation.join('、')}`,
          failureCategory: 'balance',
          fromAdapterId: task.adapterId,
          observedChanges,
        });
        continue;
      }
      if (result.evidence?.boundaryChecked !== true) {
        recordRelayDecision({
          decision: 'stopped',
          status: 'stopped',
          taskId: task.id,
          reason: '无法确认余额失败前的现场改动，停止自动接力',
          failureCategory: 'balance',
          fromAdapterId: task.adapterId,
          observedChanges,
        });
        continue;
      }
      if (!decision.relay) {
        recordRelayDecision({
          decision: 'stopped',
          status: 'stopped',
          taskId: task.id,
          reason: decision.reason,
          failureCategory: 'balance',
          fromAdapterId: task.adapterId,
          observedChanges,
        });
        continue;
      }
      let snapshot;
      try {
        snapshot = await loadInventory();
      } catch (error) {
        recordRelayDecision({
          decision: 'stopped',
          status: 'stopped',
          taskId: task.id,
          reason: `候选库存读取失败：${error?.message || error}`,
          failureCategory: 'balance',
          fromAdapterId: task.adapterId,
          observedChanges,
        });
        continue;
      }
      const candidates = (Array.isArray(snapshot?.candidates) ? snapshot.candidates : [])
        .filter(candidate => candidate?.adapterId
          && !usedAdapters.has(candidate.adapterId)
          && hasRunnableAdapter(candidate.adapterId));
      const selection = selectModelCandidate({
        role: 'execute',
        candidates,
        config: frozenRouting,
        usedCandidateIds: [...usedCandidateIds],
      });
      if (!selection.candidate) {
        recordRelayDecision({
          decision: 'stopped',
          status: 'stopped',
          taskId: task.id,
          reason: `${selection.reason}${snapshot?.warnings?.length ? `；库存提示：${snapshot.warnings.join('；')}` : ''}`,
          selectionReason: selection.reason,
          excluded: selection.excluded,
          failureCategory: 'balance',
          fromAdapterId: task.adapterId,
          observedChanges,
        });
        continue;
      }
      if(!reserveRoleRelay('execute')){recordRelayDecision({decision:'stopped',role:'execute',reason:'本工作执行接力次数已耗尽'});continue;}
      const relay = makeRelayTask({ task, result, candidate: selection.candidate, role: 'execute' });
      relayTasks.push(relay);
      usedAdapters.add(relay.adapterId);
      usedCandidateIds.add(selection.candidate.candidateId);
      recordRelayDecision({
        decision: 'selected',
        status: 'started',
        taskId: task.id,
        targetTaskId: relay.id,
        reason: selection.reason,
        selectionReason: selection.reason,
        failureCategory: 'balance',
        fromAdapterId: task.adapterId,
        toAdapterId: relay.adapterId,
        from: {
          candidateId: `adapter:${task.adapterId}`,
          adapterId: task.adapterId,
          ...sourceForAdapter(task.adapterId),
        },
        to: selection.candidate,
        excluded: selection.excluded,
        observedChanges,
      });
      emit({
        type: 'model_relay',
        role: 'execute',
        taskId: task.id,
        targetTaskId: relay.id,
        from: safeCandidate(sourceForAdapter(task.adapterId)),
        to: safeCandidate(selection.candidate),
        reason: selection.reason,
      });
    }
    return relayTasks;
  }
  function executionIdentitiesFor(task) {
    const identities = [];
    const seen = new Set();
    const base = taskBaseId(task.id);
    for (const candidateTask of tasks.filter(item => taskBaseId(item.id) === base)) {
      const result = results.get(candidateTask.id)?.result;
      const changed = Boolean(result?.evidence?.observedChanges?.length);
      if (!changed) continue;
      const sources = Array.isArray(candidateTask.executionSource) && candidateTask.executionSource.length
        ? candidateTask.executionSource
        : [sourceForAdapter(candidateTask.adapterId || adapterId)];
      for (const source of sources) {
        const key = JSON.stringify([source.candidateId, source.modelId, source.accountId, source.adapterId]);
        if (seen.has(key)) continue;
        seen.add(key);
        identities.push(source);
      }
    }
    return identities;
  }
  function verifierCandidateFor(adapter, snapshot) {
    const matched = (snapshot?.candidates || []).find(candidate =>
      candidate.adapterId === adapter && candidate.roleCapabilities?.includes('verify'));
    return matched || {
      candidateId: `adapter:${adapter}`,
      adapterId: adapter,
      providerId: adapter,
      accountId: null,
      modelId: null,
      health: 'ready',
      funding: 'unknown',
      remaining: null,
      unit: null,
      roleCapabilities: ['verify'],
      identityVerified: false,
    };
  }
  function independentVerifierSelection(candidate, executionIdentities, usedCandidateIds = []) {
    return selectModelCandidate({
      role: 'verify',
      candidates: candidate ? [candidate] : [],
      config: frozenRouting,
      executionIdentities,
      usedCandidateIds,
    });
  }
  async function verifyWithRelayUnchecked(task, result) {
    if(verificationMode==='session'){
      const failure=reason=>({verdict:'fail',reason,by:resolvedVerifierAdapter,category:'verification',retryable:false,incomplete:true});
      if(typeof verificationChecks!=='function')return failure('普通验收缺少主机复核配置，不能只相信模型自述');
      const before=takeFilesSnapshot(cwd,{allowedPaths:task.allowedPaths});
      if(!before.complete)return failure('验收前文件取证不完整');
      const callId=crypto.randomUUID(),startedAt=new Date().toISOString();
      const v=await verify({task,result,cwd,adapter:resolvedVerifierAdapter,signal,adapterRunners});
      if(v.interrupted||v.cancelled||signal?.aborted)return {...v,cancelled:Boolean(v.cancelled||signal?.aborted),callId};
      let host;
      if(v.verdict==='pass'){
        try{host=await verificationChecks({cwd,task,result,signal});}
        catch(error){host={ok:false,reason:String(error.message||error)};}
      }
      const after=takeFilesSnapshot(cwd,{allowedPaths:task.allowedPaths});
      const changed=checkBoundary(before,after,['.']).inside;
      const evidence={callId,startedAt,finishedAt:new Date().toISOString(),host:host||null,changedFiles:changed,identityVerified:false};
      writeJson(path.join(runCtx.dir,'tasks',`${task.id}.session-evidence.json`),evidence);
      if(!after.complete)return {...failure('验收后文件取证不完整'),evidence};
      if(changed.length)return {...failure('验收期间改动业务文件：'+changed.join('、')),evidence};
      if(v.verdict!=='pass')return {...v,evidence};
      if(host?.ok!==true||!Array.isArray(host.checks)||!host.checks.length||host.checks.some(c=>c.ok!==true))return {...failure('主机复核未通过：'+(host?.reason||'缺少完整检查证据')),evidence};
      return {...v,evidence,incomplete:false,relayUsed:false,independenceBasis:'separate_session_host_checks'};
    }
    const executionIdentities = executionIdentitiesFor(task);
    let snapshot;
    let initial = verifierCandidateFor(resolvedVerifierAdapter, null);
    const strict = !frozenRouting.allowUnverifiedIdentity;
    if (strict) {
      try {
        snapshot = await loadInventory();
      } catch (error) {
        return {
          verdict: 'fail',
          reason: `无法读取验收候选库存，不能确认独立验收：${error?.message || error}`,
          by: resolvedVerifierAdapter,
          category: 'verification',
          retryable: false,
          incomplete: true,
          relayUsed: false,
        };
      }
      initial = verifierCandidateFor(resolvedVerifierAdapter, snapshot);
      const preflight = independentVerifierSelection(initial, executionIdentities);
      if (!preflight.candidate) {
        return {
          verdict: 'fail',
          reason: `没有可确认独立验收的候选：${preflight.reason}`,
          by: resolvedVerifierAdapter,
          category: 'verification',
          retryable: false,
          incomplete: true,
          relayUsed: false,
        };
      }
    }
    const first = await verify({
      task,
      result,
      cwd,
      adapter: resolvedVerifierAdapter,
      candidate: initial,
      model: initial.modelId,
      signal,
      adapterRunners,
    });
    if (first.verdict === 'pass') {
      try {
        if (strict) {
          snapshot ||= await loadInventory();
        }
        const checked = verifierCandidateFor(resolvedVerifierAdapter, snapshot);
        const selection = independentVerifierSelection(checked, executionIdentities);
        if (!selection.candidate) {
          return {
            verdict: 'fail',
            reason: `验收结论存在，但无法确认验收者独立于执行者：${selection.reason}`,
            by: resolvedVerifierAdapter,
            category: 'verification',
            retryable: false,
            incomplete: true,
            relayUsed: false,
          };
        }
        return {
          ...first,
          incomplete: false,
          relayUsed: false,
          independenceBasis: selection.independenceBasis,
        };
      } catch (error) {
        return {
          verdict: 'fail',
          reason: `无法确认验收者身份，不能判定独立验收通过：${error?.message || error}`,
          by: resolvedVerifierAdapter,
          category: 'verification',
          retryable: false,
          incomplete: true,
          relayUsed: false,
        };
      }
    }
    if (first.category !== 'balance') return { ...first, relayUsed: false };
    const permitted=relayDecision(first,{role:'verify',relays:relayEvidence.filter(e=>e.decision==='selected'),maxHopsPerRole:frozenRouting.maxHopsPerRole});
    if(!permitted.relay)return {...first,relayUsed:false,incomplete:true,reason:first.reason+'；'+permitted.reason};
    try {
      snapshot ||= await loadInventory();
    } catch (error) {
      return {
        ...first,
        reason: `${first.reason}；无法读取接力候选：${error?.message || error}`,
        incomplete: true,
        relayUsed: false,
      };
    }
    const candidates = (snapshot?.candidates || []).filter(candidate =>
      candidate.adapterId
      && candidate.adapterId !== resolvedVerifierAdapter
      && candidate.health === 'ready');
    const selection = selectModelCandidate({
      role: 'verify',
      candidates,
      config: frozenRouting,
      executionIdentities,
      usedCandidateIds: [initial.candidateId],
    });
    if (!selection.candidate) {
      recordRelayDecision({
        decision: 'stopped',
        status: 'stopped',
        role: 'verify',
        taskId: task.id,
        reason: `验收器余额不足，且没有可用的独立验收候选：${selection.reason}`,
        selectionReason: selection.reason,
        failureCategory: 'balance',
        fromAdapterId: resolvedVerifierAdapter,
        from: initial,
        excluded: selection.excluded,
        observedChanges: result?.evidence?.observedChanges || [],
      });
      return {
        ...first,
        reason: `验收器余额不足，且没有可用的独立验收候选：${selection.reason}`,
        incomplete: true,
        relayUsed: false,
      };
    }
    if(!reserveRoleRelay('verify'))return {...first,relayUsed:false,incomplete:true,reason:'本工作验收接力次数已耗尽'};
    const relayDecisionEntry = recordRelayDecision({
      decision: 'selected',
      status: 'started',
      role: 'verify',
      taskId: task.id,
      targetTaskId: `${taskBaseId(task.id)}-verify-relay1`,
      reason: selection.reason,
      selectionReason: selection.reason,
      failureCategory: 'balance',
      fromAdapterId: resolvedVerifierAdapter,
      toAdapterId: selection.candidate.adapterId,
      from: initial,
      to: selection.candidate,
      excluded: selection.excluded,
      observedChanges: result?.evidence?.observedChanges || [],
    });
    emit({
      type: 'model_relay',
      role: 'verify',
      taskId: task.id,
      from: safeCandidate(initial),
      to: safeCandidate(selection.candidate),
      reason: selection.reason,
    });
    const second = await verify({
      task,
      result,
      cwd,
      adapter: selection.candidate.adapterId,
      candidate: selection.candidate,
      model: selection.candidate.modelId,
      signal,
      adapterRunners,
    });
    finishRelayDecision(relayDecisionEntry.relayId, {
      status: second.verdict === 'pass' ? 'succeeded' : 'failed',
      outcome: second.verdict === 'pass'
        ? second.reason || '独立验收通过'
        : second.reason || second.error || '接力验收未通过',
    });
    return {
      ...second,
      relayUsed: true,
      relayedFrom: relayDecisionEntry.from,
      independenceBasis: selection.independenceBasis,
      incomplete: second.verdict !== 'pass' || second.incomplete === true,
    };
  }
  async function verifyWithRelay(task, result) {
    const callId=crypto.randomUUID(),startedAt=new Date().toISOString();
    let before;
    try{before=takeFilesSnapshot(cwd,{allowedPaths:task.allowedPaths});}
    catch(error){
      return {
        verdict:'fail',reason:`验收前成果取证失败：${error.message||error}`,by:resolvedVerifierAdapter,
        category:'verification',retryable:false,incomplete:true,relayUsed:false,
        evidence:{callId,startedAt,finishedAt:new Date().toISOString(),integrityChecked:false,changedFiles:[]},
      };
    }
    if(before.complete!==true)return {
      verdict:'fail',reason:`验收前成果取证不完整：${before.incompleteReason||'原因未知'}`,by:resolvedVerifierAdapter,
      category:'verification',retryable:false,incomplete:true,relayUsed:false,
      evidence:{callId,startedAt,finishedAt:new Date().toISOString(),integrityChecked:false,changedFiles:[]},
    };
    const beforeHash=snapshotHash(before);
    const contractHash=crypto.createHash('sha256').update(JSON.stringify({
      goal:task.goal,acceptance:task.acceptance,allowedPaths:task.allowedPaths,adapterId:task.adapterId,
    })).digest('hex');
    const checkedTask={...task,contractHash,manifestHash:beforeHash};
    const verdict=await verifyWithRelayUnchecked(checkedTask,result);
    let after;
    try{after=takeFilesSnapshot(cwd,{allowedPaths:task.allowedPaths});}
    catch(error){after=null;}
    const changes=after?diffSnapshots(before,after):{added:[],modified:[],removed:[]};
    const changedFiles=[...changes.added,...changes.modified,...changes.removed].sort();
    const evidence={
      callId,contractHash,manifestHash:beforeHash,beforeHash,afterHash:after?snapshotHash(after):null,
      startedAt,finishedAt:new Date().toISOString(),integrityChecked:Boolean(after?.complete===true),
      changedFiles,incompleteReason:after?.complete===true?null:(after?.incompleteReason||'验收后成果取证失败'),
    };
    writeJson(path.join(runCtx.dir,'tasks',`${task.id}.verification-manifest.json`),evidence);
    if(!after||after.complete!==true)return {
      ...verdict,verdict:'fail',reason:`验收后成果取证不完整：${evidence.incompleteReason}`,
      by:verdict.by||resolvedVerifierAdapter,category:'verification',retryable:false,incomplete:true,
      evidence:{...verdict.evidence,...evidence},
    };
    if(changedFiles.length)return {
      ...verdict,verdict:'fail',reason:'验收期间改动业务文件：'+changedFiles.join('、'),
      by:verdict.by||resolvedVerifierAdapter,category:'verification',retryable:false,incomplete:true,
      evidence:{...verdict.evidence,...evidence},
    };
    return {...verdict,contractHash,manifestHash:beforeHash,evidence:{...verdict.evidence,...evidence},incomplete:verdict.incomplete===true};
  }
  async function execute(batch) {
    emit({type:'phase',phase:'executing',needsUser:false,reason:null});
    resolveUploads(cwd,attachments,attachmentSnapshot);
    const batchResults = await executeAll({ tasks: batch, adapter: adapterId, concurrency, signal, adapterRunners,
      resolveExecutionIdentity, requireExecutionIdentity:doVerify&&verificationMode==='identity'&&!frozenRouting.allowUnverifiedIdentity,
      log, onTaskStart: t => {
        if (!Array.isArray(t.executionSource) || !t.executionSource.length) {
          t.executionSource = [sourceForAdapter(t.adapterId || adapterId)];
        }
        persist(t);
      }, onTaskDone: (t, r, raw) => {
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
    const v = await verifyWithRelay(task, entry.result);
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
    if (entry.result.status === TASK_STATUS.OK && (v.verdict !== 'pass' || v.incomplete)) task.status = entry.result.status = TASK_STATUS.REJECTED;
    else if (entry.result.status === TASK_STATUS.TIMEOUT) {
      task.status = entry.result.status = v.verdict === 'pass' && eligible ? TASK_STATUS.OK : TASK_STATUS.REJECTED;
    }
    persist(task, entry.result);
    log(`${v.verdict === 'pass' ? '✓' : '✗'} ${task.id}：${v.reason}`);
  }
  try {
    emit({ type: 'status', text: '规划中…' });
    if(preflight){
      let checked;
      try{checked=await preflight({cwd,signal});}
      catch{checked={ok:false,reason:'environment_check_failed'};}
      writeJson(path.join(runCtx.dir,'preflight.json'),checked);
      if(checked?.ok!==true)throw new Error('环境预检未通过：'+(checked?.reason||'未提供有效检查结果'));
    }
    checkAbort();
    const plan = suppliedTasks ? { tasks: suppliedTasks, fallback: false, adapter: 'hermes-main' }
        : await planTask({ goal, cwd, adapter: plannerAdapter, signal });
    writeRaw(runCtx, 'plan.raw.txt', JSON.stringify(plan, null, 2));
    for (const spec of plan.tasks) {
      const task = makeTask({ ...spec, cwd });
      if (spec.adapterId) task.adapterId = spec.adapterId;
      if (!Array.isArray(task.executionSource) || !task.executionSource.length) {
        task.executionSource = [sourceForAdapter(task.adapterId || adapterId)];
      }
      tasks.push(task);
    }
    // All pending contracts exist before the first adapter is dispatched.
    persistPlan();
    for (const task of tasks) persist(task);
    writeJson(path.join(routingDir, 'initial.json'), {
      ...initialRouting,
      sources: tasks.map(task => ({ taskId: task.id, adapterId: task.adapterId || adapterId })),
    });
    writeJson(path.join(runCtx.dir,'mandate.json'),{policy,sourceRunId:sourceRunId||null,attachments,attachmentSnapshot,cwd,goal,tasks:tasks.map(t=>({...t}))});
    checkAbort();
    emit({ type: 'plan', runId: runCtx.id, tasks: tasks.map(t => ({ id: t.id, title: t.title })) });
    const initialBatch = [...tasks];
    await execute(initialBatch);
    const executionRelays = await createExecutionRelays(initialBatch);
    if (executionRelays.length) {
      for (const relay of executionRelays) {
        tasks.push(relay);
        persist(relay);
      }
      persistPlan();
      writeJson(path.join(runCtx.dir,'mandate.json'),{policy,sourceRunId:sourceRunId||null,attachments,attachmentSnapshot,cwd,goal,tasks:tasks.map(t=>({...t}))});
      try {
        await execute(executionRelays);
        for (const relay of executionRelays) {
          const entry = relayEvidence.find(item => item.targetTaskId === relay.id);
          if (!entry) continue;
          const relayResult = results.get(relay.id)?.result;
          finishRelayDecision(entry.relayId, {
            status: relayResult?.status === TASK_STATUS.OK ? 'succeeded' : 'failed',
            outcome: relayResult?.summary || relayResult?.failure?.blockedAt || `执行状态：${relayResult?.status || 'unknown'}`,
          });
        }
      } catch (error) {
        for (const relay of executionRelays) {
          const entry = relayEvidence.find(item => item.targetTaskId === relay.id);
          if (entry?.status === 'started') finishRelayDecision(entry.relayId, { status: 'failed', outcome: error.message || error });
        }
        throw error;
      }
    }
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
    const latest = new Map(tasks.map(task => [taskBaseId(task.id), task]));
    const complete = [...latest.values()].every(task => task.status === TASK_STATUS.OK);
    runCtx.meta = { ...runCtx.meta, sourceRunId:sourceRunId||null, attachments, attachmentSnapshot, policyVersion:policy?.version||null, finishedAt: new Date().toISOString(),
      status: tasks.some(t => t.status === TASK_STATUS.INTERRUPTED) ? TASK_STATUS.INTERRUPTED
        : stopped ? TASK_STATUS.CANCELLED : runError ? 'failed'
        : complete ? 'ok' : 'failed',
      verificationMode,maxTaskBudgetMs,
      error: runError?.message || (stopped ? '运行已取消' : !complete ? '存在未完成或未通过的任务' : null) };
    writeJson(path.join(runCtx.dir, 'meta.json'), runCtx.meta);
  }
}

/** 把结果压成一段人话。 */
export function buildSummary(tasks, results, verdicts) {
  const groups = new Map();
  for (const t of tasks) {
    const base = taskBaseId(t.id);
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
    lines.push(`${icon} ${base} ${attempts[0].title.replace(/（(?:改派|接力)）$/, "")}${tried}`);
    if (r?.summary) lines.push(`  ${r.summary}`);
    if (r?.failure) lines.push(`  卡在：${r.failure.blockedAt}`);
    if (v) lines.push(`  验收：${v.verdict} — ${v.reason}`);
  }
  const head = bad === 0 ? `全部做完了（${ok} 条）` : `做完 ${ok} 条，${bad} 条没成`;
  return `${head}\n\n${lines.join("\n")}`;
}
