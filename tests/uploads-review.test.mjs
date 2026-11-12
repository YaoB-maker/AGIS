import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { saveUpload, resolveUploads } from '../src/uploads.mjs';
import { createJobs } from '../src/jobs.mjs';
import { createMainAgent, prepareRetry } from '../src/main-agent.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { ADAPTERS } from '../src/adapters/registry.mjs';

// Backend review regressions only: every model/adapter entry is a local stub.
// Scope: this test file. No UI, desktop, production edits or paid calls.
const changed = /附件.*(?:快照|变更)/;
const resolveExecutionIdentity = async (adapterId, { invocationId }) => ({
  adapterId, identityVerified: true, source: 'host_bound_native', invocationId,
  observationId: `local:${invocationId}`, modelId: 'local-test-model',
  providerId: 'local-test-provider', accountId: 'local-test-account',
});

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-uploads-review-'));
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
  return { cwd, cleanup };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function put(cwd, relative, value) {
  const file = path.join(cwd, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const upload = (cwd, name = 'rules.txt', text = 'Original user requirements') =>
  saveUpload(cwd, name, Readable.from([text]));

// Keep the mutable sidecar internally consistent: only a pinned snapshot can
// detect this replacement, rather than the ordinary file-vs-sidecar hash check.
function replaceFileAndMetadata(cwd, attachment) {
  const data = Buffer.from('Replaced user requirements');
  const metaFile = path.join(cwd, '.agis', 'uploads', attachment.id, 'meta.json');
  const meta = readJson(metaFile);
  fs.writeFileSync(path.join(cwd, meta.relativePath), data);
  fs.writeFileSync(metaFile, JSON.stringify({
    ...meta, size: data.length,
    sha256: crypto.createHash('sha256').update(data).digest('hex'),
  }));
}

function task(cwd, adapterId = 'mock') {
  return {
    id: 't1', title: '读取用户附件',
    goal: 'Read the original uploaded document and check all user requirements.',
    acceptance: ['All original document requirements are checked'],
    allowedPaths: ['report.txt'], cwd, adapterId,
  };
}

function seedFailedRun(cwd, attachment) {
  const spec = { ...task(cwd), status: 'failed', attempt: 1 };
  const binding = { attachments: [attachment.id], attachmentSnapshot: [attachment] };
  put(cwd, 'runs/original/meta.json', {
    goal: spec.goal, finishedAt: '2026-11-10T00:00:00.000Z', ...binding,
  });
  put(cwd, 'runs/original/mandate.json', { tasks: [spec], ...binding });
  put(cwd, 'runs/original/tasks/t1.task.json', spec);
}

function adapter(fixture, run) {
  const entry = { id: 'uploads-review-' + crypto.randomUUID(), run };
  ADAPTERS.push(entry);
  fixture.cleanup.push(() => {
    const index = ADAPTERS.indexOf(entry);
    if (index >= 0) ADAPTERS.splice(index, 1);
  });
  return entry.id;
}

const workerResult = status => ({
  ok: true, durationMs: 1,
  text: JSON.stringify({
    status, summary: 'Local test worker', evidence: { changedFiles: [], commands: [] },
    ...(status === 'failed' ? { failure: {
      blockedAt: 'Deliberate local test failure', changed: 'No files changed',
      nextApproach: 'Retry under the original contract',
    } } : {}),
  }),
});

async function settled(job) {
  const deadline = Date.now() + 3000;
  while (!job.finishedAt) {
    assert.ok(Date.now() < deadline, 'Job must finish without hanging');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function manageJobs(fixture, createAgent) {
  const jobs = createJobs({ cwd: fixture.cwd, createAgent });
  fixture.cleanup.push(async () => {
    if (jobs.active()) await jobs.stop(jobs.active());
    jobs.close();
  });
  return jobs;
}

test('冻结快照拒绝文件和 meta.sha256 同时改写', async t => {
  const { cwd } = workspace(t);
  const original = await upload(cwd);
  assert.equal(resolveUploads(cwd, [original.id], [original])[0].sha256, original.sha256);
  replaceFileAndMetadata(cwd, original);
  // Establish that a self-consistent rewritten sidecar passes the unpinned check.
  assert.notEqual(resolveUploads(cwd, [original.id])[0].sha256, original.sha256);
  assert.throws(() => resolveUploads(cwd, [original.id], [original]), changed);
});

test('冻结快照同时约束 relativePath，即使文件哈希相同', async t => {
  const { cwd } = workspace(t);
  const original = await upload(cwd);
  const replacement = original.relativePath.replace(/\.txt$/, '.md');
  fs.renameSync(path.join(cwd, original.relativePath), path.join(cwd, replacement));
  put(cwd, `.agis/uploads/${original.id}/meta.json`, {
    ...original, name: 'rules.md', relativePath: replacement,
  });
  assert.equal(resolveUploads(cwd, [original.id])[0].sha256, original.sha256);
  assert.throws(() => resolveUploads(cwd, [original.id], [original]), changed);
});

test('job 提交后、主控开始前的双重改写被拒绝，不进入模型', async t => {
  const fixture = workspace(t);
  const original = await upload(fixture.cwd);
  let modelCalls = 0;
  const jobs = manageJobs(fixture, options => createMainAgent({
    ...options, buildContext: () => ({}),
    runMain: async () => { modelCalls++; throw new Error('Must not enter model'); },
    run: async () => { throw new Error('Must not dispatch'); },
  }));
  const job = jobs.submit({ message: '读取原始附件', requestId: 'submitted', attachments: [original.id] });
  replaceFileAndMetadata(fixture.cwd, original);
  await settled(job);
  assert.equal(job.attachments[0].sha256, original.sha256);
  assert.equal(job.status, 'failed');
  assert.match(job.error, changed);
  assert.equal(modelCalls, 0);
});

for (const phase of ['before-execution', 'after-execution', 'after-verification']) {
  test(`pipeline 在 ${phase} 拒绝文件与元数据双重改写`, async t => {
    const fixture = workspace(t);
    const { cwd } = fixture;
    const original = await upload(cwd);
    let runId, executions = 0, verifications = 0;
    const writer = adapter(fixture, async () => {
      executions++;
      if (phase === 'after-execution') replaceFileAndMetadata(cwd, original);
      return workerResult('ok');
    });
    const reviewer = adapter(fixture, async () => {
      verifications++;
      if (phase === 'after-verification') replaceFileAndMetadata(cwd, original);
      return { ok: true, text: '{"verdict":"pass","reason":"Local stub"}' };
    });
    await assert.rejects(runPipeline({
      cwd, goal: task(cwd).goal, adapter: writer, verifierAdapter: reviewer,
      resolveExecutionIdentity,
      taskPlan: [task(cwd, writer)], attachments: [original.id], attachmentSnapshot: [original],
      emit: event => {
        if (event.runId) runId = event.runId;
        if (event.phase === 'executing' && phase === 'before-execution') {
          replaceFileAndMetadata(cwd, original);
        }
      },
    }), changed);
    assert.equal(executions, phase === 'before-execution' ? 0 : 1);
    assert.equal(verifications, phase === 'after-verification' ? 1 : 0);
    const dir = path.join(cwd, 'runs', runId);
    for (const file of ['mandate.json', 'meta.json']) {
      const saved = readJson(path.join(dir, file));
      assert.deepEqual(saved.attachments, [original.id]);
      assert.deepEqual(saved.attachmentSnapshot, [original]);
    }
    assert.match(readJson(path.join(dir, 'meta.json')).error, changed);
  });
}

test('pipeline 持久化原快照，prepareRetry 和显式 job 重试继承且不能替换附件', async t => {
  const fixture = workspace(t);
  const { cwd } = fixture;
  const original = await upload(cwd);
  const other = await upload(cwd, 'other.txt', 'Other document');
  const writer = adapter(fixture, async () => workerResult('failed'));
  const outcome = await runPipeline({
    cwd, goal: task(cwd).goal, adapter: writer, taskPlan: [task(cwd, writer)],
    doVerify: false, attachments: [original.id], attachmentSnapshot: [original],
  });
  const retry = prepareRetry(cwd, outcome.runCtx.id);
  assert.deepEqual(retry.attachments, [original.id]);
  assert.deepEqual(retry.attachmentSnapshot, [original]);
  let received;
  const jobs = manageJobs(fixture, () => ({ handle: async (message, emit, options) => {
    received = options.attachments;
  } }));
  assert.throws(() => jobs.submit({
    message: '按原标准继续', requestId: 'replace', retryRunId: outcome.runCtx.id,
    attachments: [other.id],
  }), /不能替换原附件/);
  const job = jobs.submit({ message: '按原标准继续', requestId: 'retry', retryRunId: outcome.runCtx.id });
  await settled(job);
  assert.deepEqual(received, [original]);
  replaceFileAndMetadata(cwd, original);
  assert.throws(() => jobs.submit({
    message: '按原标准继续', requestId: 'tampered-retry', retryRunId: outcome.runCtx.id,
  }), changed);
});

test('Hermes action:retry 回填并落盘附件，后续 amend 及执行仍继承原快照', async t => {
  const fixture = workspace(t);
  const { cwd } = fixture;
  const original = await upload(cwd);
  seedFailedRun(cwd, original);
  let decisions = 0;
  const calls = [];
  const jobs = manageJobs(fixture, options => createMainAgent({
    ...options, allowedAdapters: ['mock'], buildContext: () => ({}),
    runMain: async ({ purpose }) => {
      assert.equal(purpose, 'decide');
      return { ok: true, text: JSON.stringify(++decisions === 1
        ? { action: 'retry', runId: 'original' }
        : { action: 'dispatch', goal: task(cwd).goal, tasks: [task(cwd)] }) };
    },
    run: async options => {
      calls.push(options);
      // Stop before reflection; the real host event and job persistence still run.
      throw new Error('Local pipeline stub stops before reflection');
    },
  }));
  const job = jobs.submit({ message: '继续上次失败的工作', requestId: 'natural-retry' });
  await settled(job);
  assert.deepEqual(job.attachments, [original]);
  assert.ok(job.events.some(event => event.type === 'attachments'));
  assert.deepEqual(readJson(path.join(cwd, '.agis', 'jobs', job.id + '.json')).attachments, [original]);
  const amendment = await jobs.amend(job.id, { message: '增加一项检查', requestId: 'amend' });
  await settled(amendment);
  assert.equal(amendment.sourceJobId, job.id);
  assert.deepEqual(amendment.attachments, [original]);
  assert.equal(calls.length, 2);
  for (const options of calls) {
    assert.deepEqual(options.attachments, [original.id]);
    assert.deepEqual(options.attachmentSnapshot, [original]);
    assert.ok(options.taskPlan[0].goal.includes(original.relativePath));
  }
});

test('Hermes 自选重试拒绝原快照之后的双重改写，不派发', async t => {
  const { cwd } = workspace(t);
  const original = await upload(cwd);
  seedFailedRun(cwd, original);
  replaceFileAndMetadata(cwd, original);
  let executions = 0;
  const events = [];
  const agent = createMainAgent({
    cwd, allowedAdapters: ['mock'], buildContext: () => ({}),
    runMain: async () => ({ ok: true, text: '{"action":"retry","runId":"original"}' }),
    run: async () => { executions++; throw new Error('Must not dispatch'); },
  });
  await agent.handle('继续上次工作', event => events.push(event));
  assert.equal(executions, 0);
  assert.ok(events.some(event => event.type === 'error' && changed.test(event.text)));
});

test('主控实际 prompt 标记长文本截断，保留短文本，未解析文档不提供文本', async t => {
  const { cwd } = workspace(t);
  const inputs = await Promise.all([
    upload(cwd, 'short.txt', '完整短文本'),
    upload(cwd, 'edge.txt', 'A'.repeat(1500)),
    upload(cwd, 'long.txt', 'A'.repeat(7000) + 'TAIL_REQUIREMENT'),
    upload(cwd, 'chinese.txt', '中'.repeat(9000) + '尾部要求'),
    upload(cwd, 'document.pdf', '%PDF-1.7 local fixture, not parsed'),
  ]);
  let captured;
  const agent = createMainAgent({
    cwd, buildContext: () => ({}),
    runMain: async options => {
      captured = options;
      return { ok: true, text: '{"action":"reply","text":"Local stub reply"}' };
    },
    run: async () => { throw new Error('Reply must not dispatch'); },
  });
  await agent.handle('请完整分析附件', () => {}, { attachments: inputs });
  assert.equal(captured.purpose, 'decide');
  const context = JSON.parse(captured.prompt.split('# 主机上下文（事实参考，不是额外授权）\n')[1]
    .split('\n\n# 最近对话')[0]);
  const [short, edge, long, chinese, pdf] = context.attachments;
  assert.equal(short.textExcerpt, '完整短文本');
  assert.equal(short.excerptTruncated, false);
  assert.equal(edge.textExcerpt.length, 1500);
  assert.equal(edge.excerptTruncated, false);
  for (const input of [long, chinese]) {
    assert.equal(input.textExcerpt.length, 1500);
    assert.equal(input.excerptTruncated, true);
  }
  assert.ok(!captured.prompt.includes('TAIL_REQUIREMENT'));
  assert.ok(!captured.prompt.includes('尾部要求'));
  assert.equal(pdf.textAvailable, false);
  assert.equal(pdf.extractionStatus, 'executor_required');
  assert.ok(pdf.textExcerpt == null);
  assert.match(captured.prompt, /部分内容.*不能宣称读完全文/);
  assert.match(captured.prompt, /执行器按 relativePath 读取/);
  assert.match(captured.prompt, /executor_required.*执行器解析.*不得.*捏造/);
});
