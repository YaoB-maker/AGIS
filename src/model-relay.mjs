import crypto from 'node:crypto';
import { classifyFailure } from './policy.mjs';
import {
  defaultRoutingConfig,
  relayDecision,
  selectModelCandidate,
} from './model-routing.mjs';

function safeText(value, maxLength = 500) {
  return String(value || '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/sk-[\w-]+/g, '[已隐藏]')
    .slice(0, maxLength);
}

function safeCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const remaining = candidate.remaining == null || candidate.remaining === '' ? null : Number(candidate.remaining);
  return {
    candidateId: safeText(candidate.candidateId, 200),
    adapterId: candidate.adapterId == null ? null : safeText(candidate.adapterId, 200),
    providerId: candidate.providerId == null ? null : safeText(candidate.providerId, 200),
    accountId: candidate.accountId == null ? null : safeText(candidate.accountId, 200),
    modelId: candidate.modelId == null ? null : safeText(candidate.modelId, 256),
    identityVerified: candidate.identityVerified === true,
    funding: safeText(candidate.funding, 40),
    remaining: Number.isFinite(remaining) ? remaining : null,
    unit: candidate.unit == null ? null : safeText(candidate.unit, 40),
  };
}

function currentAccountId(env) {
  const endpoint = String(env.AGIS_HERMES_BASE_URL || env.MAGPIE_URL || 'http://127.0.0.1:3425')
    .trim()
    .toLowerCase();
  return crypto.createHash('sha256').update(`hermes\0${endpoint}`).digest('hex');
}

export function initialRoleCandidate(role, env = process.env) {
  const modelId = String(env.AGIS_HERMES_MODEL || 'deepseek/deepseek-flash').trim();
  const accountId = currentAccountId(env);
  return {
    candidateId: `current:${crypto.createHash('sha256').update(`${role}\0${modelId}\0${accountId}`).digest('hex').slice(0, 20)}`,
    adapterId: 'hermes',
    providerId: 'hermes-gateway',
    accountId,
    modelId,
    health: 'ready',
    funding: 'unknown',
    remaining: null,
    unit: null,
    roleCapabilities: [role],
    identityVerified: false,
  };
}

function successful(result) {
  return Boolean(result && typeof result === 'object' && result.ok === true);
}

function normalizeResult(value) {
  if (value && typeof value === 'object') return value;
  return { ok: value === true, text: value == null ? '' : String(value) };
}

async function invokeSafely(invoke, candidate, signal) {
  if (signal?.aborted) return { ok: false, cancelled: true, error: '任务已取消（未启动模型调用）' };
  try {
    return normalizeResult(await invoke(candidate));
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') {
      return { ok: false, cancelled: true, error: '任务已取消' };
    }
    return { ok: false, error: safeText(error?.message || error || '模型调用失败') };
  }
}

function sameFailedIdentity(left, right) {
  if (!left || !right) return false;
  if (left.candidateId && right.candidateId && left.candidateId === right.candidateId) return true;
  const sameModel = left.modelId && right.modelId && left.modelId === right.modelId;
  const sameProvider = left.providerId && right.providerId && left.providerId === right.providerId;
  if (sameModel && sameProvider) return true;
  return Boolean(sameProvider && left.accountId && right.accountId && left.accountId === right.accountId);
}

const RELAY_SIDE_EFFECT_KEYS = [
  'learningChanges',
  'memoryChanges',
  'skillChanges',
  'projectChanges',
  'sideEffects',
];

function sideEffects(result) {
  for (const key of RELAY_SIDE_EFFECT_KEYS) {
    if (Array.isArray(result?.[key]) && result[key].length) return key;
  }
  if (Array.isArray(result?.toolEvents) && result.toolEvents.length) return 'toolEvents';
  return null;
}

function failureOutcome(result) {
  const classified = classifyFailure(result);
  return {
    category: classified.category,
    retryable: classified.retryable === true,
    reason: safeText(result?.error || result?.summary || result?.text || '候选调用失败'),
  };
}

function relayEvent({ role, from, to, sequence, decision = 'selected', status = 'started',
  selectionReason = null, excluded = [], failureCategory = 'balance' }) {
  return {
    relayId: crypto.randomUUID(),
    type: 'model_relay',
    role,
    sequence,
    decision,
    status,
    reason: 'balance_exhausted',
    selectionReason,
    failureCategory,
    excluded,
    startedAt: new Date().toISOString(),
    from: safeCandidate(from),
    to: safeCandidate(to),
  };
}

export async function runRoleWithRelay({
  role,
  initialCandidate,
  invoke,
  inventory,
  config = defaultRoutingConfig(),
  executionIdentities = [],
  usedCandidateIds = [],
  onRelay = () => {},
  onRelayLedger = () => {},
  claimRelay,
  signal,
} = {}) {
  if (typeof invoke !== 'function') throw new Error('invoke 必须是函数');
  if (!initialCandidate || typeof initialCandidate !== 'object') throw new Error('初始模型候选缺失');
  const relays = [];
  const relayLedger = [];
  let candidate = initialCandidate;
  let result = await invokeSafely(invoke, candidate, signal);
  if (successful(result)) return { result, candidate, relays, relayLedger, stoppedReason: null };
  if (result.cancelled || signal?.aborted) {
    return { result, candidate, relays, relayLedger, stoppedReason: '用户已停止，未启动模型接力' };
  }
  const decision = relayDecision(result, {
    role,
    relays,
    maxHopsPerRole: config.maxHopsPerRole,
  });
  if (!decision.relay) {
    return { result, candidate, relays, relayLedger, stoppedReason: decision.reason };
  }
  const sideEffectKey = sideEffects(result);
  if (sideEffectKey) {
    const stoppedReason = sideEffectKey === 'learningChanges'
      ? '复盘已产生经验文件改动，不能自动接力并重复写入'
      : '失败回合已产生工具或经验副作用，不能自动接力并重放请求';
    const stopped = relayEvent({
      role,
      from: initialCandidate,
      to: null,
      sequence: 1,
      decision: 'stopped',
      status: 'stopped',
      failureCategory: 'balance',
    });
    stopped.outcome = { reason: stoppedReason };
    relayLedger.push(stopped);
    await onRelayLedger(stopped);
    return {
      result,
      candidate,
      relays,
      relayLedger,
      stoppedReason,
    };
  }
  if (signal?.aborted) {
    return { result, candidate, relays, relayLedger, stoppedReason: '用户已停止，未启动模型接力' };
  }

  let snapshot;
  try {
    snapshot = typeof inventory === 'function' ? await inventory() : inventory;
  } catch (error) {
    const stopped = relayEvent({
      role,
      from: initialCandidate,
      to: null,
      sequence: 1,
      decision: 'stopped',
      status: 'stopped',
      failureCategory: 'balance',
    });
    stopped.outcome = { reason: `候选库存读取失败：${safeText(error?.message || error || '未知错误')}` };
    relayLedger.push(stopped);
    await onRelayLedger(stopped);
    return {
      result,
      candidate,
      relays,
      relayLedger,
      stoppedReason: `候选库存读取失败：${safeText(error?.message || error || '未知错误')}`,
    };
  }
  const candidates = (Array.isArray(snapshot?.candidates) ? snapshot.candidates : [])
    .filter(item => !sameFailedIdentity(item, initialCandidate));
  const selection = selectModelCandidate({
    role,
    candidates,
    config,
    executionIdentities,
    usedCandidateIds: [
      ...(Array.isArray(usedCandidateIds) ? usedCandidateIds : []),
      initialCandidate.candidateId,
      ...relays.map(event => event.to?.candidateId).filter(Boolean),
    ],
  });
  if (!selection.candidate) {
    const stopped = relayEvent({
      role,
      from: initialCandidate,
      to: null,
      sequence: 1,
      decision: 'stopped',
      status: 'stopped',
      selectionReason: selection.reason,
      excluded: selection.excluded,
      failureCategory: 'balance',
    });
    stopped.outcome = { reason: selection.reason };
    relayLedger.push(stopped);
    await onRelayLedger(stopped);
    return { result, candidate, relays, relayLedger, stoppedReason: selection.reason };
  }
  if (typeof claimRelay === 'function') {
    const claim = await claimRelay({
      role,
      candidateId: selection.candidate.candidateId,
    });
    if (claim?.accepted !== true) {
      const stopped = relayEvent({
        role,
        from: initialCandidate,
        to: null,
        sequence: 1,
        decision: 'stopped',
        status: 'stopped',
        selectionReason: selection.reason,
        excluded: selection.excluded,
        failureCategory: 'balance',
      });
      stopped.outcome = {
        reason: '当前工作该角色已使用接力机会，候选别名不能再次接力',
      };
      relayLedger.push(stopped);
      await onRelayLedger(stopped);
      return {
        result,
        candidate,
        relays,
        relayLedger,
        stoppedReason: stopped.outcome.reason,
      };
    }
  }
  if (signal?.aborted) {
    return { result, candidate, relays, relayLedger, stoppedReason: '用户已停止，未启动模型接力' };
  }

  const event = relayEvent({
    role,
    from: initialCandidate,
    to: selection.candidate,
    sequence: relays.length + 1,
    selectionReason: selection.reason,
    excluded: selection.excluded,
  });
  relays.push(event);
  relayLedger.push(event);
  await onRelay(event);
  await onRelayLedger(event);
  if (signal?.aborted) {
    const stopped = { ...event, status: 'stopped', finishedAt: new Date().toISOString(), outcome: { reason: '用户已停止，接力候选未启动' } };
    relayLedger[relayLedger.length - 1] = stopped;
    await onRelayLedger(stopped);
    return { result, candidate, relays, relayLedger, stoppedReason: '用户已停止，接力候选未启动' };
  }
  candidate = selection.candidate;
  result = await invokeSafely(invoke, candidate, signal);
  const finished = {
    ...event,
    status: successful(result) ? 'succeeded' : result.cancelled || signal?.aborted ? 'stopped' : 'failed',
    finishedAt: new Date().toISOString(),
    outcome: successful(result)
      ? { reason: '候选调用成功' }
      : failureOutcome(result),
  };
  relayLedger[relayLedger.length - 1] = finished;
  await onRelayLedger(finished);
  if (successful(result)) return { result, candidate, relays, relayLedger, stoppedReason: null };
  if (result.cancelled || signal?.aborted) {
    return { result, candidate, relays, relayLedger, stoppedReason: '用户已停止，接力候选已结束' };
  }
  const finalDecision = relayDecision(result, {
    role,
    relays,
    maxHopsPerRole: config.maxHopsPerRole,
  });
  const classification = classifyFailure(result);
  return {
    result,
    candidate,
    relays,
    relayLedger,
    stoppedReason: finalDecision.relay
      ? safeText(result.error || '接力候选调用失败')
      : `${finalDecision.reason}；失败分类：${classification.category}`,
  };
}
