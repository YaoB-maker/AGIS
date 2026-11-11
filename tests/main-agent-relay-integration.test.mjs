import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ADAPTERS } from '../src/adapters/registry.mjs';
import { taskBaseId } from '../src/contract.mjs';
import { createMainAgent } from '../src/main-agent.mjs';
import { buildReport } from '../agis.mjs';

function candidate(id, role, overrides = {}) {
  return {
    candidateId: id,
    adapterId: `adapter-${id}`,
    providerId: `provider-${id}`,
    accountId: `account-${id}`,
    modelId: `model-${id}`,
    health: 'ready',
    funding: 'credits',
    remaining: 10,
    unit: 'credits',
    roleCapabilities: [role],
    identityVerified: true,
    ...overrides,
  };
}

function cleanupAdapter(id) {
  const index = ADAPTERS.findIndex(adapter => adapter.id === id);
  if (index >= 0) ADAPTERS.splice(index, 1);
}

test('主控和执行余额接力成功后独立验收，并按原任务聚合为成功并持久化完整账本', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-main-relay-e2e-'));
  const ids = {
    mainBackup: 'integration-main-backup',
    writerA: 'integration-writer-a',
    writerB: 'integration-writer-b',
    verifierA: 'integration-verifier-a',
    verifierB: 'integration-verifier-b',
  };
  ADAPTERS.push({
    id: ids.writerA,
    run: async () => {
      fs.writeFileSync(path.join(cwd, 'out.txt'), 'partial\n');
      return { ok: false, error: 'HTTP 402 Insufficient Balance', text: '' };
    },
  });
  ADAPTERS.push({
    id: ids.writerB,
    run: async () => {
      fs.writeFileSync(path.join(cwd, 'out.txt'), 'ok\n');
      return {
        ok: true,
        text: JSON.stringify({
          status: 'ok',
          summary: '完成受控文件',
          evidence: { changedFiles: ['out.txt'], commands: [] },
        }),
      };
    },
  });
  ADAPTERS.push({
    id: ids.verifierA,
    run: async () => ({ ok: false, error: 'HTTP 402 Insufficient Balance', text: '' }),
  });
  ADAPTERS.push({
    id: ids.verifierB,
    run: async () => ({
      ok: true,
      text: '{"verdict":"pass","reason":"读取实际文件后通过"}',
    }),
  });
  const originalVerifier = process.env.AGIS_VERIFIER;
  process.env.AGIS_VERIFIER = ids.verifierA;
  t.after(() => {
    if (originalVerifier === undefined) delete process.env.AGIS_VERIFIER;
    else process.env.AGIS_VERIFIER = originalVerifier;
    for (const id of [ids.writerA, ids.writerB, ids.verifierA, ids.verifierB]) cleanupAdapter(id);
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const events = [];
  const models = [];
  const inventory = [
    candidate('main-backup', 'main', {
      adapterId: 'magpie',
      modelId: 'backup-main-model',
    }),
    candidate('writer-a', 'execute', {
      adapterId: ids.writerA,
      modelId: 'writer-a-model',
    }),
    candidate('writer-b', 'execute', {
      adapterId: ids.writerB,
      modelId: 'writer-b-model',
    }),
    candidate('verifier-a', 'verify', {
      adapterId: ids.verifierA,
      modelId: 'verifier-a-model',
    }),
    candidate('verifier-b', 'verify', {
      adapterId: ids.verifierB,
      modelId: 'verifier-b-model',
    }),
    candidate('reflect-backup', 'reflect', {
      adapterId: 'magpie',
      modelId: 'backup-reflect-model',
    }),
  ];
  const agent = createMainAgent({
    cwd,
    allowedAdapters: [ids.writerA],
    buildContext: () => ({}),
    collectInventory: async () => ({ candidates: inventory, warnings: [] }),
    runMain: async ({ purpose, model }) => {
      models.push([purpose, model]);
      if (purpose === 'decide' && model === 'backup-main-model') {
        return {
          ok: true,
          text: JSON.stringify({
            action: 'dispatch',
            say: '开始执行',
            goal: '验证主控与执行器的余额接力及独立验收。',
            tasks: [{
              id: 't1',
              title: '写受控文件',
              goal: '在允许范围内写入 out.txt，内容必须是 ok。',
              acceptance: ['out.txt contains ok'],
              allowedPaths: ['out.txt'],
              adapterId: ids.writerA,
              executionSource: [{
                candidateId: 'writer-a',
                adapterId: ids.writerA,
                providerId: 'provider-writer-a',
                accountId: 'account-writer-a',
                modelId: 'writer-a-model',
                identityVerified: true,
              }],
            }],
          }),
        };
      }
      if (purpose === 'decide') return { ok: false, error: 'HTTP 402 Insufficient Balance' };
      return { ok: true, text: '{"summary":"已完成复盘"}', learningChanges: [] };
    },
  });
  const followup=await agent.handle('完成接力验收', event => events.push(event));
  assert.ok(followup.learning);
  await followup.learning.run({signal:new AbortController().signal,timeoutMs:45000});

  const done = events.find(event => event.type === 'done');
  assert.ok(done, JSON.stringify(events));
  assert.equal(done.success, true);
  assert.deepEqual(models, [
    ['decide', 'deepseek/deepseek-flash'],
    ['decide', 'backup-main-model'],
    ['reflect', 'deepseek/deepseek-flash'],
  ]);

  const runId = done.runId;
  const relayFile = path.join(cwd, 'runs', runId, 'routing', 'relays.json');
  const ledger = JSON.parse(fs.readFileSync(relayFile, 'utf8'));
  assert.deepEqual(ledger.map(entry => entry.sequence), [1, 2, 3]);
  assert.deepEqual(ledger.map(entry => entry.role), ['main', 'execute', 'verify']);
  assert.ok(ledger.every(entry => entry.decision === 'selected'));
  assert.ok(ledger.every(entry => entry.status === 'succeeded'));
  assert.ok(ledger.every(entry => entry.from?.funding && entry.to?.funding));
  assert.ok(ledger.every(entry => Array.isArray(entry.excluded)));
  const latest = new Map();
  for (const task of JSON.parse(fs.readFileSync(path.join(cwd, 'runs', runId, 'plan.json'), 'utf8'))) {
    latest.set(taskBaseId(task.id), task);
  }
  assert.equal(latest.get('t1').adapterId, ids.writerB);
  assert.equal(events.some(event => event.type === 'model_relay' && event.role === 'verify'), true);
});

test('CLI 报告把接力尝试归入原任务，不再把成功接力算成两项失败', () => {
  const failed = {
    id: 't1',
    title: '原任务',
    status: 'failed',
    adapterId: 'writer-a',
    attempt: 1,
  };
  const succeeded = {
    id: 't1-relay1',
    title: '原任务（接力）',
    status: 'ok',
    adapterId: 'writer-b',
    attempt: 1,
    relayOf: 't1',
  };
  const results = new Map([
    ['t1', { task: failed, result: { status: 'failed', failure: { blockedAt: '余额不足' } } }],
    ['t1-relay1', { task: succeeded, result: { status: 'ok', summary: '接力完成' } }],
  ]);
  const report = buildReport({
    runCtx: { id: 'report-run' },
    goal: '验证接力报告',
    tasks: [failed, succeeded],
    results,
    verdicts: new Map([['t1-relay1', { verdict: 'pass', reason: '独立验收通过' }]]),
    cwd: 'C:/workspace',
  });
  assert.match(report, /结果：1 通过 \/ 0 未通过（共 1 条任务）/);
});
