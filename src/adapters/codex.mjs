// Codex 适配器：调本机 codex.exe 的 exec 子命令。
// 两个坑：
//   1. 它先试 WebSocket，网络不好时要重试 5 次才回退 HTTPS —— 首次调用可能两分钟。
//   2. 输出是人读的文本，不是 JSON。token 用量在 "tokens used" 那一行，得自己挖。

import { runManaged } from "../process.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveCodexBin() {
  const base = path.join(os.homedir(), "AppData", "Local", "OpenAI", "Codex", "bin");
  try {
    if (fs.existsSync(base)) {
      // 目录名是哈希，挑最新的一个
      const dirs = fs
        .readdirSync(base)
        .map((d) => path.join(base, d, "codex.exe"))
        .filter((p) => fs.existsSync(p));
      if (dirs.length) return dirs[0];
    }
  } catch {
    /* ignore */
  }
  return "codex";
}

export async function runCodex({ prompt, cwd = process.cwd(), timeoutMs = 300_000, signal,
  bin = resolveCodexBin(), run = runManaged }) {
  const res = await run(bin, [
    "exec", "--skip-git-repo-check",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
    "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-",
  ], {
    cwd, timeoutMs, signal, input: prompt, windowsHide: true,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" }, stdio: ["pipe", "pipe", "pipe"],
  });
  return { ...res, text: pickAnswer(res.text), raw: { ...res.raw, tokens: pickTokens(res.text) } };
}

/** 从 "tokens used\n8,443" 里扒出 token 数。 */
export function pickTokens(text) {
  const m = String(text).match(/tokens used\s*\n?\s*([\d,]+)/i);
  if (!m) return null;
  return Number(m[1].replace(/,/g, ""));
}

/** 取最后一个 "codex" 标记之后的正文作为答案。 */
export function pickAnswer(text) {
  const s = String(text);
  const idx = s.lastIndexOf("\ncodex\n");
  if (idx !== -1) {
    const tail = s.slice(idx + "\ncodex\n".length);
    const cut = tail.indexOf("\ntokens used");
    return (cut === -1 ? tail : tail.slice(0, cut)).trim();
  }
  return s.trim();
}
