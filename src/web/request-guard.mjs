const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const JSON_TYPES = new Set(['application/json', 'application/merge-patch+json']);

function reject(reasonCode, message) {
  return Object.assign(new Error(message), {
    statusCode: reasonCode === 'invalid_request_url' ? 400 : 403,
    reasonCode,
    headers: {'Cache-Control': 'no-store'},
  });
}

function normalizedHost(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(`http://${value}`);
    if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
    return url.host;
  } catch {
    return null;
  }
}

function originMatches(value, expectedHost) {
  if (typeof value !== 'string' || !value.trim()) return true;
  try {
    const origin = new URL(value);
    return origin.protocol === 'http:' && normalizedHost(origin.host) === expectedHost;
  } catch {
    return false;
  }
}

/**
 * Guard all host-mutating HTTP entries before their route code can read
 * credentials, touch persistent state or spawn a probe process.
 */
export function guardRequest(req, {write = false, jsonContentType = false} = {}) {
  const expectedHost = normalizedHost(req.headers.host);
  if (!expectedHost) throw reject('untrusted_host', '仅允许本机回环地址访问 AGIS');
  if (!originMatches(req.headers.origin, expectedHost))
    throw reject('untrusted_origin', '请求来源不是 AGIS 本机会话');
  const fetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite))
    throw reject('untrusted_request', '拒绝跨站请求');
  let target;
  try {target = new URL(req.url, 'http://127.0.0.1');}
  catch {throw reject('invalid_request_url', '请求地址无效');}
  for (const key of target.searchParams.keys())
    if (/^(?:api[-_]?key|access[-_]?token|token|password|secret|authorization|credential)$/i.test(key))
      throw reject('invalid_request_url', '凭证不能放入 URL');
  if (write) {
    if (req.headers['content-length'] !== undefined) {
      const size = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(size) || size < 0 || size > 1_000_000)
        throw reject('request_too_large', '请求内容过长');
    }
  }
  if (write && jsonContentType) {
    const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
    if (!JSON_TYPES.has(contentType))
      throw reject('untrusted_request', '写请求必须使用 application/json');
  }
  return Object.freeze({kind: 'loopback_same_origin', host: expectedHost});
}

export function guardErrorPayload(error) {
  return {
    error: error?.message || '请求被拒绝',
    reason: error?.reasonCode || 'untrusted_request',
  };
}
