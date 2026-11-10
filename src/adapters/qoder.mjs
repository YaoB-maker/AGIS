// Qoder 适配器：调本机 qodercli.exe 的非交互模式。
// 它比 Codex 讨喜的地方：输出就是纯文本，不用从人读日志里扒答案。
// 注意用 .exe 而不是 qoder.cmd —— 后者是个 PowerShell 分发脚本，spawn 起来会多一层壳。

import { runManaged } from "../process.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveQoderBin() {
  const candidates = [
    path.join(os.homedir(), ".qoder", "bin", "qodercli", "qodercli.exe"),
    path.join(os.homedir(), ".qoder", "bin", "qodercli-1.1.65.exe"),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return "qodercli";
}

export async function runQoder({ prompt, cwd = process.cwd(), timeoutMs = 240_000, signal,
  bin = resolveQoderBin(), model, permissionMode = process.env.AGIS_PERMISSION_MODE || "bypass_permissions" }) {
  const args = ["-p", prompt, "--permission-mode", permissionMode];
  if (model) args.push("--model", model);
  return runManaged(bin, args, { cwd, timeoutMs, signal, windowsHide: true,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"] });
}

/** 快速探活：跑一个极短请求，看能不能拿到回答。 */
export async function probeQoder({ timeoutMs = 60_000 } = {}) {
  const r = await runQoder({ prompt: "只回复 OK", timeoutMs });
  if (r.ok && r.text) return { ok: true, reason: `可用（${(r.durationMs / 1000).toFixed(1)}s）` };
  const msg = r.error || r.text || "无输出";
  if (/not logged in/i.test(msg)) return { ok: false, reason: "CLI 未登录，需要跑 qodercli login" };
  return { ok: false, reason: msg.slice(0, 120) };
}
