import crypto from 'node:crypto';
import { ADAPTERS, localAdapterHealth } from './adapters/registry.mjs';
import { defaultRoutingConfig, loadRoutingConfig } from './model-routing.mjs';

const GATEWAY_TIMEOUT_MS = 5000;
const KNOWN_FUNDING = new Set(['credits', 'subscription', 'free', 'cash_balance', 'metered', 'unknown']);
const LOCAL_ADAPTERS = new Set(['claude', 'codex', 'qoder', 'dsh']);

function cleanText(value, maxLength = 200) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > maxLength || /[\r\n\0]/.test(text)) return null;
  return text;
}

function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.replace(/,/g, '').trim();
  const match = text.match(/[-+]?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function parsedAmount(value, explicitUnit = null) {
  let number;
  let unit = cleanText(explicitUnit, 32);
  if (typeof value === 'number') {
    number = Number.isFinite(value) ? value : null;
  } else if (typeof value === 'string') {
    const text = value.trim();
    number = finite(text);
    if (/[¥￥]/.test(text) || /\b(?:CNY|RMB)\b/i.test(text)) unit = 'CNY';
    else if (/\$/.test(text) || /\bUSD\b/i.test(text)) unit = 'USD';
    else if (/€/.test(text) || /\bEUR\b/i.test(text)) unit = 'EUR';
    else if (/£/.test(text) || /\bGBP\b/i.test(text)) unit = 'GBP';
    else if (/\bcredits?\b|积分/i.test(text)) unit = 'credits';
  } else {
    number = null;
  }
  if (!Number.isFinite(number) || number < 0) return { number: null, unit: unit || null };
  return { number, unit: unit || null };
}

function normalizedUnit(value) {
  const unit = cleanText(value, 32);
  if (!unit) return null;
  const lower = unit.toLowerCase();
  if (lower.includes('credit') || unit.includes('积分')) return 'credits';
  if (['¥', '￥', 'rmb', 'cny', '人民币', '元'].includes(lower)) return 'CNY';
  if (['$', 'usd', 'dollar', 'dollars'].includes(lower)) return 'USD';
  if (['€', 'eur', 'euro', 'euros'].includes(lower)) return 'EUR';
  if (['£', 'gbp', 'pound', 'pounds'].includes(lower)) return 'GBP';
  if (lower.includes('token')) return 'tokens';
  if (lower.includes('request')) return 'requests';
  if (lower.includes('percent') || unit === '%') return 'percent';
  return unit;
}

function normalizedProvider(entry) {
  const provider = cleanText(entry?.provider ?? entry?.providerId ?? entry?.owned_by ?? entry?.ownedBy);
  return provider || 'unknown';
}

function rawAccount(entry) {
  return cleanText(entry?.accountId ?? entry?.account_id ?? entry?.account ?? entry?.user, 512);
}

function hashIdentity(provider, account) {
  const normalizedProviderId = provider.normalize('NFKC').trim().toLowerCase();
  const normalizedAccount = account.normalize('NFKC').trim().toLowerCase();
  return crypto.createHash('sha256').update(`${normalizedProviderId}\0${normalizedAccount}`).digest('hex');
}

function bool(value) {
  return value === true || value === 'true' || value === 1;
}

function normalizeWindow(window) {
  if (!window || typeof window !== 'object' || Array.isArray(window)) return null;
  const amount = parsedAmount(window.remaining ?? window.available ?? window.value, window.unit);
  const used = finite(window.used ?? window.consumed);
  const total = finite(window.total ?? window.limit);
  const usedPercent = finite(window.usedPercent ?? window.used_percent ?? window.percentUsed);
  const estimate = bool(window.estimated ?? window.isEstimated) || /\(est\.?\)|estimated|estimated/i.test(String(window.name || ''));
  const informational = bool(window.informational ?? window.isInformational);
  const blocking = window.blocking === false ? false : true;
  return {
    name: cleanText(window.name, 120),
    unit: amount.unit || normalizedUnit(window.unit),
    remaining: amount.number,
    used: Number.isFinite(used) && used >= 0 ? used : null,
    total: Number.isFinite(total) && total >= 0 ? total : null,
    usedPercent: Number.isFinite(usedPercent) && usedPercent >= 0 ? usedPercent : null,
    runsOutAt: timestamp(window.runsOutAt ?? window.expiresAt ?? window.resetAt ?? window.resetsAt),
    blocking,
    informational,
    estimated: estimate,
  };
}

function fundingFor(kind, windows, balanceUnit) {
  const lower = String(kind || '').trim().toLowerCase();
  if (windows.some(window => window.unit === 'credits')) return 'credits';
  if (lower === 'credits' || lower === 'credit') return 'credits';
  if (lower === 'free') return 'free';
  if (['metered', 'api', 'cash', 'payg', 'pay_as_you_go'].includes(lower)) return 'metered';
  if (['balance', 'cash_balance', 'wallet'].includes(lower) || balanceUnit) return 'cash_balance';
  if (['subscription', 'plan', 'seat'].includes(lower)) return 'subscription';
  return 'unknown';
}

function primaryWindow(windows) {
  const totalCredits = windows.find(window => /^total\s+credits?$/i.test(window.name || ''));
  if (totalCredits) return totalCredits;
  const credits = windows.filter(window => window.unit === 'credits');
  if (credits.length) return credits.find(window => Number.isFinite(window.remaining)) || credits[0];
  return windows.find(window => Number.isFinite(window.remaining)) || windows[0] || null;
}

function windowExhausted(window) {
  if (!window || typeof window !== 'object') return false;
  if (window.remaining != null && Number.isFinite(window.remaining) && window.remaining <= 0) return true;
  if (window.usedPercent != null && Number.isFinite(window.usedPercent) && window.usedPercent >= 100) return true;
  if (window.used != null && window.total != null
    && Number.isFinite(window.used) && Number.isFinite(window.total) && window.used >= window.total) return true;
  return window.remaining == null && window.total != null
    && Number.isFinite(window.total) && window.total <= 0;
}

function windowAvailable(window) {
  if (!window || typeof window !== 'object') return false;
  if (windowExhausted(window)) return false;
  if (window.remaining != null && Number.isFinite(window.remaining)) return window.remaining > 0;
  if (window.usedPercent != null && Number.isFinite(window.usedPercent)) return window.usedPercent < 100;
  if (window.used != null && window.total != null
    && Number.isFinite(window.used) && Number.isFinite(window.total)) return window.used < window.total;
  return false;
}

function earliestTimestamp(values) {
  const times = values
    .filter(Boolean)
    .map(value => ({ value, time: Date.parse(value) }))
    .filter(item => Number.isFinite(item.time))
    .sort((left, right) => left.time - right.time);
  return times[0]?.value || null;
}

export function normalizeQuotaProvider(entry = {}) {
  const providerId = normalizedProvider(entry);
  const account = rawAccount(entry);
  const accountId = account ? hashIdentity(providerId, account) : null;
  const rawWindows = Array.isArray(entry.windows) ? entry.windows : [];
  const windows = rawWindows.map(normalizeWindow).filter(Boolean);
  const balance = parsedAmount(entry.balance ?? entry.cashBalance ?? entry.cash_balance, entry.currency);
  const funding = fundingFor(entry.kind ?? entry.source ?? entry.type, windows, balance.unit);
  const primary = primaryWindow(windows);
  const hardWindows = windows.filter(window => window.blocking && !window.informational && !window.estimated);
  const exhausted = hardWindows.some(windowExhausted);
  const statusText = String(entry.status ?? entry.health ?? '').toLowerCase();
  let health = 'unknown';
  if (/cooldown|cooling/.test(statusText) || timestamp(entry.cooldownUntil)) health = 'cooldown';
  else if (/auth|unauthori[sz]ed|forbidden/.test(statusText)) health = 'auth_failed';
  else if (/offline|unavailable|disabled/.test(statusText) || entry.available === false) health = 'offline';
  else if (exhausted || /exhausted|depleted|empty/.test(statusText)) health = 'exhausted';
  else if (funding === 'credits') {
    if (primary && windowAvailable(primary)) health = 'ready';
    else if (primary && windowExhausted(primary)) health = 'exhausted';
  } else if (Number.isFinite(balance.number)) health = balance.number > 0 ? 'ready' : 'exhausted';
  else if (primary && windowAvailable(primary)) health = 'ready';
  else if (primary && windowExhausted(primary)) health = 'exhausted';
  else if (funding === 'free') health = 'ready';

  const creditsWindow = funding === 'credits' ? primary : null;
  const remaining = creditsWindow
    ? creditsWindow.remaining
    : Number.isFinite(balance.number) ? balance.number : primary?.remaining ?? null;
  const unit = creditsWindow
    ? creditsWindow.unit || 'credits'
    : balance.unit || primary?.unit || null;

  return {
    providerId,
    accountId,
    identityVerified: Boolean(account),
    funding: KNOWN_FUNDING.has(funding) ? funding : 'unknown',
    remaining,
    unit,
    usedPercent: primary?.usedPercent ?? finite(entry.usedPercent ?? entry.used_percent),
    runsOutAt: earliestTimestamp(windows.map(window => window.runsOutAt)),
    cooldownUntil: timestamp(entry.cooldownUntil ?? entry.cooldown_until),
    health,
    windows,
  };
}

function candidateIdFor(...parts) {
  return crypto.createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24);
}

function gatewayEndpoint(base, path) {
  const root = String(base || 'http://127.0.0.1:3425').replace(/\/+$/, '');
  return root.endsWith('/v1') ? `${root}${path}` : `${root}/v1${path}`;
}

async function readGatewayList(fetchImpl, url, apiKey) {
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, status: response.status, data: [], reason: `HTTP ${response.status}` };
    const body = await response.json();
    if (!body || typeof body !== 'object' || !Array.isArray(body.data)) {
      return { ok: false, status: response.status, data: [], reason: '响应缺少 data 数组' };
    }
    return { ok: true, status: response.status, data: body.data, reason: null };
  } catch (error) {
    return {
      ok: false,
      status: null,
      data: [],
      reason: error?.name === 'TimeoutError' ? '请求超时' : '网络错误或响应格式无效',
    };
  }
}

function mapGatewayModels(models, quotas, warnings) {
  const candidates = [];
  const normalizedQuotas = quotas.map(entry => normalizeQuotaProvider(entry));
  for (const model of models) {
    if (!model || typeof model !== 'object' || Array.isArray(model)) {
      warnings.push('Magpie 模型条目格式无效，已忽略');
      continue;
    }
    const modelId = cleanText(model.id, 256);
    if (!modelId || !modelId.startsWith('auto/')) continue;
    const providerId = cleanText(model.owned_by ?? model.ownedBy);
    const capable = model.tool_call === true && model.structured_output === true;
    if (!providerId) {
      warnings.push(`自动模型 ${modelId} 缺少 Provider，额度状态未知`);
      candidates.push({
        candidateId: `magpie:${candidateIdFor(modelId, 'unknown', '')}`,
        adapterId: 'magpie',
        providerId: 'unknown',
        accountId: null,
        modelId,
        health: 'unknown',
        funding: 'unknown',
        remaining: null,
        unit: null,
        roleCapabilities: capable ? ['main', 'reflect'] : [],
        identityVerified: false,
        contextLength: Number.isFinite(model.context_length) ? model.context_length : null,
      });
      continue;
    }
    const matching = normalizedQuotas.filter(quota => quota.providerId.toLowerCase() === providerId.toLowerCase());
    if (!matching.length) {
      warnings.push(`自动模型 ${modelId} 没有匹配的额度记录`);
      candidates.push({
        candidateId: `magpie:${candidateIdFor(modelId, providerId, '')}`,
        adapterId: 'magpie',
        providerId,
        accountId: null,
        modelId,
        health: 'unknown',
        funding: 'unknown',
        remaining: null,
        unit: null,
        roleCapabilities: capable ? ['main', 'reflect'] : [],
        identityVerified: false,
        contextLength: Number.isFinite(model.context_length) ? model.context_length : null,
      });
      continue;
    }
    for (const quota of matching) {
      candidates.push({
        candidateId: `magpie:${candidateIdFor(modelId, providerId, quota.accountId || '')}`,
        adapterId: 'magpie',
        providerId,
        accountId: quota.accountId,
        modelId,
        health: quota.health,
        funding: quota.funding,
        remaining: quota.remaining,
        unit: quota.unit,
        usedPercent: quota.usedPercent,
        runsOutAt: quota.runsOutAt,
        cooldownUntil: quota.cooldownUntil,
        windows: quota.windows,
        roleCapabilities: capable ? ['main', 'reflect'] : [],
        identityVerified: quota.identityVerified,
        contextLength: Number.isFinite(model.context_length) ? model.context_length : null,
      });
    }
  }
  return candidates;
}

function fundingFromAdapter(quota) {
  if (quota === 'subscription') return 'subscription';
  if (quota === 'credits') return 'credits';
  if (quota === 'api') return 'metered';
  if (quota === 'free') return 'free';
  return 'unknown';
}

export function adapterRoleCandidates(config = defaultRoutingConfig()) {
  const checked = config && typeof config === 'object' ? config : defaultRoutingConfig();
  void checked;
  return ADAPTERS
    .filter(adapter => LOCAL_ADAPTERS.has(adapter.id))
    .map(adapter => {
      const health = localAdapterHealth(adapter);
      return {
        candidateId: `adapter:${adapter.id}`,
        adapterId: adapter.id,
        providerId: adapter.id,
        accountId: null,
        modelId: null,
        health: health.installation.ok ? 'ready' : 'offline',
        funding: fundingFromAdapter(adapter.quota),
        remaining: null,
        unit: null,
        roleCapabilities: [...(adapter.roleCapabilities || [])],
        identityVerified: false,
      };
    });
}

export async function collectModelInventory({
  cwd = process.cwd(),
  config,
  fetchImpl = fetch,
  now = new Date(),
  env = process.env,
} = {}) {
  const routingConfig = config || loadRoutingConfig(cwd);
  const checkedNow = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(checkedNow.getTime())) throw new Error('now 必须是有效时间');
  const baseUrl = cleanText(env.MAGPIE_URL, 2048) || 'http://127.0.0.1:3425';
  const apiKey = cleanText(env.MAGPIE_KEY, 2048) || 'magpie';
  const warnings = [];
  const [modelsResult, quotasResult] = await Promise.all([
    readGatewayList(fetchImpl, gatewayEndpoint(baseUrl, '/models'), apiKey),
    readGatewayList(fetchImpl, gatewayEndpoint(baseUrl, '/magpie/quotas'), apiKey),
  ]);
  if (!modelsResult.ok) warnings.push(`Magpie /v1/models：${modelsResult.reason}`);
  if (!quotasResult.ok) warnings.push(`Magpie /v1/magpie/quotas：${quotasResult.reason}`);
  const gatewayCandidates = mapGatewayModels(modelsResult.data, quotasResult.data, warnings);
  return {
    source: 'magpie_read_only+local_adapters',
    gatewayReachable: modelsResult.ok || quotasResult.ok,
    candidates: [...gatewayCandidates, ...adapterRoleCandidates(routingConfig)],
    warnings,
    collectedAt: checkedNow.toISOString(),
  };
}
