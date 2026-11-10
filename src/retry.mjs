// 改派器：失败之后干什么，是这套东西从 demo 变成能用的分水岭。
// 这里的原则很克制——只做一次，而且新任务必须带着失败上下文，
// 不然重派等于把同一件事再赌一遍，纯粹浪费额度。

import { classifyFailure } from './policy.mjs';
import { makeTask } from "./contract.mjs";

const MAX_ATTEMPTS = 2; // 首次 + 改派一次。第三次基本是在烧钱碰运气。

/**
 * 根据失败结果构造一份改派任务。
 * 关键：新任务的 goal 里必须写清楚「上次怎么死的」，否则 worker 会重蹈覆辙。
 */
export function buildRetryTask(task, result, run) {
  if (task.attempt >= MAX_ATTEMPTS) return null;

  const f = result.failure || {};
  const retryId = `${task.id}-r${task.attempt}`;

  const contextLines = [
    task.goal,
    "",
    "—— 以下是上一次尝试的失败记录，请务必换一种做法 ——",
    `卡在哪：${f.blockedAt || "未说明"}`,
    `已经改了什么：${f.changed || "未说明"}`,
    `上次判断的下一步：${f.nextApproach || "未说明"}`,
    `上次的自述：${result.summary || "（无）"}`,
  ];

  // 如果验收判了 fail，把验收意见也带上——这往往比 worker 自述更准
  const verdict = run.verifyInfo?.get(task.id);
  if (verdict && verdict.verdict === "fail") {
    contextLines.push(`验收员的意见：${verdict.reason}`);
  }

  contextLines.push(
    "",
    "## 这次的要求",
    "1. 不要重复上次卡住的那条路。",
    "2. 先做最小可验证的一步，确认通了再往下。",
    "3. 如果这次仍然做不到，如实报告，不要假装完成。",
  );

  const retry = makeTask({
    id: retryId,
    title: `${task.title}（改派）`,
    goal: contextLines.join("\n"),
    acceptance: task.acceptance,
    allowedPaths: task.allowedPaths,
    cwd: task.cwd,
    budgetMs: task.budgetMs,
    attempt: task.attempt + 1,
  });
  if (task.adapterId) retry.adapterId = task.adapterId;
  return retry;
}

/** 计算下一轮要改派的任务。返回空数组表示没有可改派的。 */
export function planRetries(tasks, results, verdicts, run) {
  const retries = [];
  for (const t of tasks) {
    const r = results.get(t.id)?.result;
    if (!r) continue;
    const v = verdicts.get(t.id);
    const failed = r.status === "failed" || r.status === "rejected" || v?.verdict === "fail";
    if (!failed) continue;
    const kind=classifyFailure([r.summary,r.failure?.blockedAt,v?.reason].filter(Boolean).join(' '));
    if(['balance','auth'].includes(kind.category || kind.kind || kind.code))continue;
    const retry = buildRetryTask(t, r, { ...run, verifyInfo: verdicts });
    if(retry && kind.retryable)retry.retryDelayMs=(kind.category||kind.kind)==='rate_limit'?2000:1000;
    if (retry) retries.push({ original: t, retry });
  }
  return retries;
}

export const RETRY_LIMITS = { MAX_ATTEMPTS };
