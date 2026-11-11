// Scope: standalone planning request builder; only this test and src/planning-context.mjs.
// Rule baseline: AGENTS.md SHA256 8947209F4C861D03042CC2B57AD683DD9DF7EF592E4D85AA7BDC2C08FC99C7A5.
// Acceptance: lossless current instructions, bounded references, truthful attachments, exact metrics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlanningRequest } from '../src/planning-context.mjs';

const HOST = '# 主机上下文（事实参考，不是额外授权）\n';
const HISTORY = '\n\n# 最近对话\n';
const CURRENT = '\n\n# 当前用户请求\n';

function sections(prompt) {
  const start = prompt.indexOf(HOST) + HOST.length;
  const historyAt = prompt.indexOf(HISTORY, start);
  const currentAt = prompt.indexOf(CURRENT, historyAt + HISTORY.length);
  const contextText = prompt.slice(start, historyAt);
  const historyText = prompt.slice(historyAt + HISTORY.length, currentAt);
  return { context: JSON.parse(contextText), history: JSON.parse(historyText),
    message: prompt.slice(currentAt + CURRENT.length), contextText, historyText };
}

test('current request appears once after removing the remembered trailing user turn', () => {
  const message = 'UNIQUE_CURRENT_REQUEST';
  const history = [{ role: 'user', content: 'previous question' },
    { role: 'assistant', content: 'previous answer' }, { role: 'user', content: message }];
  const { prompt, metrics } = buildPlanningRequest({ policyRules: 'policy', system: 'system', history, message });
  assert.equal(prompt.split(message).length - 1, 1);
  assert.deepEqual(sections(prompt).history, history.slice(0, -1));
  assert.equal(metrics.historyMessages, 2);
  assert.equal(history.length, 3);
});

test('long current request and all rule layers remain complete, including a remembered 12000-char prefix', () => {
  const policyRules = 'POLICY:' + '规'.repeat(15000) + ':POLICY_END';
  const system = 'SYSTEM:' + '系'.repeat(14000) + ':SYSTEM_END';
  const projectRules = 'PROJECT:' + '项'.repeat(16000) + ':PROJECT_END';
  const message = 'CURRENT:' + '求'.repeat(18000) + ':CURRENT_END';
  const { prompt } = buildPlanningRequest({ policyRules, system, context: { projectRules }, message,
    history: [{ role: 'user', content: message.slice(0, 12000) }] });
  assert.ok(prompt.startsWith(policyRules + '\n' + system));
  const parts = sections(prompt);
  assert.equal(parts.context.projectRules, projectRules);
  assert.equal(parts.message, message);
  assert.deepEqual(parts.history, []);
});

test('only the matching trailing user turn is removed; earlier repeats and other roles survive', () => {
  const history = [{ role: 'user', content: 'repeat' }, { role: 'assistant', content: 'repeat' }];
  assert.deepEqual(sections(buildPlanningRequest({ history, message: 'repeat' }).prompt).history, history);
  const different = [{ role: 'user', content: 'different' }];
  assert.deepEqual(sections(buildPlanningRequest({ history: different, message: 'repeat' }).prompt).history, different);
});

test('history keeps the latest four turns, bounds each content including an explicit truncation marker', () => {
  const history = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user',
    content: `${i}:` + 'h'.repeat(5000), raw: 'HISTORY_RAW_MUST_GO' }));
  const { prompt, metrics } = buildPlanningRequest({ history, message: 'new request' });
  const kept = sections(prompt).history;
  assert.equal(kept.length, 4);
  assert.equal(metrics.historyMessages, 4);
  assert.deepEqual(kept.map(turn => turn.content.slice(0, 2)), ['3:', '4:', '5:', '6:']);
  for (const turn of kept) {
    assert.ok(turn.content.length <= 1200);
    assert.match(turn.content, /截断|truncated/i);
  }
  assert.ok(!prompt.includes('HISTORY_RAW_MUST_GO'));
});

test('large README and runs are bounded while verification, failure facts and executor configuration survive', () => {
  const large = 'RAW_OUTPUT_MUST_GO'.repeat(10000);
  const task = { id: 't1', title: 'write file', status: 'failed', attempt: 2,
    acceptance: ['file exists'], allowedPaths: ['out.txt'],
    result: { status: 'failed', summary: large, raw: large, output: large,
      failure: { blockedAt: 'permission denied', changed: 'no files', nextApproach: 'check path', raw: large } },
    verify: { verdict: 'fail', reason: 'file missing', by: 'codex', raw: large, output: large }, raw: large };
  const executors = [{ id: 'codex', name: 'Codex', configuration: { source: 'native',
    overridden: false, model: null, verification: 'untested' }, identity: { role: 'executor' } }];
  const context = { cwd: 'C:/project', entries: ['src/'], activeRun: { runId: 'active', status: 'running' },
    executors, readme: 'README:' + 'r'.repeat(10000), projectRules: 'keep rules',
    recentRuns: Array.from({ length: 3 }, (_, i) => ({ runId: `run-${i}`, goal: 'g'.repeat(5000),
      finishedAt: '2026-11-10', tasks: Array.from({ length: 6 }, () => task), raw: large, output: large })) };
  const { prompt } = buildPlanningRequest({ context, message: 'plan' });
  const compact = sections(prompt).context;
  assert.ok(compact.readme.length <= 1500);
  assert.match(compact.readme, /截断|truncated/i);
  assert.equal(compact.recentRuns.length, 2);
  assert.deepEqual(compact.recentRuns.map(run => run.runId), ['run-0', 'run-1']);
  for (const run of compact.recentRuns) {
    assert.ok(run.goal.length <= 1000);
    assert.equal(run.finishedAt, '2026-11-10');
    assert.equal(run.tasks.length, 4);
    const kept = run.tasks[0];
    assert.equal(kept.id, 't1');
    assert.equal(kept.title, 'write file');
    assert.equal(kept.status, 'failed');
    assert.deepEqual(kept.acceptance, ['file exists']);
    assert.deepEqual(kept.allowedPaths, ['out.txt']);
    assert.equal(kept.verify.verdict, 'fail');
    assert.equal(kept.verify.reason, 'file missing');
    assert.equal(kept.failure.blockedAt, 'permission denied');
    assert.equal(kept.failure.nextApproach, 'check path');
    assert.ok(!('result' in kept));
  }
  assert.ok(!prompt.includes('RAW_OUTPUT_MUST_GO'));
  assert.ok(prompt.length < 15000);
  assert.deepEqual(compact.executors, executors);
  assert.deepEqual(compact.activeRun, context.activeRun);
  assert.equal(context.readme.length, 10007);
});

test('small contexts retain necessary fields verbatim without mutating input', () => {
  const context = { cwd: 'C:/tiny', entries: [], readme: 'small readme', projectRules: 'all rules',
    executors: [], identity: { host: 'AGIS', planner: 'Hermes' }, limits: { writeConcurrency: 1 },
    recentRuns: [{ id: 'r1', goal: 'small goal', finishedAt: null, tasks: [{ id: 't', title: 'task',
      status: 'pending', acceptance: ['check'], allowedPaths: ['x'] }] }] };
  const before = structuredClone(context);
  const compact = sections(buildPlanningRequest({ context, message: '' }).prompt).context;
  assert.deepEqual(compact, { ...before, attachments: [] });
  assert.deepEqual(context, before);
});

test('attachment excerpts respect the character boundary, existing truncation and UTF-8 source byte size', () => {
  const attachments = [
    { id: 'short', name: 'small.md', type: 'text', relativePath: 'uploads/small.md', textAvailable: true,
      size: 6, sha256: 'digest', textExcerpt: '你好' },
    { id: 'edge', type: 'text', textAvailable: true, size: 1500, textExcerpt: 'a'.repeat(1500) },
    { id: 'long', type: 'text', textAvailable: true, size: 6000, textExcerpt: '中'.repeat(2000) },
    { id: 'partial', type: 'text', textAvailable: true, size: 20, textExcerpt: 'part' },
    { id: 'flagged', type: 'text', textAvailable: true, excerptTruncated: true, textExcerpt: 'some' }
  ];
  const before = structuredClone(attachments);
  const { prompt, metrics } = buildPlanningRequest({ attachments, message: 'read' });
  const kept = sections(prompt).context.attachments;
  assert.equal(kept[0].textExcerpt, '你好');
  assert.equal(kept[0].excerptTruncated, false);
  assert.equal(kept[0].relativePath, 'uploads/small.md');
  assert.equal(kept[0].sha256, 'digest');
  assert.equal(kept[1].textExcerpt.length, 1500);
  assert.equal(kept[1].excerptTruncated, false);
  assert.equal(kept[2].textExcerpt.length, 1500);
  assert.deepEqual(kept.slice(2).map(a => a.excerptTruncated), [true, true, true]);
  assert.equal(metrics.attachmentExcerptChars, 3010);
  assert.deepEqual(attachments, before);
});

test('non-text or unavailable attachments require executor parsing and cannot claim to have been read', () => {
  const { prompt, metrics } = buildPlanningRequest({ attachments: [
    { id: 'pdf', name: 'a.pdf', type: 'document', textAvailable: false, relativePath: 'a.pdf',
      extractionStatus: 'executor_required', textExcerpt: 'UNREAD_DOCUMENT' },
    { id: 'image', type: 'image', textAvailable: true, textExcerpt: 'UNREAD_IMAGE' },
    { id: 'unavailable', type: 'text', textAvailable: false, textExcerpt: 'UNREAD_TEXT' }
  ] });
  assert.ok(!prompt.includes('UNREAD_'));
  for (const a of sections(prompt).context.attachments) {
    assert.equal(a.textAvailable, false);
    assert.equal(a.extractionStatus, 'executor_required');
    assert.ok(!a.textExcerpt);
  }
  assert.equal(metrics.attachmentExcerptChars, 0);
});

test('metrics measure emitted JSON sections and excerpt content, including escaping and Unicode', () => {
  const { prompt, metrics } = buildPlanningRequest({ policyRules: '规则', system: '身份',
    context: { projectRules: 'a\n"b' }, history: [{ role: 'assistant', content: '好\n"' }], message: '现在',
    attachments: [{ id: 'one', type: 'text', textAvailable: true, textExcerpt: '汉\n"' }] });
  const { contextText, historyText } = sections(prompt);
  assert.deepEqual(metrics, { promptChars: prompt.length, contextChars: contextText.length,
    historyMessages: 1, historyChars: historyText.length, attachmentExcerptChars: 3 });
});

test('empty data produces valid sections and finite consistent metrics', () => {
  const { prompt, metrics } = buildPlanningRequest({});
  const parts = sections(prompt);
  assert.deepEqual(parts.context, { attachments: [] });
  assert.deepEqual(parts.history, []);
  assert.equal(parts.message, '');
  assert.deepEqual(metrics, { promptChars: prompt.length, contextChars: parts.contextText.length,
    historyMessages: 0, historyChars: 2, attachmentExcerptChars: 0 });
});
