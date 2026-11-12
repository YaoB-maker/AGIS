import {redactDiagnostics} from './diagnostics.mjs';

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'execution_unknown']);
const HASH = /^[a-f0-9]{64}$/i;

function text(value, maxLength = 1000) {
  return typeof value === 'string' ? redactDiagnostics(value).slice(0, maxLength) : null;
}

function strings(value, maxItems = 100) {
  return (Array.isArray(value) ? value : [])
    .slice(0, maxItems)
    .map(item => text(item, 2000))
    .filter(Boolean);
}

function number(value) {
  return Number.isFinite(value) ? value : null;
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function hash(value) {
  return typeof value === 'string' && HASH.test(value) ? value.toLowerCase() : null;
}

function time(value) {
  const safe = text(value, 80);
  return safe && !Number.isNaN(Date.parse(safe)) ? safe : null;
}

function evidenceRef(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    kind: text(value.kind, 100),
    batchId: text(value.batchId, 150),
    taskId: text(value.taskId, 150),
    sha256: hash(value.sha256),
    byteLength: integer(value.byteLength),
  };
}

function status(value, fallback = 'unknown') {
  return text(value, 80) || fallback;
}

export function aggregateStatus(values) {
  const present = values.map(value => status(value, '')).filter(Boolean);
  if (!present.length) return 'not_recorded';
  if (present.includes('execution_unknown')) return 'execution_unknown';
  if (present.some(value => ['queued', 'running', 'waiting_user', 'stopping'].includes(value))) return 'running';
  if (present.every(value => value === 'succeeded')) return 'succeeded';
  if (present.includes('failed')) return 'failed';
  if (present.includes('cancelled')) return 'cancelled';
  if (present.includes('interrupted')) return 'interrupted';
  return present.at(-1);
}

export function aggregateVerificationStatus(values) {
  const present = values.map(value => status(value, '')).filter(Boolean);
  if (!present.length) return 'not_recorded';
  if (present.some(value => ['fail', 'failed'].includes(value))) return 'failed';
  if (present.some(value => ['incomplete', 'unknown', 'not_verified'].includes(value))) return 'not_verified';
  if (present.every(value => ['pass', 'verified'].includes(value))) return 'pass';
  return present.at(-1);
}

export function aggregateAdoptionStatus(values) {
  const present = values.map(value => status(value, '')).filter(Boolean);
  if (!present.length) return 'not_recorded';
  if (present.includes('execution_unknown')) return 'execution_unknown';
  if (present.some(value => ['fail', 'failed', 'rejected', 'conflict'].includes(value))) return 'failed';
  if (present.includes('cancelled')) return 'cancelled';
  if (present.includes('interrupted')) return 'interrupted';
  if (present.some(value => ['queued', 'running', 'waiting_user', 'stopping', 'pending'].includes(value))) return 'running';
  if (present.includes('unknown')) return 'unknown';
  if (present.includes('incomplete')) return 'incomplete';
  if (present.includes('not_recorded')) return 'not_recorded';
  if (present.every(value => ['adopted', 'completed', 'succeeded'].includes(value))) return 'adopted';
  return 'unknown';
}

function statusMatches(value, target) {
  const current = status(value, '');
  if (target === 'failed') return ['fail', 'failed'].includes(current);
  if (target === 'not_verified') return ['incomplete', 'unknown', 'not_verified'].includes(current);
  if (target === 'pass') return ['pass', 'verified'].includes(current);
  if (target === 'adopted') return ['adopted', 'completed', 'succeeded'].includes(current);
  return current === target;
}

function latestStatusRecord(records, target) {
  if (!target) return null;
  return records.filter(Boolean).findLast(record => statusMatches(record.status, target)) || null;
}

function nativeSession(job) {
  const event = [...(Array.isArray(job.events) ? job.events : [])]
    .reverse()
    .find(item => item?.type === 'native_session');
  if (!event) return null;
  return {
    sessionId: text(event.sessionId, 200),
    model: text(event.model, 256),
    cwd: text(event.cwd, 1000),
    profile: text(event.profile, 200),
    gateway: text(event.gateway, 300),
  };
}

function budget(job) {
  if (job.deadline === null || job.deadline === undefined) {
    return {
      kind: 'external_unknown',
      deadline: null,
      outerDeadline: 'none',
      cost: {status: 'unknown', actual: null, estimate: null, reason: 'Hermes 内部模型调用与费用由外部会话管理'},
    };
  }
  return {
    kind: 'bounded',
    deadline: time(job.deadline),
    outerDeadline: 'agis',
    cost: {status: 'unknown', actual: null, estimate: null, reason: '外部 Agent 调用数不代表模型内部请求数或费用'},
  };
}

function invocation(task) {
  const source = task?.result?.invocation || task?.invocation;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const identity = source.identity;
  return {
    id: text(source.id, 200),
    adapterId: text(source.adapterId || task.adapterId, 200),
    mode: text(source.mode, 80),
    nativeSessionId: text(source.nativeSessionId || source.sessionId, 300),
    pid: Number.isSafeInteger(source.pid) && source.pid > 0 ? source.pid : null,
    startedAt: time(source.startedAt || task.startedAt),
    finishedAt: time(source.finishedAt || task.finishedAt),
    processExited: source.processExited === true,
    treeExitConfirmed: source.treeExitConfirmed === true,
    identity: identity && typeof identity === 'object' && !Array.isArray(identity) ? {
      identityVerified: identity.identityVerified === true,
      source: text(identity.source, 100),
      observationId: text(identity.observationId, 300),
      modelId: text(identity.modelId, 256),
      providerId: text(identity.providerId, 200),
      accountId: text(identity.accountId, 200),
    } : null,
  };
}

function taskView(task) {
  const result = task?.result && typeof task.result === 'object' && !Array.isArray(task.result) ? task.result : null;
  const failure = result?.failure;
  return {
    id: text(task?.id, 150),
    title: text(task?.title, 1000),
    role: text(task?.role, 40),
    adapterId: text(task?.adapterId, 200),
    status: status(task?.status),
    reason: text(task?.reason, 1000),
    attemptId: text(task?.attemptId, 200),
    dependsOn: strings(task?.dependsOn),
    sourceTaskIds: strings(task?.sourceTaskIds),
    startedAt: time(task?.startedAt),
    finishedAt: time(task?.finishedAt),
    manifestHash: hash(task?.manifestHash),
    manifestBeforeHash: hash(task?.manifestBeforeHash),
    manifestAfterHash: hash(task?.manifestAfterHash),
    manifestEvidence: task?.manifestEvidence && typeof task.manifestEvidence === 'object' && !Array.isArray(task.manifestEvidence) ? {
      integrityChecked: task.manifestEvidence.integrityChecked === true,
      beforeComplete: task.manifestEvidence.beforeComplete === true,
      afterComplete: task.manifestEvidence.afterComplete === true,
      beforeError: text(task.manifestEvidence.beforeError, 2000),
      afterError: text(task.manifestEvidence.afterError, 2000),
      changedFiles: strings(task.manifestEvidence.changedFiles),
      observedChanges: strings(task.manifestEvidence.observedChanges),
    } : null,
    invocation: invocation(task),
    workerState: task?.workerState && typeof task.workerState === 'object' && !Array.isArray(task.workerState) ? {
      status: status(task.workerState.status),
      needsUser: task.workerState.needsUser === true,
      message: text(task.workerState.message, 4000),
      continuation: text(task.workerState.continuation, 80),
    } : null,
    result: result ? {
      status: status(result.status),
      summary: text(result.summary, 4000),
      needsUser: result.needsUser === true,
      failure: failure && typeof failure === 'object' && !Array.isArray(failure) ? {
        category: text(failure.category, 80),
        retryable: failure.retryable === true,
        reason: text(failure.reason, 2000),
        blockedAt: text(failure.blockedAt, 2000),
      } : null,
      commands: strings(result.evidence?.commands),
      changedFiles: strings(result.evidence?.changedFiles),
      artifacts: strings(result.artifacts || result.evidence?.artifacts),
    } : null,
    resultRef: evidenceRef(task?.resultRef),
  };
}

function verificationView(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    status: status(value.status),
    reason: text(value.reason, 3000),
    manifestHash: hash(value.manifestHash),
    verifiedAt: time(value.verifiedAt || value.createdAt),
    evidenceRef: evidenceRef(value.evidenceRef),
  };
}

function adoptionView(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    status: status(value.status),
    requestId: text(value.requestId, 150),
    deliveryHash: hash(value.deliveryHash || value.hash),
    manifestHash: hash(value.manifestHash),
    reason: text(value.reason || value.message, 3000),
    adoptedAt: time(value.adoptedAt || value.finishedAt || value.createdAt),
    evidenceRef: evidenceRef(value.evidenceRef),
  };
}

function batchView(batch) {
  const source = batch && typeof batch === 'object' && !Array.isArray(batch) ? batch : {};
  const tasks = (Array.isArray(source.tasks) ? source.tasks : []).slice(0, 4).map(taskView);
  const resultRefs = tasks.map(task => task.resultRef).filter(Boolean);
  return {
    batchId: text(source.batchId, 150),
    status: status(source.status),
    reason: text(source.reason, 2000),
    needsUser: source.needsUser === true || tasks.some(task => task.workerState?.needsUser === true),
    verificationStatus: status(source.verificationStatus, 'not_verified'),
    verification: verificationView(source.verification),
    adoption: adoptionView(source.adoption),
    eventSequence: integer(source.eventSequence),
    cursor: integer(source.cursor),
    resultVersion: integer(source.resultVersion),
    resultId: text(source.resultId, 250),
    createdAt: time(source.createdAt),
    updatedAt: time(source.updatedAt),
    tasks,
    evidenceRefs: [
      evidenceRef(source.contractRef),
      ...resultRefs,
    ].filter(Boolean),
  };
}

function stage(id, statusValue, source, summary) {
  return {id, status: status(statusValue), source, summary};
}

export function buildCallChainView({
  job,
  batches = [],
  verification = null,
  adoption = null,
  dispatchSummary = null,
  dispatchLookup = {available: true},
  now = Date.now,
} = {}) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) throw new TypeError('A public job record is required');

  const mode = job.nativeMode === true || job.deadline === null ? 'native_chat' : 'legacy_pipeline';
  const allBatchViews = (Array.isArray(batches) ? batches : []).map(batchView);
  const summary = dispatchSummary && typeof dispatchSummary === 'object' && !Array.isArray(dispatchSummary)
    ? dispatchSummary
    : null;
  const batchCount = integer(summary?.batchCount) ?? allBatchViews.length;
  const batchList = summary ? allBatchViews : allBatchViews.slice(-100);
  const batchesOmitted = integer(summary?.batchesOmitted) ?? Math.max(0, batchCount - batchList.length);
  const batchesTruncated = summary?.batchesTruncated === true || batchesOmitted > 0;
  const dispatched = batchCount > 0 || batchList.length > 0;
  const lookupAvailable = dispatchLookup?.available !== false;
  const dispatchStatus = !lookupAvailable
    ? 'unavailable'
    : status(summary?.dispatchStatus, '') || (dispatched ? aggregateStatus(allBatchViews.map(batch => batch.status)) : 'not_recorded');
  const executionStatus = status(summary?.executionStatus, '')
    || aggregateStatus(allBatchViews.flatMap(batch => batch.tasks.map(task => task.status)));
  const verificationDetails = [
    verificationView(verification),
    ...allBatchViews.map(batch => batch.verification),
  ].filter(Boolean);
  const verified = status(summary?.verificationStatus, '')
    || aggregateVerificationStatus([
      ...allBatchViews.map(batch => batch.verificationStatus),
      ...verificationDetails.map(record => record.status),
    ]);
  const recordedVerification = latestStatusRecord(verificationDetails, verified);
  const explicitAdoption = adoptionView(adoption);
  const adoptionDetails = [
    explicitAdoption,
    ...allBatchViews.map(batch => batch.adoption),
  ].filter(Boolean);
  const batchAdoptionStatuses = allBatchViews.map(batch => batch.adoption?.status || 'not_recorded');
  const adopted = status(summary?.adoptionStatus, '')
    || aggregateAdoptionStatus(explicitAdoption
      ? [explicitAdoption.status, ...batchAdoptionStatuses.filter(value => value !== 'not_recorded')]
      : batchAdoptionStatuses);
  const recordedAdoption = latestStatusRecord(adoptionDetails, adopted);
  const session = nativeSession(job);
  const generatedAt = new Date(now()).toISOString();
  const eventSequence = Array.isArray(job.events) ? job.events.length : 0;
  const sequence = Math.max(
    eventSequence,
    integer(summary?.sequence) || 0,
    ...allBatchViews.map(batch => Math.max(batch.eventSequence || 0, batch.cursor || 0)),
  );

  return {
    version: 1,
    controllerWorkId: text(job.id, 150),
    requestId: text(job.requestId, 150),
    generatedAt,
    sequence,
    round: {
      mode,
      status: status(job.status),
      phase: status(job.phase, 'unknown'),
      reason: text(job.reason, 2000),
      needsUser: job.needsUser === true,
      terminal: TERMINAL_STATUSES.has(job.status),
      startedAt: time(job.startedAt),
      finishedAt: time(job.finishedAt),
      native: session || {
        sessionId: null,
        model: null,
        cwd: null,
        profile: null,
        gateway: null,
      },
      budget: budget(job),
      evidence: {
        eventCount: eventSequence,
        runId: text(job.runId, 200),
        jobRecord: `/api/jobs/${encodeURIComponent(String(job.id || ''))}`,
      },
    },
    dispatch: {
      recorded: dispatched,
      lookupStatus: !lookupAvailable ? 'unavailable' : dispatched ? 'recorded' : 'not_recorded',
      status: dispatchStatus,
      batchCount,
      batchesOmitted,
      batchesTruncated,
      reason: lookupAvailable
        ? dispatched ? null : 'native_tool_dispatch_not_recorded'
        : status(dispatchLookup?.reason, 'dispatch_service_unavailable'),
      batches: batchList,
    },
    verification: recordedVerification || {
      status: verified,
      reason: verified === 'not_verified'
        ? '任务执行完成或原生回合完成均不等于独立验收通过'
        : verified === 'failed'
          ? '至少一个批次的独立验收失败'
        : verified === 'not_recorded' ? '当前工作没有关联独立验收记录' : null,
      manifestHash: null,
      verifiedAt: null,
      evidenceRef: null,
    },
    adoption: recordedAdoption || {
      status: adopted,
      requestId: null,
      deliveryHash: null,
      manifestHash: null,
      reason: adopted === 'not_recorded'
        ? '当前工作仍有批次没有关联成果采用记录'
        : adopted === 'unknown'
          ? '至少一个批次的成果采用状态未知'
          : adopted === 'incomplete' ? '成果采用证据不完整' : null,
      adoptedAt: null,
      evidenceRef: null,
    },
    stages: [
      stage('native_round', job.status, 'job', 'Hermes 原生回合状态'),
      stage('dispatch', dispatchStatus, 'dispatch', dispatched ? 'AGIS 派发批次状态' : '未记录 AGIS 原生工具派发'),
      stage('agent_execution', executionStatus, 'dispatch.task', '执行 Agent 的结构化任务状态'),
      stage('verification', verified, 'dispatch.verificationStatus', '独立验收状态'),
      stage('adoption', adopted, 'dispatch.adoption', '成果采用状态'),
    ],
    limitations: [
      '原生回合完成状态不等同于独立验收，也不代表成果已经采用。',
      '执行 Agent 完成状态不等同于独立验收。',
      '原生 Hermes 的内部模型调用数和费用为外部不可核算；deadline=null 不表示无限预算。',
      '当前页面只展示结构化状态；自然语言中的“完成”“通过”不会提升状态。',
      ...(batchesTruncated ? [`调用链仅返回最近 ${batchList.length} 批；另有 ${batchesOmitted} 个较早批次未展开，但全部批次仍参与总体状态计算。`] : []),
    ],
  };
}
