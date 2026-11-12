// 验收器：这是 AGIS 和别的编排器最不一样的地方。
// 别的项目信 worker 自己说「我做完了」；这里不信，另起一个会话按标准查一遍。
// 验收者只看契约和证据，不看 worker 的自述语气——所以它也会去读真实文件。

import { getAdapter } from "./adapters/registry.mjs";
import { classifyFailure } from './policy.mjs';

// 验收器必须能读文件、跑命令，所以默认给一个 CLI 型执行器。
// 可以用 AGIS_VERIFIER 覆盖（想省钱就换个便宜的 CLI）。
const DEFAULT_VERIFIER = process.env.AGIS_VERIFIER || "claude";

const VERIFIER_PROMPT = ({ task, result }) => `你是一个独立的验收员。不要相信执行者的自我评价，只相信可核查的事实。

# 原始任务
标题：${task.title}
目标：${task.goal}
验收标准：
${task.acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n")}
${task.contractHash ? `冻结契约哈希：${task.contractHash}` : ''}
${task.manifestHash ? `验收前成果 manifest：${task.manifestHash}` : ''}

# 执行者的说法
状态：${result.status}
摘要：${result.summary}
声称改动的文件：${(result.evidence?.changedFiles || []).join("、") || "（无）"}
声称跑过的命令：${(result.evidence?.commands || []).join("、") || "（无）"}

# 你的工作
0. 只读核查。不得修改业务文件、报告、测试、验收标准或修复执行者成果；缺少成果直接判fail。独立运行命令并说明实际证据。
1. 逐条核对验收标准。需要看文件就去看，需要跑命令就去跑（工作目录：${task.cwd}）。
2. 声称改了的文件，确认真的存在且内容符合标准。
3. 如果执行者说的是假的、或者漏了某条标准，直接判 fail。
4. 不要因为"看起来差不多"就给 pass。

# 输出
只输出一段 JSON，不要任何解释：
{"verdict":"pass","reason":"一句话说明通过的依据"}
或
{"verdict":"fail","reason":"具体哪一条没过，为什么"}`;

function failureVerdict(reason, { adapter, error, text, incomplete = false } = {}) {
  const classified = classifyFailure({ error, text });
  return {
    verdict: 'fail',
    reason,
    by: adapter,
    category: classified.category,
    retryable: classified.retryable,
    incomplete,
    relayUsed: false,
  };
}

/** 验收一个结果，返回 {verdict, reason, by}，失败时附分类和未完成标记。 */
export async function verify({
  task,
  result,
  cwd = task.cwd,
  timeoutMs = 120_000,
  adapter = DEFAULT_VERIFIER,
  signal,
  candidate,
  model,
  adapterRunners = {},
}) {
  if (signal?.aborted) return { verdict: 'fail', reason: '验收已取消', by: 'skip', cancelled: true };
  // 执行者已经失败的任务，不用再验——直接沿用失败结论
  if (!["ok", "timeout"].includes(result.status) || result.boundaryViolation?.length || result.boundaryError) {
    return { verdict: "fail", reason: "执行者自报失败，无需复验", by: "skip" };
  }
  let res;
  try {
    const custom = adapterRunners[adapter];
    const run = typeof custom === 'function' ? custom : custom?.run || getAdapter(adapter).run;
    res = await run({ prompt: VERIFIER_PROMPT({ task, result }), cwd, timeoutMs, signal, model: model || candidate?.modelId });
  } catch (e) {
    return {
      ...failureVerdict(`验收器不可用：${e.message || e}`, { adapter, error: e, incomplete: true }),
      cancelled: Boolean(signal?.aborted),
    };
  }
  if (res?.interrupted) return { verdict: 'fail', reason: res.error || '验收进程停止失败', by: adapter, interrupted: true, cancelled: Boolean(res.cancelled || signal?.aborted) };
  if (signal?.aborted || res?.cancelled) return { verdict: 'fail', reason: '验收已取消', by: adapter, cancelled: true };
  if (!res?.ok) {
    const classified = classifyFailure({ error: res?.error, text: res?.text });
    return failureVerdict(`验收器执行失败：${res?.error || '未成功返回'}`, {
      adapter,
      error: res?.error,
      text: res?.text,
      incomplete: ['balance', 'auth', 'network', 'rate_limit', 'unknown'].includes(classified.category),
    });
  }
  const parsed = parseVerdict(res.text);
  if (!parsed) {
    return {
      verdict: 'fail',
      reason: '验收员没有给出可解析的结论（视为未通过）',
      by: adapter,
      category: 'verification',
      retryable: false,
      incomplete: false,
      relayUsed: false,
    };
  }
  return { ...parsed, by: adapter };
}

export function parseVerdict(text) {
  if (!text) return null;
  const s = String(text);
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    const v = String(obj.verdict || "").toLowerCase();
    if (v !== "pass" && v !== "fail") return null;
    return { verdict: v, reason: String(obj.reason || "").trim() };
  } catch {
    return null;
  }
}
