// 路径边界守卫：allowedPaths 以前只是提示词里的一句话，worker 想越界就能越界。
// 对 CLI 型 agent 没法事前阻止，只能事后取证——执行前后各拍一次目录快照，
// 比对出到底动了哪些文件，再和允许范围对账。

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv",
  "dist", "dist-desktop", "build", ".next", ".cache", ".agis", "runs", "demo-workspace",
]);

/**
 * 拍一份目录快照。记相对路径 + 大小 + 修改时间。
 * 只记大小是不够的：把 "v1" 改成 "v2" 长度不变，会被漏掉（测试抓到过）。
 * @returns {Map<string, string>} 值是 `size:mtimeMs`
 */
export function snapshot(root, { maxFiles = 8000, maxDepth = 8 } = {}) {
  const out = new Map();
  const base = path.resolve(root);

  function walk(dir, depth) {
    if (out.size >= maxFiles || depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= maxFiles) return;
      if (e.name.startsWith(".dsh")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name)) continue;
        walk(full, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(full, { bigint: true });
          // 小型源码不能仅靠时间戳：极快等长写入可能共享同一时间刻度。
          const digest = st.size <= 262144n ? createHash('sha256').update(fs.readFileSync(full)).digest('hex') : '';
          out.set(path.relative(base, full).replace(/\\/g, "/"), `${st.size}:${st.mtimeNs}:${digest}`);
        } catch {
          /* 读不到就跳过 */
        }
      }
    }
  }

  try {
    if (fs.statSync(base).isDirectory()) walk(base, 0);
  } catch {
    /* 目录不存在 */
  }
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
