import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const fields = ['baseUrl', 'model', 'apiKey'];
const location = (cwd, name) => path.join(path.resolve(cwd), '.agis', name);

function read(cwd, name) {
  try { return JSON.parse(fs.readFileSync(location(cwd, name), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    // JSON parser errors can contain the offending source, including credentials.
    throw new Error(`无法读取 .agis/${name}（${error.code || 'invalid JSON'}）`);
  }
}

function atomicWrite(cwd, name, value) {
  const file = location(cwd, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function configuration(cwd, env = process.env) {
  const stored = read(cwd, 'settings.json');
  return {
    baseUrl: stored.baseUrl ?? env.AGIS_HERMES_BASE_URL ?? `${(env.MAGPIE_URL || 'http://127.0.0.1:3425').replace(/\/+$/, '')}/v1`,
    model: stored.model ?? env.AGIS_HERMES_MODEL ?? 'deepseek/deepseek-flash',
    apiKey: stored.apiKey ?? env.AGIS_HERMES_API_KEY ?? env.MAGPIE_KEY ?? 'magpie',
  };
}

function validate(value) {
  let url;
  try { url = new URL(value.baseUrl); } catch { throw new Error('baseUrl 必须是 HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('baseUrl 必须是无凭证、无查询参数的 HTTP(S) URL');
  }
  if (typeof value.model !== 'string' || !value.model.trim() || value.model.length > 256 || /[\r\n\0]/.test(value.model)) throw new Error('model 不能为空或包含控制字符');
  if (typeof value.apiKey !== 'string' || /[\r\n\0]/.test(value.apiKey)) throw new Error('apiKey 必须是无控制字符的字符串');
  return { ...value, baseUrl: url.href.replace(/\/+$/, ''), model: value.model.trim() };
}

function redact(text, key) {
  let safe = String(text || '');
  if (key) safe = safe.split(key).join('[已隐藏]');
  return safe.replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]').replace(/sk-[\w-]+/g, '[已隐藏]').slice(0, 500);
}

export function getSettings(cwd = process.cwd()) {
  const config = configuration(cwd);
  const profiles = read(cwd, 'settings.json').profiles || [];
  return {
    baseUrl: config.baseUrl, model: config.model, hasApiKey: Boolean(config.apiKey),
    profiles: profiles.map(({ id, baseUrl, model, apiKey }) => ({ id, baseUrl, model, hasApiKey: Boolean(apiKey) })),
  };
}

// Keep credentials on the server. Address + model identifies a shortcut;
// saving the same pair updates its key rather than creating duplicates.
function rememberProfiles(profiles, ...configs) {
  let result = [...profiles];
  for (const config of configs) {
    // An invalid previous environment must not prevent saving a valid repair.
    // The new/selected configuration is validated strictly by its caller.
    let checked;try { checked = validate(config); } catch { continue; }
    const existing = result.find(p => p.baseUrl === checked.baseUrl && p.model === checked.model);
    result = [{ id: existing?.id || crypto.randomUUID(), ...checked }, ...result.filter(p => p.id !== existing?.id)];
  }
  return result.slice(0, 12);
}

export function saveSettings(cwd, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设置补丁必须是对象');
  if (Object.keys(patch).some(key => !fields.includes(key))) throw new Error('存在不支持的设置字段');
  const current = read(cwd, 'settings.json');
  const next = Object.fromEntries(fields.filter(key => Object.hasOwn(current, key)).map(key => [key, current[key]]));
  for (const key of fields) if (Object.hasOwn(patch, key)) next[key] = patch[key];
  const checked = validate({ ...configuration(cwd), ...next });
  // Preserve environment fallbacks for fields the user has not explicitly saved.
  for (const key of Object.keys(next)) next[key] = checked[key];
  next.profiles = rememberProfiles(current.profiles || [], configuration(cwd), checked);
  atomicWrite(cwd, 'settings.json', next);
  return getSettings(cwd);
}

export function selectModelProfile(cwd, id) {
  const current = read(cwd, 'settings.json');
  const selected = typeof id === 'string' && (current.profiles || []).find(profile => profile.id === id);
  if (!selected) throw new Error('模型配置不存在，请重新打开模型菜单');
  const checked = validate(Object.fromEntries(fields.map(key => [key, selected[key]])));
  atomicWrite(cwd, 'settings.json', {
    ...checked, profiles: rememberProfiles(current.profiles || [], configuration(cwd), checked),
  });
  return getSettings(cwd);
}

export function settingsEnv(cwd = process.cwd(), env = process.env) {
  const config = configuration(cwd, env);
  return { AGIS_HERMES_BASE_URL: config.baseUrl, AGIS_HERMES_MODEL: config.model, AGIS_HERMES_API_KEY: config.apiKey };
}

function fingerprint(config) {
  // The HTTP test normalizes URLs; equivalent environment URLs must share evidence.
  return crypto.createHash('sha256').update(JSON.stringify(validate(config))).digest('hex');
}

function evidence(cwd, kind, result, config = configuration(cwd)) {
  const health = read(cwd, 'model-health.json');
  const entry = {
    ok: result.ok === true,
    status: result.ok === true ? 'ok' : 'error',
    checkedAt: new Date().toISOString(),
    durationMs: Number.isFinite(result.durationMs) ? Math.max(0, result.durationMs) : 0,
    error: result.ok === true ? null : redact(result.error || '模型调用失败', config.apiKey),
  };
  if (Number.isInteger(result.statusCode)) entry.statusCode = result.statusCode;
  if (result.category) entry.category = result.category;
  atomicWrite(cwd, 'model-health.json', { ...health, [kind]: { ...entry, fingerprint: fingerprint(config) } });
  return entry;
}

// Internal optional configuration snapshot associates a result with its invocation,
// even if settings are changed while that invocation is running.
export function recordModelResult(cwd, result, config) {
  return evidence(cwd, 'actualCall', result, config);
}

export async function testConnection(cwd = process.cwd()) {
  const config = validate(configuration(cwd));
  const started = Date.now();
  let result;
  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
      body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content: 'Reply OK.' }], max_tokens: 8, stream: false }),
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      const category = response.status === 402 ? 'balance' : [401, 403].includes(response.status) ? 'authentication' : response.status === 429 ? 'rate_limit' : 'http';
      const reason = { balance: '模型账户余额不足', authentication: '模型凭证无效或没有访问权限', rate_limit: '模型请求受到限流', http: '模型连接测试失败' }[category];
      result = { ok: false, statusCode: response.status, category, error: `${reason}（HTTP ${response.status}）` };
    } else {
      const body = await response.json();
      const content = body?.choices?.[0]?.message?.content;
      const ok = !body.error && typeof content === 'string' && Boolean(content.trim());
      result = { ok, statusCode: response.status, error: ok ? null : '服务未返回有效模型答复' };
    }
  } catch (error) {
    result = { ok: false, error: error.name === 'TimeoutError' ? '模型连接测试超时' : '模型连接失败或响应格式无效' };
  }
  return evidence(cwd, 'connection', { ...result, durationMs: Date.now() - started }, config);
}

/** Resolve files locally; never launch CLIs or make network calls. */
export function localExecutable(command, env = process.env) {
  if (!command) return false;
  const extensions = process.platform === 'win32' ? ['', ...(env.PATHEXT || '.EXE;.CMD;.BAT').split(';')] : [''];
  const directories = path.isAbsolute(command) || /[\\/]/.test(command) ? [''] : (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  return directories.some(dir => extensions.some(ext => {
    try { return fs.statSync(path.resolve(dir, command + ext)).isFile(); } catch { return false; }
  }));
}

export function resolveHermesRuntime(env = process.env) {
  const root = env.AGIS_HERMES_ROOT || (process.platform === 'win32' ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes') : path.join(os.homedir(), '.hermes'));
  const native = path.join(root, 'bin', 'hermes.exe');
  const bin = env.AGIS_HERMES_BIN || (fs.existsSync(native) ? native : 'hermes');
  let python = env.AGIS_HERMES_PYTHON;
  if (!python) {
    try { python = fs.readFileSync(bin).toString('latin1').match(/#!([^\r\n]+?python\.exe)(?: -I)?\r?\n/)?.[1]; } catch { /* non-distlib launchers use the runtime fallback */ }
  }
  return { root, bin, python: python || path.join(root, 'hermes-agent', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python') };
}

export function modelHealth(cwd = process.cwd()) {
  const config = configuration(cwd);
  const health = read(cwd, 'model-health.json');
  const id = fingerprint(config);
  const state = kind => {
    const entry = health[kind];
    if (!entry || entry.fingerprint !== id) return { ok: null, status: 'untested', checkedAt: null };
    const { fingerprint: ignored, ...safe } = entry;
    return { ...safe, error: safe.error ? redact(safe.error, config.apiKey) : null };
  };
  const { root, python } = resolveHermesRuntime();
  const installed = localExecutable(python) && fs.existsSync(path.join(root, 'hermes-agent', 'run_agent.py'));
  return {
    installation: { ok: installed, status: installed ? 'installed' : 'missing', reason: installed ? 'Hermes 运行环境文件存在，未验证模型连接' : '未找到完整 Hermes 本地运行环境' },
    connection: state('connection'),
    actualCall: state('actualCall'),
  };
}
