// DeepSeek Harness 适配器：调 dsh headless，一次任务、打印结果、退出。
// 它是「按量」通道——真金白银按 token 算，所以只在订阅和积分都用不上时才该轮到它。
//
// 两个注意点：
//   1. 需要 DEEPSEEK_API_KEY，从 .env.local 或环境变量来，绝不写进代码。
//   2. 启动要十几秒（npx + profile 组合），别把它放在高频路径上。

import { spawn } from "node:child_process";

/**
 * 跑一次 dsh headless。
 * @param {object} p
 * @param {string} p.prompt
 * @param {string} p.cwd
 * @param {number} [p.timeoutMs]
 */
export function runDsh({
  prompt,
  cwd = process.cwd(),
  timeoutMs = 300_000,
}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) {
      resolve({
        ok: false,
        text: "",
        raw: null,
        durationMs: 0,
        error: "缺少 DEEPSEEK_API_KEY（在 AGIS/.env.local 里配置）",
      });
      return;
    }

    let child;
    try {
      // npx 在 Windows 上要过 cmd，否则 spawn 找不到 .cmd
      child = spawn("cmd.exe", ["/c", "npx", "--yes", "@deepseek-ai/dsh", "headless", prompt], {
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
      const text = cleanOutput(stdout);
      if (code !== 0 && !text) {
        finish({
          ok: false,
          text: "",
          raw: { exitCode: code },
          error: `退出码 ${code}：${redact(stderr).trim().slice(0, 300)}`,
        });
        return;
      }
      finish({ ok: true, text, raw: { exitCode: code }, error: null });
    });
  });
}

/** 去掉 DSH 的启动日志行（形如 [llm-deepseek-api-key] ...），只留正文。 */
export function cleanOutput(text) {
  return String(text)
    .split(/\r?\n/)
    .filter((l) => !/^\[[\w-]+\]/.test(l.trim()))
    .join("\n")
    .trim();
}

/** 万一输出里混进 key，打码后再往外传。 */
export function redact(text) {
  return String(text).replace(/sk-[A-Za-z0-9]{16,}/g, "sk-***");
}

/** 快速探活：检查 key 在不在，不做真实调用（省 token）。 */
export function probeDsh() {
  const hasKey = Boolean(process.env.DEEPSEEK_API_KEY);
  if (!hasKey) return { ok: false, reason: "缺 DEEPSEEK_API_KEY（写在 AGIS/.env.local）" };
  return { ok: true, reason: "key 已配置（按量计费，慎用）" };
}
