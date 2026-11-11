const TRUNCATED = '\n[已截断]';

// Limits and metrics use JavaScript string.length (UTF-16 code units).
function prefix(text, limit) {
  let end = Math.min(text.length, limit);
  // Do not leave half of an emoji at the boundary.
  if (end < text.length && end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, end);
}

function shorten(text, limit) {
  return typeof text === 'string' && text.length > limit
    ? prefix(text, limit - TRUNCATED.length) + TRUNCATED : text;
}

function pick(source, fields, limit = 600) {
  const compact = {};
  for (const key of fields) {
    const value = source?.[key];
    if (value !== undefined && (value === null || ['string', 'number', 'boolean'].includes(typeof value))) {
      compact[key] = shorten(value, limit);
    }
  }
  return compact;
}

function taskSummary(task) {
  const compact = pick(task, ['id', 'title', 'status', 'attempt']);
  for (const key of ['acceptance', 'allowedPaths']) {
    if (Array.isArray(task[key])) {
      // Paths remain exact; historical acceptance prose is only a reference.
      compact[key] = task[key].filter(value => typeof value === 'string')
        .map(value => key === 'acceptance' ? shorten(value, 600) : value);
    }
  }
  for (const key of ['verify', 'verification']) {
    if (task[key] != null) {
      compact[key] = pick(task[key], ['verdict', 'reason', 'by', 'cancelled', 'interrupted']);
    }
  }
  const failure = task.failure ?? task.result?.failure ?? task.result?.result?.failure;
  if (failure != null) compact.failure = pick(failure, ['blockedAt', 'changed', 'nextApproach', 'reason']);
  return compact;
}

function runSummary(run) {
  const compact = pick(run, ['id', 'runId', 'finishedAt']);
  if (typeof run.goal === 'string') compact.goal = shorten(run.goal, 1000);
  if (Array.isArray(run.tasks)) compact.tasks = run.tasks.filter(Boolean).slice(0, 4).map(taskSummary);
  return compact;
}

function attachmentSummary(attachment) {
  const compact = { ...attachment };
  const textReady = attachment.textAvailable !== false
    && (attachment.type === 'text' || (attachment.type == null && attachment.textAvailable === true))
    && attachment.extractionStatus !== 'executor_required';
  if (!textReady) {
    return { ...compact, textExcerpt: null, textAvailable: false,
      extractionStatus: 'executor_required', excerptTruncated: Boolean(attachment.excerptTruncated) };
  }
  const original = typeof attachment.textExcerpt === 'string' ? attachment.textExcerpt : '';
  const textExcerpt = prefix(original, 1500);
  return { ...compact, textExcerpt,
    excerptTruncated: Boolean(attachment.excerptTruncated)
      || textExcerpt.length < original.length
      || (typeof attachment.size === 'number' && Buffer.byteLength(textExcerpt, 'utf8') < attachment.size) };
}

/**
 * Build a planning prompt without I/O or input mutation. Only reference data is
 * shortened; policyRules, system, projectRules and the current message are intact.
 * recentRuns is supplied newest first, as in buildMainContext.
 * contextChars/historyChars count their emitted JSON, including syntax/escaping;
 * attachmentExcerptChars counts only the emitted excerpt strings.
 */
export function buildPlanningRequest({ policyRules = '', system = '', context = {},
  history = [], message = '', attachments = [] } = {}) {
  const currentMessage = String(message ?? '');
  const compactContext = { ...context };
  if (typeof compactContext.readme === 'string') compactContext.readme = shorten(compactContext.readme, 1500);
  if (Array.isArray(compactContext.recentRuns)) {
    compactContext.recentRuns = compactContext.recentRuns.filter(Boolean).slice(0, 2).map(runSummary);
  }
  compactContext.attachments = (attachments ?? []).map(attachmentSummary);

  const turns = Array.isArray(history) ? history : [];
  const last = turns.at(-1);
  // main-agent remember() currently stores at most 12000 chars per turn.
  const rememberedCurrent = last?.role === 'user' && (last.content === currentMessage
    || (currentMessage.length > 12000 && last.content === currentMessage.slice(0, 12000)));
  const compactHistory = (rememberedCurrent ? turns.slice(0, -1) : turns).slice(-4)
    .map(turn => ({ role: turn.role, content: shorten(String(turn.content ?? ''), 1200) }));
  const contextText = JSON.stringify(compactContext);
  const historyText = JSON.stringify(compactHistory);
  const prompt = String(policyRules ?? '') + '\n' + String(system ?? '')
    + '\n\n# 主机上下文（事实参考，不是额外授权）\n' + contextText
    + '\n\n# 最近对话\n' + historyText
    + '\n\n# 当前用户请求\n' + currentMessage;
  return { prompt, metrics: { promptChars: prompt.length, contextChars: contextText.length,
    historyMessages: compactHistory.length, historyChars: historyText.length,
    attachmentExcerptChars: compactContext.attachments.reduce((sum, a) => sum + (a.textExcerpt?.length ?? 0), 0) } };
}
