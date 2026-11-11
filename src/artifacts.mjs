/**
 * Read-only artifact previews. Scope: this module and tests/artifacts.test.mjs.
 * No execution, historical snapshot recovery, binary downloads or model calls.
 * All APIs are synchronous; callers may also await them.
 * describeArtifactAvailability(cwd, runId) -> {status,reason,claimedCount,observedCount,availableCount}
 *   Counts deduplicate nonempty persisted path strings across valid tasks (slash
 *   normalized); they describe records only and never authorize file access.
 *
 * listArtifacts(cwd, runId) -> [{path,kind,size,verification,taskId,available,reason}]
 *   Missing/unsafe run: []; malformed task/result: ignored. Only persisted host
 *   observedChanges intersected with THAT task's allowedPaths can grant access.
 *   verification='host-observed-current' verifies change provenance only, NOT
 *   acceptance or the current bytes. Host records contain no historical hashes.
 * readArtifact(cwd, runId, relativePath) -> {kind,mime,content}
 *   Always CURRENT bytes, not a historical snapshot (also stated in list.reason).
 *   Text is a string with text/plain MIME, raster content is a Buffer.
 *   Failure throws Error with stable .code and a user-readable .message.
 *   Revalidates evidence, scope, filesystem and limits on EVERY call.
 *
 * This is an application-level boundary, not OS isolation against concurrent
 * hostile filesystem mutations. Reject symlinks/junctions, including evidence.
 */
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';

const TEXT_LIMIT = 256 * 1024;
const IMAGE_LIMIT = 5 * 1024 * 1024;
const RECORD_LIMIT = 2 * 1024 * 1024;
const CURRENT = '主机观察到该路径变更；预览为当前内容，非历史快照；无历史哈希可供核对。';
const BLOCKED = new Set([
  '.git', '.agis', 'runs', 'node_modules', '.svn', '.hg', '.ssh', '.aws',
  '.azure', '.gnupg', '.codex', '.agents', '.venv', 'venv', '__pycache__',
]);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

// Normalize separators only. Never repair dot segments, URL encodings, absolute
// paths, ADS, device names or ambiguous Windows trailing dots/spaces.
function relative(raw, { glob = false } = {}) {
  if (typeof raw !== 'string' || !raw || /[\x00-\x1f\x7f:%<>"|?]/.test(raw)) return null;
  const p = raw.replace(/\\/g, '/');
  const segments = p.split('/');
  if (segments.some(s => !s || s === '.' || s === '..' || /[. ]$/.test(s)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)
    || (!glob && s.includes('*')) || (glob && s.includes('**')))) return null;
  return p;
}

function forbidden(p) {
  return p.split('/').some(s => BLOCKED.has(s.toLowerCase()) || /^\.env(?:\.|$)/i.test(s) || /^\.dsh/i.test(s));
}

function allowed(p, scopes) {
  if (!Array.isArray(scopes)) return false;
  return scopes.some(raw => {
    if (raw === '.' || raw === '*') return true;
    if (typeof raw !== 'string') return false;
    const scope = relative(raw.replace(/[/\\]$/, ''), { glob: true });
    if (!scope) return false;
    if (!scope.includes('*')) return p === scope || p.startsWith(scope + '/');
    const escaped = scope.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
    return new RegExp('^' + escaped + '$').test(p);
  });
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

// `rel` has already passed the strict relative path validator, or is generated
// from validated IDs by this module. Root itself is the caller's trusted cwd.
function safeStat(root, rel) {
  let file = root;
  for (const segment of rel.split('/')) {
    file = path.join(file, segment);
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) throw fail('FORBIDDEN_PATH', '不允许预览符号链接或目录联接。');
  }
  if (!inside(root, fs.realpathSync(file))) throw fail('FORBIDDEN_PATH', '文件真实路径超出工作区。');
  return { file, stat: fs.lstatSync(file) };
}

// Bounded reads also handle files growing between stat and read. Recheck the
// path and opened inode so common replacement races fail closed.
function bytes(root, rel, limit) {
  const before = safeStat(root, rel);
  if (!before.stat.isFile()) throw fail('NOT_A_FILE', '该路径不是普通文件。');
  if (before.stat.size > limit) throw fail('TOO_LARGE', '文件超过预览大小限制。');
  const fd = fs.openSync(before.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.stat.dev || opened.ino !== before.stat.ino) throw fail('FORBIDDEN_PATH', '读取期间文件路径发生变化。');
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length > limit) throw fail('TOO_LARGE', '文件超过预览大小限制。');
    const after = safeStat(root, rel).stat;
    const finished = fs.fstatSync(fd);
    if (after.dev !== opened.dev || after.ino !== opened.ino
      || finished.size !== opened.size || finished.mtimeMs !== opened.mtimeMs) {
      throw fail('FILE_CHANGED', '读取期间文件发生变化，请重新预览。');
    }
    return buffer.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function record(root, rel) {
  try { return JSON.parse(bytes(root, rel, RECORD_LIMIT).toString('utf8')); }
  catch { return null; }
}

function runContext(cwd, runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId) || !relative(runId)) {
    throw fail('INVALID_RUN_ID', '运行版本标识无效。');
  }
  let root;
  try { root = fs.realpathSync(path.resolve(cwd)); } catch { return null; }
  const base = `runs/${runId}`;
  const meta = record(root, `${base}/meta.json`);
  if (!meta || meta.runId !== runId || typeof meta.cwd !== 'string' || path.resolve(meta.cwd) !== path.resolve(cwd)) return null;
  return { root, base, cwd: path.resolve(cwd) };
}

function taskRecords(ctx) {
  let names;
  try { names = fs.readdirSync(safeStat(ctx.root, `${ctx.base}/tasks`).file).sort(); }
  catch { return { records: [], unavailable: true }; }
  const records = [];
  let unavailable = false;
  for (const name of names) {
    if (!name.endsWith('.task.json')) continue;
    const id = name.slice(0, -'.task.json'.length);
    if (!relative(id) || id.includes('/')) continue;
    const task = record(ctx.root, `${ctx.base}/tasks/${name}`);
    const result = record(ctx.root, `${ctx.base}/tasks/${id}.result.json`);
    if (!task || task.id !== id || typeof task.cwd !== 'string' || path.resolve(task.cwd) !== ctx.cwd || !result) {
      unavailable = true;
      continue;
    }
    records.push({ id, task, result });
  }
  return { records, unavailable };
}

function candidates(ctx) {
  const out = new Map();
  for (const { id, task, result } of taskRecords(ctx).records) {
    const observed = result?.evidence?.observedChanges;
    if (!Array.isArray(observed)) continue;
    for (const raw of observed) {
      const p = relative(raw);
      if (!p || forbidden(p) || !allowed(p, task.allowedPaths)) continue;
      // A claimed path is never added here. No cross-task union of permissions.
      if (!out.has(p)) out.set(p, id);
    }
  }
  return [...out].sort(([a], [b]) => a.localeCompare(b));
}

function rasterMime(p, b) {
  const ext = path.posix.extname(p).toLowerCase();
  if (ext === '.png' && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (['.jpg', '.jpeg'].includes(ext) && b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg';
  if (ext === '.gif' && ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (ext === '.webp' && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

function preview(root, p) {
  const imageExtension = /\.(png|jpe?g|webp|gif)$/i.test(p);
  const data = bytes(root, p, imageExtension ? IMAGE_LIMIT : TEXT_LIMIT);
  const mime = rasterMime(p, data);
  if (mime) return { kind: 'image', mime, content: data };
  if (data.length > TEXT_LIMIT) throw fail('TOO_LARGE', '文本超过 256 KiB 预览限制。');
  try {
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) throw new Error('binary');
    return { kind: 'text', mime: 'text/plain; charset=utf-8', content };
  } catch { throw fail('UNSUPPORTED_BINARY', '不支持该二进制或非 UTF-8 文件的预览及下载。'); }
}

function userError(error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return fail('FILE_NOT_FOUND', '文件已删除或不存在；无法恢复该版本的历史内容。');
  if (error.code === 'EACCES' || error.code === 'EPERM') return fail('FILE_UNREADABLE', '当前文件无法读取。');
  return error;
}

/** See the API contract at the top of this module. */
export function listArtifacts(cwd, runId) {
  const ctx = runContext(cwd, runId);
  if (!ctx) return [];
  const out = [];
  for (const [p, taskId] of candidates(ctx)) {
    let size = null;
    try {
      size = safeStat(ctx.root, p).stat.size;
      const result = preview(ctx.root, p);
      out.push({ path: p, kind: result.kind, size, verification: 'host-observed-current', taskId, available: true, reason: CURRENT });
    } catch (error) {
      error = userError(error);
      if (error.code === 'FORBIDDEN_PATH') continue;
      out.push({ path: p, kind: 'unsupported', size, verification: 'host-observed-current', taskId, available: false, reason: `${error.message} ${CURRENT}` });
    }
  }
  return out;
}

/** Descriptive only: historical claims cannot create preview permissions. */
export function describeArtifactAvailability(cwd, runId) {
  const counts = { claimedCount: 0, observedCount: 0, availableCount: 0 };
  let ctx;
  try { ctx = runContext(cwd, runId); } catch { /* Report invalid versions structurally. */ }
  if (!ctx) return { status: 'unavailable', reason: '运行版本不存在或证据不可用。', ...counts };
  const { records, unavailable } = taskRecords(ctx);
  const claimed = new Set(), observed = new Set();
  const count = (values, target) => {
    if (Array.isArray(values)) for (const value of values) {
      if (typeof value === 'string' && value.trim()) target.add(value.replace(/\\/g, '/'));
    }
  };
  for (const { result } of records) {
    count(result?.evidence?.changedFiles, claimed);
    count(result?.evidence?.observedChanges, observed);
  }
  counts.claimedCount = claimed.size;
  counts.observedCount = observed.size;
  counts.availableCount = listArtifacts(cwd, runId).filter(item => item.available).length;
  if (counts.availableCount) return { status: 'available', reason: CURRENT, ...counts };
  if (counts.observedCount) return { status: 'unavailable', reason: '已有主机变更记录，但文件不存在、超出可预览范围或不支持预览。', ...counts };
  if (counts.claimedCount) return { status: 'unobserved', reason: '执行器声明了产物，但缺少主机变更证据；无法预览或补认历史文件。', ...counts };
  if (unavailable) return { status: 'unavailable', reason: '任务或结果证据缺失、损坏或不可读取。', ...counts };
  return { status: 'no_artifacts', reason: '该运行没有记录产物声明或主机变更。', ...counts };
}

/** Current bytes only; throws a coded Error for unavailable/unknown versions. */
export function readArtifact(cwd, runId, relativePath) {
  const p = relative(relativePath);
  if (!p) throw fail('INVALID_PATH', '交付物路径无效；请使用规范的工作区相对路径。');
  if (forbidden(p)) throw fail('FORBIDDEN_PATH', '不允许预览敏感文件或内部目录。');
  const ctx = runContext(cwd, runId);
  if (!ctx) throw fail('RUN_NOT_FOUND', '运行版本不存在或证据不可用。');
  const observed = candidates(ctx).some(([file]) => file === p);
  if (!observed) throw fail('ARTIFACT_NOT_FOUND', '该路径没有当前运行范围内的主机变更证据。');
  // Match list exclusion for unsafe paths without disclosing linked content.
  try {
    return preview(ctx.root, p);
  } catch (error) {
    if (error.code === 'FORBIDDEN_PATH') throw fail('ARTIFACT_NOT_FOUND', '该交付物不在可预览范围内。');
    throw userError(error);
  }
}
