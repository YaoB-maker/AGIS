// Claude Code 适配器：把本机的 claude 二进制当 worker。
// 注意三点，都是踩过的：
//   1. 直接 spawn bin/claude.exe，不走 cmd/shell —— Windows 上引号转义会吃人。
//   2. 提示词走 stdin，不拼命令行 —— 任务描述里带引号换行是常态。
//   3. stderr 单独收，不合并 —— 它会往 stderr 吐 unrecognized_model 之类的噪音。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 找到本机 claude 可执行文件。 */
export function resolveClaudeBin() {
  const candidates = [
    path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules",
      "@anthropic-ai", "claude-code", "bin", "claude.exe"),
    path.join(os.homedir(), ".npm-global", "node_modules", "@anthropic-ai",
      "claude-code", "bin", "claude.exe"),
    "claude", // 兜底交给 PATH
  ];
  for (const c of candidates) {
    if (c === "claude") return c;
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return "claude";
}

/**
 * 跑一次 claude。
 * @returns {Promise<{ok:boolean,text:string,raw:object|null,durationMs:number,error:string|null}>}
 */
export function runClaude({
  prompt,
  cwd = process.cwd(),
  timeoutMs = 180_000,
  // acceptEdits 只放行改文件，跑命令会被拦——在非交互模式下就是静默挂起到超时。
  // AGIS 的任务通常要跑测试，所以默认放开；可以用 AGIS_PERMISSION_MODE 收回去。
  permissionMode = process.env.AGIS_PERMISSION_MODE || "bypassPermissions",
  bin = resolveClaudeBin(),
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = ["-p", "--output-format", "json", "--permission-mode", permissionMode];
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
      const parsed = pickJson(stdout);
      if (code !== 0 && !parsed) {
        finish({
          ok: false,
          text: stdout.trim(),
          raw: null,
          error: `退出码 ${code}：${stderr.trim().slice(0, 500)}`,
        });
        return;
      }
      finish({
        ok: true,
        text: String(parsed?.result ?? stdout).trim(),
        raw: parsed,
        error: null,
      });
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/**
 * claude 的 stdout 是 JSON，但可能混着多段。
 * 从最后往前找第一段能解析的、带 result 字段的 JSON。
 */
export function pickJson(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]);
      if (obj && typeof obj === "object" && ("result" in obj || "type" in obj)) return obj;
    } catch {
      /* 继续往前找 */
    }
  }
  return null;
}
