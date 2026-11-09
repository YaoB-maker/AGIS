// 适配器注册表：AGIS 支持哪些 agent、每个有什么底牌，都在这里声明。
// 加一个新 agent = 写一个 adapter 文件 + 在这里登记，不改主流程。

import { runClaude } from "./claude.mjs";
import { runCodex } from "./codex.mjs";
import { probeQoder, runQoder } from "./qoder.mjs";
import { probeDsh, runDsh } from "./dsh.mjs";
import { probeMagpie, runMagpie } from "./magpie.mjs";
import { runMock } from "./mock.mjs";

/**
 * 每个 adapter 的契约：
 *   id        唯一标识
 *   name      显示名
 *   quota     额度类型：subscription（订阅，沉没成本）/ credits（积分）/ api（按量，真金白银）
 *   strengths 擅长什么，用来跟任务标签匹配
 *   run()     执行一次
 *   probe()   可用性检查，返回 {ok, reason}
 */
export const ADAPTERS = [
  {
    id: "claude",
    name: "Claude Code",
    quota: "subscription",
    strengths: ["code", "review", "shell", "general"],
    run: runClaude,
    probe: async () => {
      // 已知可用：本机 claude.exe 0.x 已登录
      return { ok: true, reason: "本机 claude 二进制可用" };
    },
  },
  {
    id: "codex",
    name: "Codex",
    // 经 Magpie 路由后烧的是 DeepSeek 按量额度，不再是 ChatGPT 订阅
    quota: "api",
    strengths: ["code", "review", "refactor"],
    run: runCodex,
    probe: async () => {
      // 真正的判据是 Magpie 网关在不在——它不在，Codex 又要回去撞 128 秒的 WebSocket 重试
      const magpie = await probeMagpie();
      if (!magpie.ok) {
        return { ok: false, reason: "Magpie 网关没起（3425 不通），Codex 会退回慢通道" };
      }
      return { ok: true, reason: "经 Magpie 路由到 DeepSeek（按量计费）" };
    },
  },
  {
    id: "magpie",
    name: "Magpie 网关",
    quota: "api",
    strengths: ["general", "chat", "analyze"],
    run: runMagpie,
    probe: probeMagpie,
  },
  {
    id: "qoder",
    name: "Qoder",
    quota: "credits",
    strengths: ["code", "frontend", "ide"],
    run: runQoder,
    probe: () => probeQoder(),
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    quota: "api",
    strengths: ["general", "code", "orchestrate"],
    run: runDsh,
    probe: probeDsh,
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    quota: "credits",
    strengths: ["docs", "research", "office"],
    run: async () => ({
      ok: false,
      text: "",
      raw: null,
      durationMs: 0,
      error: "WorkBuddy 只有 IPC 通道，wire 协议未通",
    }),
    probe: async () => ({ ok: false, reason: "管道可连但握手无响应，需要逆向" }),
  },
  {
    id: "trae",
    name: "Trae",
    quota: "credits",
    strengths: ["frontend"],
    run: async () => ({
      ok: false,
      text: "",
      raw: null,
      durationMs: 0,
      error: "Trae 无程序化接口",
    }),
    probe: async () => ({ ok: false, reason: "只有 IDE 图形界面，无 agent 接口" }),
  },
  {
    id: "mock",
    name: "Mock",
    quota: "free",
    strengths: ["test"],
    run: runMock,
    probe: async () => ({ ok: true, reason: "本地假执行器" }),
  },
];

export function getAdapter(id) {
  const a = ADAPTERS.find((x) => x.id === id);
  if (!a) throw new Error(`未知执行器：${id}。可选：${ADAPTERS.map((x) => x.id).join(", ")}`);
  return a;
}

/** 所有 adapter 的可用性体检。 */
export async function healthCheck() {
  const out = [];
  for (const a of ADAPTERS) {
    try {
      const r = await a.probe();
      out.push({ id: a.id, name: a.name, quota: a.quota, ok: r.ok, reason: r.reason });
    } catch (e) {
      out.push({ id: a.id, name: a.name, quota: a.quota, ok: false, reason: String(e.message || e) });
    }
  }
  return out;
}

/** 按额度优先级排序：订阅 > 积分 > 按量 > 免费。 */
const QUOTA_RANK = { subscription: 0, credits: 1, api: 2, free: 3 };

/**
 * 根据任务标签挑执行器。
 * 规则：先筛掉不可用的，再按额度优先级排，最后看擅不擅长。
 */
export async function pickAdapter({ tag = "general", exclude = [] } = {}) {
  const candidates = [];
  for (const a of ADAPTERS) {
    if (exclude.includes(a.id) || a.id === "mock") continue;
    const p = await a.probe();
    if (!p.ok) continue;
    candidates.push({ a, rank: QUOTA_RANK[a.quota] ?? 9, match: a.strengths.includes(tag) ? 0 : 1 });
  }
  candidates.sort((x, y) => x.match - y.match || x.rank - y.rank);
  return candidates[0]?.a || null;
}
