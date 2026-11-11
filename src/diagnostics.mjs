// 原生 CLI 的 stderr 会进入运行摘要、接力判断和落盘证据。
// 保留错误类别与末尾关键诊断，同时隐藏已知凭证，避免诊断路径扩大泄露面。
const REDACTED = '[已隐藏]';
const CREDENTIAL_ENV_KEY = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;
const CREDENTIAL_ASSIGNMENT = /\b(?:api[_-]?key|access[_-]?token|token|secret|password|authorization|credential|key)\b/i;

export function redactDiagnostics(value, env = process.env) {
  let text = String(value ?? '');
  const secrets = [...new Set(Object.entries(env || {})
    .filter(([key, item]) => CREDENTIAL_ENV_KEY.test(key) && typeof item === 'string' && item.length >= 6)
    .map(([, item]) => item))].sort((a, b) => b.length - a.length);
  for (const secret of secrets) text = text.split(secret).join(REDACTED);
  return text
    .replace(/\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}\b/gi, REDACTED)
    .replace(new RegExp(`(Bearer\\s+)[A-Za-z0-9._~+/-]+`, 'gi'), `$1${REDACTED}`)
    .replace(new RegExp(`(${CREDENTIAL_ASSIGNMENT.source}["']?\\s*[:=]\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')`, 'gi'), `$1"${REDACTED}"`)
    .replace(new RegExp(`(${CREDENTIAL_ASSIGNMENT.source}["']?\\s*[:=]\\s*["']?)([^\\s"',;}]+)`, 'gi'), `$1${REDACTED}`);
}

/** 只清洗执行器错误与 stderr；stdout 中的结构化任务结果按原契约保留。 */
export function sanitizeExecutionResult(result, env = process.env) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const safe = { ...result };
  if (typeof safe.error === 'string') safe.error = redactDiagnostics(safe.error, env);
  if (safe.raw && typeof safe.raw === 'object' && !Array.isArray(safe.raw)) {
    const raw = { ...safe.raw };
    if (typeof raw.stderr === 'string') raw.stderr = redactDiagnostics(raw.stderr, env);
    safe.raw = raw;
  }
  return safe;
}
