import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { classifyFailure } from './policy.mjs';

export const FUNDING_ORDER = Object.freeze([
  'credits',
  'subscription',
  'free',
  'cash_balance',
  'metered',
  'unknown',
]);

export const RELAY_ROLES = Object.freeze(['main', 'execute', 'verify', 'reflect']);
const FUNDING_RANK = new Map(FUNDING_ORDER.map((value, index) => [value, index]));
const CONFIG_FIELDS = new Set([
  'version',
  'enabled',
  'maxHopsPerRole',
  'fundingOrder',
  'minimumCredits',
  'minimumCashBalance',
  'allowUnverifiedIdentity',
  'roleOrder',
]);

export function defaultRoutingConfig() {
  return {
    version: 1,
    enabled: true,
    maxHopsPerRole: 1,
    fundingOrder: [...FUNDING_ORDER],
    minimumCredits: 0,
    minimumCashBalance: 0,
    allowUnverifiedIdentity: false,
    roleOrder: Object.fromEntries(RELAY_ROLES.map(role => [role, []])),
  };
}

function configFile(cwd) {
  return path.join(path.resolve(cwd), '.agis', 'routing.json');
}

function readStored(cwd) {
  const file = configFile(cwd);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`无法读取 .agis/routing.json（${error.code || '读取失败'}）`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('无法读取 .agis/routing.json（JSON 格式无效）');
  }
}

function finiteNonNegative(value, name) {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} 必须是非负有限数字`);
}

function normalizeRoleOrder(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  for (const key of Object.keys(source)) {
    if (!RELAY_ROLES.includes(key)) throw new Error(`不支持的接力角色：${key}`);
    if (!Array.isArray(source[key]) || source[key].some(item => typeof item !== 'string' || !item.trim() || item.length > 200)) {
      throw new Error(`roleOrder.${key} 必须是非空候选标识数组`);
    }
  }
  return Object.fromEntries(RELAY_ROLES.map(role => {
    const list = Array.isArray(source[role]) ? source[role].map(item => item.trim()) : [];
    return [role, [...new Set(list)]];
  }));
}

function validateConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('路由配置必须是对象');
  for (const key of Object.keys(value)) if (!CONFIG_FIELDS.has(key)) throw new Error(`不支持的路由配置字段：${key}`);
  const defaults = defaultRoutingConfig();
  const config = { ...defaults, ...value, roleOrder: normalizeRoleOrder(value.roleOrder ?? defaults.roleOrder) };
  if (config.version !== 1) throw new Error('路由配置版本必须为 1');
  if (typeof config.enabled !== 'boolean') throw new Error('enabled 必须是 boolean');
  if (!Number.isInteger(config.maxHopsPerRole) || config.maxHopsPerRole < 0) throw new Error('maxHopsPerRole 必须是非负整数');
  if (config.maxHopsPerRole > 1) throw new Error('每个角色最多为 1 次自动接力');
  if (!Array.isArray(config.fundingOrder) || config.fundingOrder.length !== FUNDING_ORDER.length
    || new Set(config.fundingOrder).size !== FUNDING_ORDER.length
    || config.fundingOrder.some(item => !FUNDING_RANK.has(item))) {
    throw new Error('fundingOrder 必须包含全部且不重复的额度来源');
  }
  if (config.fundingOrder.indexOf('credits') > config.fundingOrder.indexOf('cash_balance')) {
    throw new Error('积分必须排在现金余额之前');
  }
  finiteNonNegative(config.minimumCredits, 'minimumCredits');
  finiteNonNegative(config.minimumCashBalance, 'minimumCashBalance');
  if (typeof config.allowUnverifiedIdentity !== 'boolean') throw new Error('allowUnverifiedIdentity 必须是 boolean');
  return config;
}

export function loadRoutingConfig(cwd = process.cwd()) {
  const stored = readStored(cwd);
  return validateConfig(stored == null ? defaultRoutingConfig() : stored);
}

function atomicWrite(cwd, value) {
  const file = configFile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* best-effort cleanup */ }
  }
}

export function saveRoutingConfig(cwd, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('路由配置补丁必须是对象');
  for (const key of Object.keys(patch)) if (!CONFIG_FIELDS.has(key)) throw new Error(`不支持的路由配置字段：${key}`);
  const current = loadRoutingConfig(cwd);
  const next = validateConfig({ ...current, ...patch, roleOrder: normalizeRoleOrder(patch.roleOrder ?? current.roleOrder) });
  atomicWrite(cwd, next);
  return next;
}

export function candidateIdentity(candidate = {}) {
  return {
    candidateId: String(candidate.candidateId || ''),
    adapterId: candidate.adapterId == null ? null : String(candidate.adapterId),
    modelId: candidate.modelId == null ? null : String(candidate.modelId),
    providerId: candidate.providerId == null ? null : String(candidate.providerId),
    accountId: candidate.accountId == null ? null : String(candidate.accountId),
    identityVerified: candidate.identityVerified === true,
  };
}

function hasExhaustedHardWindow(candidate) {
  return (candidate.windows || []).some(window => {
    if (!window || typeof window !== 'object' || window.blocking === false || window.informational === true) return false;
    if (window.remaining != null && Number.isFinite(Number(window.remaining)) && Number(window.remaining) <= 0) return true;
    if (window.usedPercent != null && Number.isFinite(Number(window.usedPercent)) && Number(window.usedPercent) >= 100) return true;
    if (window.used != null && window.total != null
      && Number.isFinite(Number(window.used)) && Number.isFinite(Number(window.total))
      && Number(window.used) >= Number(window.total)) return true;
    return window.remaining == null && window.total != null
      && Number.isFinite(Number(window.total)) && Number(window.total) <= 0;
  });
}

function verifierIndependent(candidate, executions, config) {
  if (!executions.length) return { ok: true, basis: 'no_execution_changes' };
  if (!config.allowUnverifiedIdentity && candidate.identityVerified !== true) {
    return { ok: false, reason: 'verifier identity unverified' };
  }
  const identity = candidateIdentity(candidate);
  for (const execution of executions) {
    const writer = candidateIdentity(execution);
    if (!config.allowUnverifiedIdentity && writer.identityVerified !== true) {
      return { ok: false, reason: 'executor identity unverified' };
    }
    const sameModel = identity.modelId && writer.modelId && identity.modelId === writer.modelId;
    const sameAccount = identity.accountId && writer.accountId && identity.accountId === writer.accountId;
    if (sameModel && sameAccount) return { ok: false, reason: 'same identity as executor' };
    if (!sameModel && !sameAccount && identity.candidateId && identity.candidateId === writer.candidateId) {
      return { ok: false, reason: 'same candidate as executor' };
    }
    if (config.allowUnverifiedIdentity) {
      if (!identity.providerId || !writer.providerId || identity.providerId === writer.providerId) {
        return { ok: false, reason: 'provider identity not independent' };
      }
    }
  }
  return { ok: true, basis: config.allowUnverifiedIdentity ? 'provider_only' : 'verified_identity' };
}

function exclusionFor(candidate, { role, config, executionIdentities, usedCandidateIds, now }) {
  if (!config.enabled) return 'routing disabled';
  if (!candidate || typeof candidate !== 'object') return 'candidate missing';
  if (candidate.kind === 'model_provider') return 'model provider cannot execute or verify work';
  if (typeof candidate.candidateId !== 'string' || !candidate.candidateId.trim()) return 'candidate id missing';
  if (usedCandidateIds.has(candidate.candidateId)) return 'candidate already used';
  if (!Array.isArray(candidate.roleCapabilities) || !candidate.roleCapabilities.includes(role)) return `role ${role} unsupported`;
  if (candidate.health !== 'ready') return `health ${candidate.health || 'unknown'}`;
  if (!FUNDING_RANK.has(candidate.funding)) return `funding ${candidate.funding || 'unknown'} unsupported`;
  if (hasExhaustedHardWindow(candidate)) return 'hard window exhausted';
  if (candidate.cooldownUntil && Date.parse(candidate.cooldownUntil) > now.getTime()) return 'candidate cooling down';
  if (candidate.runsOutAt && Date.parse(candidate.runsOutAt) <= now.getTime()) return 'candidate quota expired';
  if (Number.isFinite(Number(candidate.remaining))) {
    if (candidate.funding === 'credits' && Number(candidate.remaining) < config.minimumCredits) return 'credits below threshold';
    if (candidate.funding === 'cash_balance' && Number(candidate.remaining) < config.minimumCashBalance) return 'cash balance below threshold';
  }
  if (role === 'verify') {
    const independent = verifierIndependent(candidate, executionIdentities, config);
    if (!independent.ok) return independent.reason;
  }
  return null;
}

function timeValue(value, fallback = Number.POSITIVE_INFINITY) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

function recentSuccessValue(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function compareCandidates(role, config) {
  const order = config.roleOrder[role] || [];
  const orderIndex = item => {
    const index = order.indexOf(item.candidateId);
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  return (left, right) => {
    const funding = FUNDING_RANK.get(left.funding) - FUNDING_RANK.get(right.funding);
    if (funding) return funding;
    const expiry = timeValue(left.runsOutAt) - timeValue(right.runsOutAt);
    if (Number.isFinite(expiry) && expiry) return expiry;
    const leftRemaining = Number(left.remaining), rightRemaining = Number(right.remaining);
    if (left.unit && left.unit === right.unit && Number.isFinite(leftRemaining) && Number.isFinite(rightRemaining)
      && leftRemaining !== rightRemaining) return rightRemaining - leftRemaining;
    const success = recentSuccessValue(right.lastSuccessAt) - recentSuccessValue(left.lastSuccessAt);
    if (Number.isFinite(success) && success) return success;
    const latency = (Number(left.latencyMs) || Number.MAX_SAFE_INTEGER) - (Number(right.latencyMs) || Number.MAX_SAFE_INTEGER);
    if (latency) return latency;
    const configured = orderIndex(left) - orderIndex(right);
    if (configured) return configured;
    return left.candidateId.localeCompare(right.candidateId);
  };
}

export function selectModelCandidate({
  role,
  candidates = [],
  config = defaultRoutingConfig(),
  executionIdentities = [],
  usedCandidateIds = [],
  now = new Date(),
} = {}) {
  if (!RELAY_ROLES.includes(role)) throw new Error(`未知接力角色：${role}`);
  const checkedConfig = validateConfig(config);
  const checkedNow = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(checkedNow.getTime())) throw new Error('now 必须是有效时间');
  const used = new Set(Array.isArray(usedCandidateIds) ? usedCandidateIds : []);
  const executions = Array.isArray(executionIdentities) ? executionIdentities : [];
  const excluded = [];
  const eligible = [];
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const reason = exclusionFor(candidate, {
      role,
      config: checkedConfig,
      executionIdentities: executions,
      usedCandidateIds: used,
      now: checkedNow,
    });
    if (reason) {
      excluded.push({ candidateId: candidate?.candidateId || null, reason });
      continue;
    }
    eligible.push(candidate);
  }
  eligible.sort(compareCandidates(role, checkedConfig));
  const selected = eligible[0] || null;
  const independence = role === 'verify' && selected
    ? verifierIndependent(selected, executions, checkedConfig)
    : null;
  return {
    candidate: selected,
    eligibleCount: eligible.length,
    excluded,
    independenceBasis: independence?.basis || null,
    reason: selected
      ? `selected ${selected.candidateId}: ${selected.funding}`
      : excluded.length ? `no eligible candidate: ${excluded.map(item => item.reason).join('; ')}` : 'no candidates supplied',
  };
}

export function relayDecision(error, { role, relays = [], maxHopsPerRole = 1 } = {}) {
  const classified = error && typeof error === 'object' && typeof error.category === 'string'
    ? { category: error.category, retryable: error.retryable === true }
    : classifyFailure(error);
  const safeMax = Math.min(1, Number.isInteger(maxHopsPerRole) && maxHopsPerRole >= 0 ? maxHopsPerRole : 1);
  const count = (Array.isArray(relays) ? relays : []).filter(item => !role || item?.role === role).length;
  if (classified.category !== 'balance') {
    return { relay: false, category: classified.category, reason: `failure category ${classified.category} is not balance` };
  }
  if (count >= safeMax) {
    return { relay: false, category: 'balance', reason: `role ${role || 'unknown'} relay limit reached` };
  }
  return { relay: true, category: 'balance', reason: 'balance exhaustion allows one host-controlled relay' };
}
