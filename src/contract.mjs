// AGIS 的核心不是调度，是契约。
// 这个文件定义两样东西的形状：任务契约（派下去）和结果契约（交回来）。
// 校验一律从严：少字段就报错，不让主 agent 拿到半截信息。

export const TASK_STATUS = {
  PENDING: "pending",
  RUNNING: "running",
  CANCELLED: "cancelled",
  INTERRUPTED: "interrupted",
  OK: "ok",
  FAILED: "failed", // worker 自己承认失败，且给了三件套
  TIMEOUT: "timeout", // 执行器没正常退出，但已经产生了改动——交验收判定
  REJECTED: "rejected", // worker 说成功，但验收没过
};

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function taskBaseId(id) {
  let base = String(id || '');
  while (true) {
    const next = base.replace(/-relay\d+$/i, '').replace(/-r\d+$/i, '');
    if (next === base) return base;
    base = next;
  }
}

function normalizeExecutionSource(source) {
  if (!source || typeof source !== 'object') return null;
  return {
    candidateId: source.candidateId == null ? null : String(source.candidateId),
    adapterId: source.adapterId == null ? null : String(source.adapterId),
    providerId: source.providerId == null ? null : String(source.providerId),
    accountId: source.accountId == null ? null : String(source.accountId),
    modelId: source.modelId == null ? null : String(source.modelId),
    identityVerified: source.identityVerified === true,
  };
}

/**
 * 构造一个任务契约。
 * @param {object} spec
 * @param {string} spec.id      任务 id，小写字母数字
 * @param {string} spec.title   一句话标题，给人看的
 * @param {string} spec.goal    目标，worker 的完整上下文（worker 看不到主对话）
 * @param {string[]} spec.acceptance 验收标准，越具体越好，每条都要能被检查
 * @param {string[]} spec.allowedPaths 允许改动的路径前缀（相对 cwd）
 * @param {string} spec.cwd     工作目录
 * @param {number} [spec.budgetMs] 预算时长
 */
export function makeTask(spec) {
  const task = {
    id: String(spec.id || "").trim(),
    title: String(spec.title || "").trim(),
    goal: String(spec.goal || "").trim(),
    acceptance: Array.isArray(spec.acceptance)
      ? spec.acceptance.map((x) => String(x).trim()).filter(Boolean)
      : [],
    allowedPaths: Array.isArray(spec.allowedPaths)
      ? spec.allowedPaths.map((x) => String(x).trim()).filter(Boolean)
      : [],
    cwd: String(spec.cwd || process.cwd()),
    budgetMs: Number(spec.budgetMs) > 0 ? Number(spec.budgetMs) : 180_000,
    status: TASK_STATUS.PENDING,
    attempt: Number(spec.attempt) > 0 ? Number(spec.attempt) : 1,
  };
  if (typeof spec.adapterId === 'string' && spec.adapterId) task.adapterId = spec.adapterId;
  if (typeof spec.relayOf === 'string' && spec.relayOf) task.relayOf = spec.relayOf;
  if (typeof spec.relayRole === 'string' && spec.relayRole) task.relayRole = spec.relayRole;
  if (typeof spec.originalAdapterId === 'string' && spec.originalAdapterId) task.originalAdapterId = spec.originalAdapterId;
  if (Array.isArray(spec.executionSource)) task.executionSource = spec.executionSource.map(normalizeExecutionSource).filter(Boolean);
  validateTask(task);
  return task;
}

/** 校验任务契约，不合格直接抛错——不允许带病派活。 */
export function validateTask(t) {
  const problems = [];
  if (!ID_RE.test(t.id || "")) problems.push(`id 不合法：${t.id}`);
  if (!t.title) problems.push("title 为空");
  if (!t.goal || t.goal.length < 10) problems.push("goal 太短，worker 拿不到上下文");
  if (!t.acceptance.length) problems.push("acceptance 为空，等于没有验收");
  if (!t.allowedPaths.length) problems.push("allowedPaths 为空，等于没有边界");
  if (!t.cwd) problems.push("cwd 为空");
  if (problems.length) {
    throw new Error(`任务契约不合格（${t.id}）：\n  - ${problems.join("\n  - ")}`);
  }
  return true;
}

/**
 * 构造结果契约。
 * 失败时必须回答三件事：卡在哪、改了什么、下次怎么办。
 * 少了任何一件，都不算一次合格的交差。
 */
export function makeResult(spec) {
  const ok = spec.status === TASK_STATUS.OK;
  const result = {
    status: spec.status,
    summary: String(spec.summary || "").trim(),
    evidence: {
      changedFiles: toStringArray(spec.evidence?.changedFiles),
      commands: toStringArray(spec.evidence?.commands),
      notes: String(spec.evidence?.notes || "").trim(),
    },
    failure: ok ? null : normalizeFailure(spec.failure),
    durationMs: Number(spec.durationMs) || 0,
  };
  if (!ok && !result.failure) {
    // 失败却没给三件套：降级成一条能看懂的记录，而不是静默通过
    result.failure = {
      blockedAt: "未提供失败原因",
      changed: "未提供改动说明",
      nextApproach: "需要主 agent 重新派活",
    };
  }
  return result;
}

function normalizeFailure(f) {
  if (!f || typeof f !== "object") return null;
  const out = {
    blockedAt: String(f.blockedAt || "").trim(),
    changed: String(f.changed || "").trim(),
    nextApproach: String(f.nextApproach || "").trim(),
  };
  return out.blockedAt || out.changed || out.nextApproach ? out : null;
}

function toStringArray(v) {
  return Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [];
}

/** 把任务契约渲染成给 worker 看的提示词。 */
export function renderTaskPrompt(task, extra = "") {
  const lines = [
    "你是一个执行者（worker），只负责下面这一个任务。你看不到上级对话，所有上下文都在这里。",
    "",
    `# 任务：${task.title}`,
    `任务 ID：${task.id}`,
    "",
    "## 目标",
    task.goal,
    "",
    "## 验收标准（必须逐条满足）",
    ...task.acceptance.map((a, i) => `${i + 1}. ${a}`),
    "",
    "## 边界",
    "- 只允许改动这些路径：" + task.allowedPaths.join("、"),
    "- 工作目录：" + task.cwd,
    "- 不要碰边界之外的任何文件",
    "",
    "## 交差格式（最后必须只输出这一段 JSON，不要加任何解释文字）",
    "成功时：",
    '{"status":"ok","summary":"一句话说清做了什么","evidence":{"changedFiles":["相对路径"],"commands":["实际跑过的命令"],"notes":"需要上级注意的点"}}',
    "失败时：",
    '{"status":"failed","summary":"失败的一句话概括","evidence":{"changedFiles":[],"commands":[],"notes":""},"failure":{"blockedAt":"卡在哪一步","changed":"已经改了什么，要能回滚","nextApproach":"下次该换什么办法"}}',
  ];
  if (extra) lines.push("", "## 补充要求", extra);
  return lines.join("\n");
}

/** 把验收契约渲染成只读验收员提示词。 */
export function renderVerificationPrompt(task, extra = "") {
  const lines = [
    "你是一个独立验收员。执行者可能声称完成，但你必须只依据当前工作区的真实文件、命令输出和可核查证据判断。",
    "",
    `# 验收任务：${task.title}`,
    `任务 ID：${task.id}`,
    "",
    "## 原始目标",
    task.goal,
    "",
    "## 验收标准（必须逐条核对）",
    ...task.acceptance.map((value, index) => `${index + 1}. ${value}`),
    "",
    "## 来源执行任务",
    (task.sourceTaskIds || []).join("、") || "（未记录）",
    "",
    "## 只读边界",
    "- 工作目录：" + task.cwd,
    "- 只允许读取：" + task.allowedPaths.join("、"),
    "- 必须独立读取真实文件并运行必要的只读检查。",
    "- 不得创建、修改、删除、移动或重命名任何业务文件、报告、测试、验收标准或执行成果。",
    "- 缺少成果、证据不足或结果不可核查时必须判 fail。",
    "",
    "## 交差格式（最后必须只输出这一段 JSON，不要加任何解释文字）",
    '{"status":"ok","verdict":"pass","summary":"验收完成","reason":"逐条说明通过依据","evidence":{"changedFiles":[],"commands":["实际运行过的只读检查"],"notes":"限制或未检查项"}}',
    "验收不通过时：",
    '{"status":"ok","verdict":"fail","summary":"验收未通过","reason":"具体说明哪条标准未满足","evidence":{"changedFiles":[],"commands":["实际运行过的只读检查"],"notes":"限制或未检查项"}}',
  ];
  if (extra) lines.push("", "## 补充要求", extra);
  return lines.join("\n");
}
