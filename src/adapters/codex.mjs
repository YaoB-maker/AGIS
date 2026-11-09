// Codex 适配器：调本机 codex.exe 的 exec 子命令。
// 两个坑：
//   1. 它先试 WebSocket，网络不好时要重试 5 次才回退 HTTPS —— 首次调用可能两分钟。
//   2. 输出是人读的文本，不是 JSON。token 用量在 "tokens used" 那一行，得自己挖。

import { spawn } from "node:child_process";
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

export function runCodex({
  prompt,
  cwd = process.cwd(),
  timeoutMs = 300_000, // Codex 的 WebSocket 重试很耗时，默认给足
  bin = resolveCodexBin(),
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    // --skip-git-repo-check：允许在非 git 目录里跑
    const args = ["exec", "--skip-git-repo-check", "-"];
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, text: "", raw: null, durationMs: 0, error: String(err) });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...payload, durationMs: Date.now() - started });
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finish({ ok: false, text: "", raw: null, error: `超时（${timeoutMs}ms）` });
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ ok: false, text: "", raw: null, error: `启动失败：${err.message}` });
    });
    child.on("close", (code) => {
      const tokens = pickTokens(stdout);
      // Codex 把最终答案放在最后一次 "codex" 分隔之后；取不到就交全文
      const text = pickAnswer(stdout);
      finish({
        ok: code === 0 || Boolean(text),
        text,
        raw: { tokens, exitCode: code },
        error: code === 0 ? null : `退出码 ${code}：${stderr.trim().slice(0, 300)}`,
      });
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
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
