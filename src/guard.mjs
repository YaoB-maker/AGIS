// 路径边界守卫：allowedPaths 以前只是提示词里的一句话，worker 想越界就能越界。
// 对 CLI 型 agent 没法事前阻止，只能事后取证——执行前后各拍一次目录快照，
// 比对出到底动了哪些文件，再和允许范围对账。

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv",
  "dist-desktop", ".next", ".cache", ".agis", "runs", "demo-workspace", ".worktrees",
]);

const PRIVATE_PARTS = new Set(['.ssh', '.aws', '.azure', '.gnupg', '.codex', '.agents']);
const privatePart = name => PRIVATE_PARTS.has(name.toLowerCase())
  || /^\.env(?:\.|$)/i.test(name) || /^\.dsh/i.test(name);

// Only literal children of demo-workspace opt into supplemental observation.
// A broad scope must never turn the ignored tree into a recursive scan.
function explicitDemoScope(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f:%<>"|?*]/.test(raw)) return null;
  const p = raw.replace(/\\/g, '/').replace(/\/$/, '');
  const parts = p.split('/');
  if (parts.length < 2 || parts[0].toLowerCase() !== 'demo-workspace') return null;
  if (parts.some((s, i) => !s || s === '.' || s === '..' || /[. ]$/.test(s)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)
    || privatePart(s) || (i > 0 && IGNORE_DIRS.has(s.toLowerCase())))) return null;
  return p;
}

/**
 * 拍一份目录快照。明确的 demo-workspace 子文件/子目录可通过 allowedPaths 补扫。
 * 只记大小是不够的：把 "v1" 改成 "v2" 长度不变，会被漏掉（测试抓到过）。
 * @returns {Map<string, string>} 值是 `size:mtimeNs:smallFileDigest`
 */
export function snapshot(root, { maxFiles = 20000, maxDepth = 16, allowedPaths = [] } = {}) {
  const out = new Map();
  const base = path.resolve(root);
  let incompleteReason = null;
  const incomplete = reason => {
    if (!incompleteReason) incompleteReason = reason;
  };

  // Check every component before following a path, including a linked cwd.
  function safeStat(full) {
    const parsed = path.parse(full);
    let current = parsed.root;
    for (const part of full.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error('链接路径不参与快照');
    }
    return fs.lstatSync(full, { bigint: true });
  }

  function capture(full) {
    if (out.size >= maxFiles) return;
    let fd;
    try {
      const st = safeStat(full);
      if (!st.isFile()) return;
      let digest = '';
      if (st.size <= 262144n) {
        fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || opened.size > 262144n) return;
        // Bounded even if the file grows after stat.
        const data = Buffer.alloc(Number(opened.size) + 1);
        let length = 0;
        while (length < data.length) {
          const n = fs.readSync(fd, data, length, data.length - length, null);
          if (!n) break;
          length += n;
        }
        const after = fs.fstatSync(fd, { bigint: true });
        if (BigInt(length) !== st.size || after.size !== st.size || after.mtimeNs !== st.mtimeNs) return;
        digest = createHash('sha256').update(data.subarray(0, length)).digest('hex');
      }
      const after = safeStat(full);
      if (after.dev !== st.dev || after.ino !== st.ino || after.size !== st.size || after.mtimeNs !== st.mtimeNs) return;
      out.set(path.relative(base, full).replace(/\\/g, '/'), `${st.size}:${st.mtimeNs}:${digest}`);
    } catch {
      incomplete('文件无法读取或读取期间变化');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  function walk(dir, depth) {
    if (out.size >= maxFiles) return incomplete(`达到 maxFiles=${maxFiles}`);
    if (depth > maxDepth) return incomplete(`超过 maxDepth=${maxDepth}`);
    let entries;
    try {
      if (!safeStat(dir).isDirectory()) return;
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return incomplete(`无法读取 ${path.relative(base, dir) || '.'}（${error.code || '读取失败'}）`);
    }
    for (const e of entries) {
      if (out.size >= maxFiles) {
        incomplete(`达到 maxFiles=${maxFiles}`);
        return;
      }
      if (privatePart(e.name) || IGNORE_DIRS.has(e.name.toLowerCase())) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile()) {
        capture(full);
      } else if (e.isSymbolicLink()) { incomplete(`未跟随符号链接 ${path.relative(base, full)}`);
      }
    }
  }

  try {
    if (!safeStat(base).isDirectory()) return out;
    // Prioritize explicit targets within the existing global file/depth limits.
    const scopes = Array.isArray(allowedPaths) ? allowedPaths : [];
    for (const p of new Set(scopes.map(explicitDemoScope).filter(Boolean))) {
      const full = path.join(base, ...p.split('/'));
      const depth = p.split('/').length;
      try {
        const st = safeStat(full);
        if (st.isDirectory()) walk(full, depth);
        else if (depth - 1 <= maxDepth) capture(full);
      } catch { /* 目标可能尚未创建；执行后用同一范围再次取证。 */ }
    }
    walk(base, 0);
  } catch {
    /* 目录不存在 */
  }
  Object.defineProperty(out, "complete", { value: incompleteReason == null, enumerable: true });
  Object.defineProperty(out, "incompleteReason", { value: incompleteReason, enumerable: true });
  return out;
}

/** 比对两份快照，返回变动列表。 */
export function diffSnapshots(before, after) {
  const added = [];
  const modified = [];
  const removed = [];
  for (const [p, size] of after) {
    if (!before.has(p)) added.push(p);
    else if (before.get(p) !== size) modified.push(p);
  }
  for (const p of before.keys()) {
    if (!after.has(p)) removed.push(p);
  }
  return { added, modified, removed };
}

/** Stable digest of the evidence snapshot, independent of directory iteration order. */
export function snapshotHash(value) {
  const files = [...(value instanceof Map ? value.entries() : [])]
    .map(([name, state]) => [String(name), String(state)])
    .sort(([left], [right]) => left.localeCompare(right, 'en'));
  return createHash('sha256').update(JSON.stringify({files})).digest('hex');
}

/** 判断一个相对路径是否落在某个允许前缀内。"." 表示全允许。 */
export function isAllowed(relPath, allowedPaths) {
  const p = relPath.replace(/\\/g, "/");
  for (const raw of allowedPaths || []) {
    const a = String(raw).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
    if (!a || a === "." || a === "*") return true;
    if (p === a || p.startsWith(a + "/")) return true;
    // 允许写 "src/*.mjs" 这种简单通配；* 不跨目录边界
    if (a.includes("*")) {
      const re = new RegExp(
        "^" + a.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$"
      );
      if (re.test(p)) return true;
    }
  }
  return false;
}

/**
 * 检查这次改动有没有越界。
 * @returns {{outside:string[], inside:string[], changed:number}}
 */
export function checkBoundary(before, after, allowedPaths) {
  const d = diffSnapshots(before, after);
  const changedSet = new Set([...d.added, ...d.modified, ...d.removed]);
  const outside = [];
  const inside = [];
  for (const p of changedSet) {
    if (isAllowed(p, allowedPaths)) inside.push(p);
    else outside.push(p);
  }
  return { outside: outside.sort(), inside: inside.sort(), changed: changedSet.size };
}
