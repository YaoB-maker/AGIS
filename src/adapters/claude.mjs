// Claude Code 适配器：把本机的 claude 二进制当 worker。
// 注意三点，都是踩过的：
//   1. 直接 spawn bin/claude.exe，不走 cmd/shell —— Windows 上引号转义会吃人。
//   2. 提示词走 stdin，不拼命令行 —— 任务描述里带引号换行是常态。
//   3. stderr 单独收，不合并 —— 它会往 stderr 吐 unrecognized_model 之类的噪音。

import { runManaged } from "../process.mjs";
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

/** 显式参数或既有环境变量才覆盖权限；都没有时继承 Claude 自己的配置。 */
export function buildClaudeArgs({ permissionMode } = {}) {
  const args = ["-p", "--output-format", "json"];
  const selected = permissionMode === undefined ? process.env.AGIS_PERMISSION_MODE : permissionMode;
  if (selected !== undefined) args.push("--permission-mode", selected);
  return args;
}

/**
 * 跑一次 claude。
 * @returns {Promise<{ok:boolean,text:string,raw:object|null,durationMs:number,error:string|null}>}
 */
export async function runClaude({ prompt, cwd = process.cwd(), timeoutMs = 180_000, signal,
  permissionMode, bin = resolveClaudeBin() }) {
  const res = await runManaged(bin, buildClaudeArgs({ permissionMode }), {
    cwd, timeoutMs, signal, input: prompt, windowsHide: true,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" }, stdio: ["pipe", "pipe", "pipe"],
  });
  const parsed = pickJson(res.text);
  const modelError = parsed?.is_error === true || (parsed?.type === 'result' && parsed?.subtype && parsed.subtype !== 'success');
  return { ...res, ok: res.ok && !modelError, text: String(parsed?.result ?? res.text).trim(),
    raw: { ...res.raw, response: parsed }, error: res.error || (modelError ? 'Claude 返回执行错误' : null) };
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
