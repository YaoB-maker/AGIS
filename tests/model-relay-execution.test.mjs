import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS } from '../src/adapters/registry.mjs';
import { defaultRoutingConfig } from '../src/model-routing.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { makeRelayTask, taskBaseId } from '../src/retry.mjs';
import { makeTask } from '../src/contract.mjs';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-relay-exec-'));
  const ids = [];
  t.after(() => {
    for (const id of ids) {
      const index = ADAPTERS.findIndex(adapter => adapter.id === id);
      if (index >= 0) ADAPTERS.splice(index, 1);
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return {
    cwd,
    add(id, run) {
      ids.push(id);
      ADAPTERS.push({ id, run });
      return id;
    },
  };
}

function adapterCandidate(adapterId, overrides = {}) {
  return {
    candidateId: `adapter:${adapterId}`,
    adapterId,
    providerId: adapterId,
    accountId: `account-${adapterId}`,
    modelId: `native-${adapterId}`,
    health: 'ready',
    funding: 'credits',
    remaining: 10,
    unit: 'credits',
    roleCapabilities: ['execute'],
    identityVerified: true,
    ...overrides,
  };
}

const spec = {
  id: 't1',
  title: '写受控文件',
  goal: '在允许范围内写一个可独立验证的 out.txt 文件。',
  acceptance: ['out.txt contains ok'],
  allowedPaths: ['out.txt'],
};

test('执行器余额失败后接力给另一执行器并保留原范围、验收和已写文件', async t => {
  const f = fixture(t);
  const writerA = f.add('relay-writer-a', async () => {
    fs.writeFileSync(path.join(f.cwd, 'out.txt'), 'partial\n');
    return { ok: false, text: '', error: 'HTTP 402 Insufficient Balance', durationMs: 1 };
  });
  const writerB = f.add('relay-writer-b', async () => {
    assert.equal(fs.readFileSync(path.join(f.cwd, 'out.txt'), 'utf8'), 'partial\n');
    fs.writeFileSync(path.join(f.cwd, 'out.txt'), 'ok\n');
    return {
      ok: true,
      text: JSON.stringify({
        status: 'ok',
        summary: '在保留现有改动的基础上完成文件',
        evidence: { changedFiles: ['out.txt'], commands: [] },
      }),
      durationMs: 1,
    };
  });
  const reviewer = f.add('relay-review', async () => {
    assert.equal(fs.readFileSync(path.join(f.cwd, 'out.txt'), 'utf8'), 'ok\n');
    return { ok: true, text: '{"verdict":"pass","reason":"文件内容为 ok"}', durationMs: 1 };
  });
  const result = await runPipeline({
    goal: '写一个受控文件并验收',
    cwd: f.cwd,
    concurrency: 1,
    taskPlan: [{ ...spec, adapterId: writerA }],
    verifierAdapter: reviewer,
    routingConfig: { ...defaultRoutingConfig(), allowUnverifiedIdentity: true },
    modelInventory: async () => ({
      candidates: [
        adapterCandidate(writerA),
        adapterCandidate(writerB, { remaining: 9 }),
        adapterCandidate(reviewer, {
          candidateId: 'verifier:relay-review',
          roleCapabilities: ['verify'],
          modelId: 'review-model',
          accountId: 'review-account',
        }),
      ],
    }),
  });
  const relay = result.tasks.find(task => task.id === 't1-relay1');
  assert.ok(relay);
  assert.equal(relay.adapterId, writerB);
  assert.equal(relay.relayOf, 't1');
  assert.equal(relay.relayRole, 'execute');
  assert.equal(relay.originalAdapterId, writerA);
  assert.deepEqual(relay.allowedPaths, ['out.txt']);
  assert.deepEqual(relay.acceptance, ['out.txt contains ok']);
  assert.match(relay.goal, /out\.txt/);
  assert.equal(relay.status, 'ok', JSON.stringify(result.verdicts.get(relay.id)));
  assert.equal(result.verdicts.get(relay.id).verdict, 'pass');
  assert.match(result.summary, /全部做完/);
  const relays = JSON.parse(fs.readFileSync(path.join(result.runCtx.dir, 'routing', 'relays.json'), 'utf8'));
  assert.equal(relays[0].decision, 'selected');
  assert.equal(relays[0].fromAdapterId, writerA);
  assert.equal(relays[0].toAdapterId, writerB);
  const initial = JSON.parse(fs.readFileSync(path.join(result.runCtx.dir, 'routing', 'initial.json'), 'utf8'));
  assert.equal(initial.config.maxHopsPerRole, 1);
});

test('余额失败前出现未知越界改动时停止自动接力并保留现场', async t => {
  const f = fixture(t);
  const writer = f.add('relay-unknown-writer', async () => {
    fs.writeFileSync(path.join(f.cwd, 'out.txt'), 'in-scope\n');
    fs.writeFileSync(path.join(f.cwd, 'outside.txt'), 'must remain\n');
    return { ok: false, text: '', error: 'HTTP 402 Insufficient Balance', durationMs: 1 };
  });
  const reviewer = f.add('relay-unknown-review', async () => ({ ok: true, text: '{"verdict":"pass"}' }));
  let inventoryCalls = 0;
  const result = await runPipeline({
    goal: '验证未知改动会阻止执行接力',
    cwd: f.cwd,
    concurrency: 1,
    doVerify: false,
    taskPlan: [{ ...spec, adapterId: writer }],
    verifierAdapter: reviewer,
    routingConfig: defaultRoutingConfig(),
    modelInventory: async () => {
      inventoryCalls++;
      return { candidates: [adapterCandidate('relay-should-not-run')] };
    },
  });
  assert.equal(result.tasks.some(task => task.relayOf === 't1'), false);
  assert.equal(inventoryCalls, 0);
  assert.match(JSON.stringify(result), /未知改动|越界/);
  assert.equal(fs.readFileSync(path.join(f.cwd, 'outside.txt'), 'utf8'), 'must remain\n');
  const relays = JSON.parse(fs.readFileSync(path.join(result.runCtx.dir, 'routing', 'relays.json'), 'utf8'));
  assert.equal(relays[0].decision, 'stopped');
  assert.match(relays[0].reason, /未知改动|越界/);
});

test('认证失败和不安全执行状态不会读取模型库存', async t => {
  const f = fixture(t);
  let inventoryCalls = 0;
  for (const [id, error] of [
    ['relay-auth-writer', 'HTTP 401 invalid key'],
    ['relay-timeout-writer', 'HTTP 402 Insufficient Balance'],
  ]) {
    const writer = f.add(id, async () => ({
      ok: false,
      error,
      timedOut: id.includes('timeout'),
      text: '',
      durationMs: 1,
    }));
    const reviewer = f.add(`${id}-review`, async () => ({ ok: true, text: '{"verdict":"pass"}' }));
    await runPipeline({
      goal: '验证不安全的余额失败不会被接力',
      cwd: f.cwd,
      concurrency: 1,
    doVerify: false,
      taskPlan: [{ ...spec, id: id.replaceAll('-', '_'), adapterId: writer }],
      verifierAdapter: reviewer,
      routingConfig: defaultRoutingConfig(),
      modelInventory: async () => {
        inventoryCalls++;
        return { candidates: [adapterCandidate('relay-forbidden')] };
      },
    });
  }
  assert.equal(inventoryCalls, 0);
});

test('执行器通用错误中的 stdout 余额诊断仍能触发接力', async t => {
  const f = fixture(t);
  const writerA = f.add('relay-notes-writer-a', async () => ({
    ok: false,
    text: 'billing response: insufficient credits',
    error: '执行器退出码 1',
    durationMs: 1,
  }));
  const writerB = f.add('relay-notes-writer-b', async () => {
    fs.writeFileSync(path.join(f.cwd, 'out.txt'), 'ok\n');
    return {
      ok: true,
      text: JSON.stringify({
        status: 'ok',
        summary: '接力完成',
        evidence: { changedFiles: ['out.txt'], commands: [] },
      }),
      durationMs: 1,
    };
  });
  const result = await runPipeline({
    goal: '验证标准输出中的余额错误可以安全接力',
    cwd: f.cwd,
    concurrency: 1,
    doVerify: false,
    taskPlan: [{ ...spec, adapterId: writerA }],
    routingConfig: { ...defaultRoutingConfig(), allowUnverifiedIdentity: true },
    modelInventory: async () => ({
      candidates: [adapterCandidate(writerB)],
    }),
  });
  assert.ok(result.tasks.some(task => task.id === 't1-relay1' && task.status === 'ok'));
});

test('边界快照不完整时即使余额失败也不会读取候选或自动接力', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, 'real'));
  fs.symlinkSync(path.join(f.cwd, 'real'), path.join(f.cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const writer = f.add('relay-incomplete-writer', async () => ({
    ok: false,
    text: '',
    error: 'HTTP 402 Insufficient Balance',
    durationMs: 1,
  }));
  let inventoryCalls = 0;
  const result = await runPipeline({
    goal: '验证不完整边界快照不能触发接力',
    cwd: f.cwd,
    concurrency: 1,
    doVerify: false,
    taskPlan: [{ ...spec, adapterId: writer }],
    routingConfig: defaultRoutingConfig(),
    modelInventory: async () => {
      inventoryCalls++;
      return { candidates: [adapterCandidate('relay-must-not-run')] };
    },
  });
  const original = result.results.get('t1')?.result;
  assert.equal(inventoryCalls, 0);
  assert.equal(result.tasks.some(task => task.relayOf === 't1'), false);
  assert.equal(original.evidence.boundaryChecked, false);
  assert.match(original.evidence.notes, /快照不完整|符号链接/);
});

test('接力任务保留来源并统一识别重试和接力后缀', () => {
  const task = makeTask({
    ...spec,
    cwd: process.cwd(),
    adapterId: 'writer-a',
  });
  const relay = makeRelayTask({
    task,
    result: {
      evidence: { observedChanges: ['out.txt'] },
      failure: { blockedAt: 'HTTP 402 Insufficient Balance' },
    },
    candidate: adapterCandidate('writer-b'),
  });
  assert.equal(relay.id, 't1-relay1');
  assert.equal(relay.executionSource.at(-1).adapterId, 'writer-b');
  assert.equal(relay.executionSource.at(0).adapterId, 'writer-a');
  assert.equal(taskBaseId('t1-relay1'), 't1');
  assert.equal(taskBaseId('t1-relay1-r1'), 't1');
  assert.equal(taskBaseId('t1-r2'), 't1');
});
