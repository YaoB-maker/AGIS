// 改派器：失败之后干什么，是这套东西从 demo 变成能用的分水岭。
// 这里的原则很克制——只做一次，而且新任务必须带着失败上下文，
// 不然重派等于把同一件事再赌一遍，纯粹浪费额度。

import { classifyFailure } from './policy.mjs';
import { makeTask, taskBaseId } from "./contract.mjs";
export { taskBaseId };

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

function sourceFor(task) {
  return {
    candidateId: task.executionSource?.at(-1)?.candidateId || `adapter:${task.adapterId || 'unknown'}`,
    adapterId: task.adapterId || null,
    providerId: task.adapterId || null,
    accountId: null,
    modelId: null,
    identityVerified: false,
  };
}

function candidateSource(candidate) {
  return {
    candidateId: candidate.candidateId || null,
    adapterId: candidate.adapterId || null,
    providerId: candidate.providerId || null,
    accountId: candidate.accountId || null,
    modelId: candidate.modelId || null,
    identityVerified: candidate.identityVerified === true,
  };
}

export function makeRelayTask({ task, result, candidate, role = 'execute' }) {
  if (!task || !candidate || !candidate.adapterId) throw new Error('接力任务缺少原任务或目标执行器');
  const base = taskBaseId(task.id);
  const observed = (result?.evidence?.observedChanges || task.allowedPaths)
    .map(value => String(value).replace(/\\/g, '/'))
    .filter(Boolean);
  const priorSources = Array.isArray(task.executionSource) && task.executionSource.length
    ? task.executionSource
    : [sourceFor(task)];
  const sources = [...priorSources, candidateSource(candidate)];
  const context = [
    task.goal,
    '',
    '—— 以下是主机记录的执行接力现场 ——',
    `上一个执行器余额或额度不足：${result?.failure?.blockedAt || result?.summary || '明确余额失败'}`,
    `主机在允许范围内观察到的现有改动：${observed.length ? observed.join('、') : '无文件改动'}`,
    '保留当前工作目录中的现有改动，不要回滚、清空或重复覆盖未知工作。',
    '继续完成原目标和原验收标准；范围、预算和验收要求没有改变。',
  ];
  return makeTask({
    id: `${base}-relay1`,
    title: `${task.title.replace(/（改派）$/, '')}（接力）`,
    goal: context.join('\n'),
    acceptance: task.acceptance,
    allowedPaths: task.allowedPaths,
    cwd: task.cwd,
    budgetMs: task.budgetMs,
    attempt: 1,
    adapterId: candidate.adapterId,
    relayOf: task.relayOf || base,
    relayRole: role,
    originalAdapterId: task.originalAdapterId || task.adapterId || null,
    executionSource: sources,
  });
}

/** 计算下一轮要改派的任务。返回空数组表示没有可改派的。 */
export function planRetries(tasks, results, verdicts, run) {
  const retries = [];
  for (const t of tasks) {
    const r = results.get(t.id)?.result;
    if (!r) continue;
    const v = verdicts.get(t.id);
    // Missing verifier identity/evidence cannot be repaired by repeating a writer.
    if (v?.incomplete === true && v.retryable === false) continue;
    const failed = r.status === "failed" || r.status === "rejected" || v?.verdict === "fail";
    if (!failed) continue;
    const kind=classifyFailure([r.summary,r.failure?.blockedAt,r.execution?.raw?.stderr,v?.reason].filter(Boolean).join(' '));
    if(['balance','auth'].includes(kind.category || kind.kind || kind.code))continue;
    const retry = buildRetryTask(t, r, { ...run, verifyInfo: verdicts });
    if(retry && kind.retryable)retry.retryDelayMs=(kind.category||kind.kind)==='rate_limit'?2000:1000;
    if (retry) retries.push({ original: t, retry });
  }
  return retries;
}

export const RETRY_LIMITS = { MAX_ATTEMPTS };
