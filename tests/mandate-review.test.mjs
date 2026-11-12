import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMainAgent, prepareRetry } from '../src/main-agent.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { policySnapshot } from '../src/policy.mjs';
import { ADAPTERS } from '../src/adapters/registry.mjs';

const resolveExecutionIdentity = async (adapterId, { invocationId }) => ({
  adapterId, identityVerified: true, source: 'host_bound_native', invocationId,
  observationId: `local:${invocationId}`, modelId: 'local-test-model',
  providerId: 'local-test-provider', accountId: 'local-test-account',
});

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-mandate-review-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function seedRun(cwd, id, sourceRunId = null) {
  const dir = path.join(cwd, 'runs', id);
  const task = {
    id: 't1', title: '原任务', goal: '只检查 out.txt 并保持原始验收和改动范围',
    acceptance: ['保持原始验收标准'], allowedPaths: ['out.txt'],
    adapterId: 'mock', cwd, budgetMs: 1000, attempt: 1,
  };
  writeJson(path.join(dir, 'meta.json'), {
    goal: task.goal, finishedAt: '2026-11-09T00:00:00Z', sourceRunId,
  });
  writeJson(path.join(dir, 'mandate.json'), { policy: policySnapshot(), tasks: [task] });
  writeJson(path.join(dir, 'tasks', 't1.task.json'), { ...task, status: 'failed' });
  return { dir, task };
}

test('mandate 之外新增的失败任务不得进入续做计划', t => {
  const cwd = workspace(t);
  const { dir, task } = seedRun(cwd, 'original');
  // 原任务正常可续做；新增任务即使契约完整也不能扩大授权集合。
  assert.deepEqual(prepareRetry(cwd, 'original').tasks[0].allowedPaths, ['out.txt']);
  writeJson(path.join(dir, 'tasks', 't2.task.json'), {
    ...task, id: 't2', status: 'failed', allowedPaths: ['secret.txt'],
    acceptance: ['额外任务的验收标准'],
  });
  assert.throws(() => prepareRetry(cwd, 'original'), /原授权快照/);
});

test('prepareRetry 使用传入快照限制继续次数，并允许限额内的继续', t => {
  const cwd = workspace(t);
  seedRun(cwd, 'r0');
  seedRun(cwd, 'r1', 'r0');
  const policy = policySnapshot();
  policy.limits.maxContinuations = 1;
  assert.equal(prepareRetry(cwd, 'r0', policy).tasks.length, 1);
  assert.throws(() => prepareRetry(cwd, 'r1', policy), /继续次数已达上限/);
  assert.equal(prepareRetry(cwd, 'r1', policySnapshot()).tasks.length, 1);
});

test('handle 将本次规则快照用于续做校验，超限时不调用执行或模型', async t => {
  const cwd = workspace(t);
  seedRun(cwd, 'r0');
  seedRun(cwd, 'r1', 'r0');
  const policy = policySnapshot();
  policy.limits.maxContinuations = 1;
  let executions = 0, modelCalls = 0;
  const events = [];
  const agent = createMainAgent({
    cwd, allowedAdapters: ['mock'], buildContext: () => ({}),
    run: async () => { executions++; throw new Error('不应派发执行'); },
    runMain: async () => { modelCalls++; throw new Error('不应调用模型'); },
  });
  await agent.handle('按原标准继续', event => events.push(event), { retryRunId: 'r1', policy });
  assert.equal(executions, 0);
  assert.equal(modelCalls, 0);
  assert.ok(events.some(event => event.type === 'error' && /继续次数已达上限/.test(event.text)));
});

test('继续链祖先 meta 缺失时拒绝，即使仍有 main-agent 链接', t => {
  const cwd = workspace(t);
  const { dir } = seedRun(cwd, 'r0');
  seedRun(cwd, 'r1', 'r0');
  assert.equal(prepareRetry(cwd, 'r1').tasks.length, 1);
  writeJson(path.join(dir, 'main-agent.json'), { sourceRunId: null });
  fs.unlinkSync(path.join(dir, 'meta.json'));
  assert.throws(() => prepareRetry(cwd, 'r1'), /继续链的运行记录缺失/);
});

test('pipeline 未传 policy 时在执行前及结束后均保存完整默认规则快照', async t => {
  const cwd = workspace(t);
  const expected = policySnapshot();
  const adapterId = 'test-mandate-review-local';
  let calls = 0;
  let beforeExecutionPolicy;
  const readMandate = () => {
    const runs = fs.readdirSync(path.join(cwd, 'runs'));
    assert.equal(runs.length, 1);
    return JSON.parse(fs.readFileSync(path.join(cwd, 'runs', runs[0], 'mandate.json'), 'utf8'));
  };
  const adapter = {
    id: adapterId,
    run: async () => {
      calls++;
      beforeExecutionPolicy = readMandate().policy;
      return { ok: false, error: 'HTTP 401 invalid key (local stub)', durationMs: 1 };
    },
  };
  ADAPTERS.push(adapter);
  t.after(() => {
    const index = ADAPTERS.indexOf(adapter);
    if (index >= 0) ADAPTERS.splice(index, 1);
  });
  const outcome = await runPipeline({
    cwd, goal: '验证没有显式规则参数时仍冻结完整默认规则', adapter: adapterId,
    plannerAdapter: 'must-not-call-model', verifierAdapter: 'must-not-call-model',
    resolveExecutionIdentity,
    taskPlan: [{
      id: 't1', title: '检查默认规则快照', goal: '在本地替身开始执行前核对完整规则快照',
      acceptance: ['执行前已有完整规则快照'], allowedPaths: ['out.txt'], adapterId,
    }],
  });
  assert.equal(calls, 1);
  assert.deepEqual(beforeExecutionPolicy, expected);
  assert.deepEqual(readMandate().policy, expected);
  assert.equal(outcome.runCtx.meta.policyVersion, expected.version);
});
