// Magpie 网关适配器：直接打 127.0.0.1:3425 的 OpenAI 兼容接口。
// 它是唯一「不启动任何进程」的通道——一个 HTTP 请求就回来，两三秒的事。
// 代价：它只会动嘴，不会动文件。改代码的活还得走 CLI。

import net from "node:net";

const GATEWAY = process.env.MAGPIE_URL || "http://127.0.0.1:3425";
const GATEWAY_KEY = process.env.MAGPIE_KEY || "magpie";
const HOST = "127.0.0.1";
const PORT = 3425;

/** 端口探活：比发请求便宜，也不会消耗额度。 */
export function probeMagpie() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: HOST, port: PORT });
    const done = (ok, reason) => {
      sock.destroy();
      resolve({ ok, reason });
    };
    sock.setTimeout(2000);
    sock.on("connect", () => done(true, "网关在线（3425），可直接当模型用"));
    sock.on("timeout", () => done(false, "网关 3425 连接超时"));
    sock.on("error", () => done(false, "网关未启动（先运行 magpie）"));
  });
}

/**
 * 调 Magpie 跑一次对话。
 * @param {object} p
 * @param {string} p.prompt
 * @param {string} [p.model] 形如 deepseek/deepseek-flash
 * @param {number} [p.timeoutMs]
 */
export async function runMagpie({
  prompt,
  model = "deepseek/deepseek-flash",
  timeoutMs = 120_000,
  signal,
}) {
  const started = Date.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    combined.throwIfAborted();
    const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GATEWAY_KEY}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        stream: false,
      }),
      signal: combined,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return {
        ok: false,
        text: "",
        raw: null,
        durationMs: Date.now() - started,
        error: `HTTP ${res.status}: ${body.slice(0, 200)}`,
      };
    }

    const json = await res.json();
    combined.throwIfAborted();
    const text = json?.choices?.[0]?.message?.content ?? "";
    return {
      ok: true,
      text: String(text).trim(),
      raw: { usage: json?.usage, model: json?.model },
      durationMs: Date.now() - started,
      error: null,
    };
  } catch (e) {
    return {
      ok: false,
      cancelled: Boolean(signal?.aborted),
      timedOut: timeout.aborted && !signal?.aborted,
      text: "",
      raw: null,
      durationMs: Date.now() - started,
      error: String(e.message || e),
    };
  }
}
