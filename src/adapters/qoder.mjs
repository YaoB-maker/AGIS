// Qoder 适配器：调本机 qodercli.exe 的非交互模式。
// 它比 Codex 讨喜的地方：输出就是纯文本，不用从人读日志里扒答案。
// 注意用 .exe 而不是 qoder.cmd —— 后者是个 PowerShell 分发脚本，spawn 起来会多一层壳。

import { spawn } from "node:child_process";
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

export function runQoder({
  prompt,
  cwd = process.cwd(),
  timeoutMs = 240_000,
  bin = resolveQoderBin(),
  model,
  // accept_edits 只放行改文件，跑命令会被拒绝（报 "Allow Bash to run?"）。
  // 任务需要跑测试时得放开；可以用 AGIS_PERMISSION_MODE 收回去。
  permissionMode = process.env.AGIS_PERMISSION_MODE || "bypass_permissions",
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = ["-p", prompt, "--permission-mode", permissionMode];
    if (model) args.push("--model", model);

    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
        stdio: ["ignore", "pipe", "pipe"],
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
      const text = stdout.trim();
      if (code !== 0 && !text) {
        finish({
          ok: false,
          text: "",
          raw: { exitCode: code },
          error: `退出码 ${code}：${stderr.trim().slice(0, 300)}`,
        });
        return;
      }
      finish({ ok: true, text, raw: { exitCode: code }, error: null });
    });
  });
}

/** 快速探活：跑一个极短请求，看能不能拿到回答。 */
export async function probeQoder({ timeoutMs = 60_000 } = {}) {
  const r = await runQoder({ prompt: "只回复 OK", timeoutMs });
  if (r.ok && r.text) return { ok: true, reason: `可用（${(r.durationMs / 1000).toFixed(1)}s）` };
  const msg = r.error || r.text || "无输出";
  if (/not logged in/i.test(msg)) return { ok: false, reason: "CLI 未登录，需要跑 qodercli login" };
  return { ok: false, reason: msg.slice(0, 120) };
}
