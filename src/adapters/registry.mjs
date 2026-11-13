// 适配器注册表：AGIS 支持哪些 agent、每个有什么底牌，都在这里声明。
// 加一个新 agent = 写一个 adapter 文件 + 在这里登记，不改主流程。

import { resolveClaudeBin, runClaude } from "./claude.mjs";
import { resolveCodexBin, runCodex } from "./codex.mjs";
import { probeQoder, resolveQoderBin, runQoder } from "./qoder.mjs";
import { probeDsh, runDsh } from "./dsh.mjs";
import { probeMagpie, runMagpie } from "./magpie.mjs";
import { runMock } from "./mock.mjs";
import { localExecutable, modelHealth, settingsEnv } from "../settings.mjs";

const LEGACY_ADAPTER_CONNECTION_IDS=Object.freeze({
  claude:'agent-claude',
  codex:'agent-codex',
  magpie:'provider-magpie',
  qoder:'agent-qoder',
  dsh:'agent-dsh',
  workbuddy:'agent-workbuddy',
  trae:'agent-trae',
  mock:'agent-mock',
});

/**
 * Legacy adapter IDs remain readable during migration. The stable connection ID
 * is used by new persisted work; this function never grants a role by itself.
 */
export function migrateLegacyAdapterId(adapterId) {
  return LEGACY_ADAPTER_CONNECTION_IDS[String(adapterId??'')]??null;
}

// runMagpie captures this environment at module load, not per health request.
const magpieGateway = process.env.MAGPIE_URL || 'http://127.0.0.1:3425';

function safeEndpoint(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return 'unknown';
    // Userinfo, query and fragment may contain credentials.
    return `${url.origin}${url.pathname}`.replace(/\/$/, '');
  } catch { return 'unknown'; }
}

function configurationFor(id, cwd) {
  const capabilities = { modelOverride: false, endpointOverride: false, scopeSwitch: false };
  if (['codex', 'claude', 'qoder', 'dsh'].includes(id)) {
    return { source: 'native_cli_unread', model: 'unknown', endpoint: 'unknown',
      capabilities: { ...capabilities, modelOverride: id === 'qoder' },
      reason: '继承原生进程环境；未读取 CLI 配置或凭证文件，未验证登录、路由或计费方式' };
  }
  if (id === 'magpie') return {
    source: 'adapter_module_environment_or_default', model: 'deepseek/deepseek-flash',
    endpoint: safeEndpoint(`${magpieGateway}/v1/chat/completions`),
    capabilities: { ...capabilities, modelOverride: true },
    reason: '模型为 runMagpie 默认值，可由单次参数覆盖；网关地址在模块加载时固定，未验证上游实际模型',
  };
  if (id === 'hermes') {
    try {
      const env = settingsEnv(cwd);
      const secrets = [env.AGIS_HERMES_API_KEY, process.env.MAGPIE_KEY].filter(Boolean);
      const redact = value => secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), String(value));
      return { source: 'settingsEnv: project_settings > environment > adapter_default',
        model: redact(env.AGIS_HERMES_MODEL), endpoint: redact(safeEndpoint(env.AGIS_HERMES_BASE_URL)),
        capabilities: { ...capabilities, modelSettings: true, endpointSettings: true },
        reason: 'Hermes 默认调用读取项目设置；显式 snapshotEnv 调用使用调用方快照；此处未验证实际模型调用' };
    } catch {
      return { source: 'settings_unavailable', model: 'unknown', endpoint: 'unknown', capabilities,
        reason: '项目设置无法读取，未暴露原始内容' };
    }
  }
  return { source: id === 'mock' ? 'local_mock' : 'unsupported', model: 'unknown', endpoint: 'unknown', capabilities };
}

/**
 * 每个 adapter 的契约：
 *   id        唯一标识
 *   name      显示名
 *   quota     额度类型：subscription（订阅，沉没成本）/ credits（积分）/ api（按量，真金白银）
 *   roleCapabilities 显式声明的接力角色；不从安装状态推断
 *   strengths 擅长什么，用来跟任务标签匹配
 *   run()     执行一次
 *   probe()   可用性检查，返回 {ok, reason}
 */
export const ADAPTERS = [
  {
    id: "claude",
    name: "Claude Code",
    quota: "subscription",
    roleCapabilities: ["execute", "verify"],
    strengths: ["code", "review", "shell", "general"],
    run: runClaude,
    probe: async () => {
      return { ok: localExecutable(resolveClaudeBin()), reason: "只检查本地 CLI 文件；未验证登录或模型调用" };
    },
  },
  {
    id: "codex",
    name: "Codex",
    // runCodex does not override model/provider/endpoint; native billing is unknown.
    quota: "unknown",
    roleCapabilities: ["execute", "verify"],
    strengths: ["code", "review", "refactor"],
    run: runCodex,
    probe: async () => {
      return { ok: localExecutable(resolveCodexBin()), reason: "只检查本地 CLI 文件；原生配置未读取，模型、路由及登录状态未知" };
    },
  },
  {
    id: "magpie",
    name: "Magpie 网关",
    quota: "api",
    roleCapabilities: [],
    strengths: ["general", "chat", "analyze"],
    run: runMagpie,
    probe: probeMagpie,
  },
  {
    id: "qoder",
    name: "Qoder",
    quota: "credits",
    roleCapabilities: ["execute", "verify"],
    strengths: ["code", "frontend", "ide"],
    run: runQoder,
    probe: () => probeQoder(),
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    quota: "api",
    roleCapabilities: ["execute"],
    strengths: ["general", "code", "orchestrate"],
    run: runDsh,
    probe: probeDsh,
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    quota: "credits",
    roleCapabilities: [],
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
    roleCapabilities: [],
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
    roleCapabilities: [],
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
export function localAdapterHealth(a) {
  const binaries = { claude: resolveClaudeBin, codex: resolveCodexBin, qoder: resolveQoderBin, dsh: () => 'dsh', magpie: () => 'magpie' };
  const installed = a.id === 'mock' || Boolean(binaries[a.id] && localExecutable(binaries[a.id]()));
  const supported = !['workbuddy', 'trae'].includes(a.id);
  return {
    installation: { ok: installed, status: installed ? 'installed' : 'missing', reason: installed ? '已找到本地文件，未验证登录或模型调用' : '未找到本地可执行文件' },
    connection: { ok: null, status: 'untested', checkedAt: null },
    actualCall: { ok: null, status: 'untested', checkedAt: null },
    ok: a.id === 'mock',
    reason: !supported ? '未接通程序化接口' : installed ? '本地已安装；连接与实际调用尚未验证' : '未找到本地可执行文件',
  };
}

export async function healthCheck(cwd = process.cwd()) {
  const out = [];
  for (const a of ADAPTERS) {
    try {
      const r = localAdapterHealth(a);
      out.push({ id: a.id, name: a.name, quota: a.quota, ...r, configuration: configurationFor(a.id, cwd) });
    } catch (e) {
      out.push({ id: a.id, name: a.name, quota: a.quota, ...localAdapterHealth({ id: 'unavailable' }), ok: false, reason: '本地检查失败', configuration: configurationFor(a.id, cwd) });
    }
  }
  try {
    const health = modelHealth(cwd);
    out.push({ id: 'hermes', name: 'Hermes 主控', quota: 'api', ...health, ok: health.actualCall.ok === true, reason: health.actualCall.status === 'untested' ? health.installation.reason : health.actualCall.ok ? '最近实际调用成功' : health.actualCall.error, configuration: configurationFor('hermes', cwd) });
  } catch {
    out.push({ id: 'hermes', name: 'Hermes 主控', quota: 'api', ...localAdapterHealth({ id: 'unavailable' }), reason: '模型设置或健康记录无法读取', configuration: configurationFor('hermes', cwd) });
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
