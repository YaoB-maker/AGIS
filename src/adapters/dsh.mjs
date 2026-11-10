// DeepSeek Harness 适配器：调 dsh headless，一次任务、打印结果、退出。
// 它是「按量」通道——真金白银按 token 算，所以只在订阅和积分都用不上时才该轮到它。
//
// 两个注意点：
//   1. 需要 DEEPSEEK_API_KEY，从 .env.local 或环境变量来，绝不写进代码。
//   2. 启动要十几秒（npx + profile 组合），别把它放在高频路径上。

import { runManaged } from "../process.mjs";

/**
 * 跑一次 dsh headless。
 * @param {object} p
 * @param {string} p.prompt
 * @param {string} p.cwd
 * @param {number} [p.timeoutMs]
 */
export async function runDsh({ prompt, cwd = process.cwd(), timeoutMs = 300_000, signal }) {
  if (signal?.aborted) return { ok: false, text: "", raw: null, durationMs: 0, cancelled: true, error: "已取消（未启动）" };
  if (!process.env.DEEPSEEK_API_KEY) return { ok: false, text: "", raw: null, durationMs: 0,
    error: "缺少 DEEPSEEK_API_KEY（在 AGIS/.env.local 里配置）" };
  const res = await runManaged("cmd.exe", ["/c", "npx", "--yes", "@deepseek-ai/dsh", "headless", prompt], {
    cwd, timeoutMs, signal, windowsHide: true, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ...res, text: redact(cleanOutput(res.text)), error: res.error ? redact(res.error) : null,
    raw: res.raw ? { ...res.raw, stderr: redact(res.raw.stderr) } : null };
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
