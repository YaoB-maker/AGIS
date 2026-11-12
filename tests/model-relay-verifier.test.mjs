import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS } from '../src/adapters/registry.mjs';
import { defaultRoutingConfig } from '../src/model-routing.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { verify } from '../src/verifier.mjs';
import { makeTask } from '../src/contract.mjs';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-relay-review-'));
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

function candidate(adapterId, overrides = {}) {
  return {
    candidateId: `candidate:${adapterId}`,
    adapterId,
    providerId: `provider-${adapterId}`,
    accountId: `account-${adapterId}`,
    modelId: `model-${adapterId}`,
    health: 'ready',
    funding: 'credits',
    remaining: 10,
    unit: 'credits',
    roleCapabilities: ['verify'],
    identityVerified: true,
    ...overrides,
  };
}

const spec = {
  id: 't1',
  title: '执行并验收',
  goal: '在允许范围内创建 out.txt，然后由独立验收器读取实际文件。',
  acceptance: ['out.txt contains ok'],
  allowedPaths: ['out.txt'],
};

test('zero verifier relay budget never starts a second verifier',async t=>{
  const f=fixture(t),writer=f.add('zero-writer',successWriter(f.cwd));let second=0;
  const first=f.add('zero-first',async()=>({ok:false,error:'HTTP 402 Insufficient Balance'}));
  const next=f.add('zero-next',async()=>{second++;return {ok:true,text:'{"verdict":"pass","reason":"fixture"}'};});
  const result=await runPipeline({goal:'Verify no relay with zero budget',cwd:f.cwd,concurrency:1,taskPlan:[{...spec,adapterId:writer}],verifierAdapter:first,routingConfig:{...defaultRoutingConfig(),allowUnverifiedIdentity:true,maxHopsPerRole:0},modelInventory:async()=>({candidates:[candidate(first),candidate(next)]})});
  assert.equal(second,0);assert.equal(result.verdicts.get('t1').relayUsed,false);
});

function successWriter(cwd, id) {
  return async () => {
    fs.writeFileSync(path.join(cwd, 'out.txt'), 'ok\n');
    return {
      ok: true,
      text: JSON.stringify({
        status: 'ok',
        summary: '已创建文件',
        evidence: { changedFiles: ['out.txt'], commands: [] },
      }),
    };
  };
}

test('验收器余额失败后只接力给独立候选', async t => {
  const f = fixture(t);
  const writer = f.add('verify-writer', successWriter(f.cwd));
  let firstCalls = 0;
  const reviewerA = f.add('verify-reviewer-a', async () => {
    firstCalls++;
    return { ok: false, text: '', error: 'HTTP 402 Insufficient Balance' };
  });
  let secondCalls = 0;
  const reviewerB = f.add('verify-reviewer-b', async () => {
    secondCalls++;
    assert.equal(fs.readFileSync(path.join(f.cwd, 'out.txt'), 'utf8'), 'ok\n');
    return { ok: true, text: '{"verdict":"pass","reason":"读取实际文件后通过"}' };
  });
  const config = { ...defaultRoutingConfig(), allowUnverifiedIdentity: true };
  const result = await runPipeline({
    goal: '执行并由独立验收器接力验收',
    cwd: f.cwd,
    concurrency: 1,
    taskPlan: [{ ...spec, adapterId: writer }],
    verifierAdapter: reviewerA,
    routingConfig: config,
    modelInventory: async () => ({
      candidates: [
        candidate(reviewerA, { modelId: 'review-a', accountId: 'account-a' }),
        candidate(reviewerB, { modelId: 'review-b', accountId: 'account-b' }),
      ],
    }),
  });
  const verdict = result.verdicts.get('t1');
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 1);
  assert.equal(verdict.by, reviewerB);
  assert.equal(verdict.verdict, 'pass');
  assert.equal(verdict.relayUsed, true);
  assert.equal(result.tasks[0].status, 'ok');
  const relays = JSON.parse(fs.readFileSync(path.join(result.runCtx.dir, 'routing', 'relays.json'), 'utf8'));
  assert.equal(relays.at(-1).role, 'verify');
  assert.equal(relays.at(-1).toAdapterId, reviewerB);
});

test('没有独立验收候选时执行保留但任务判为未通过', async t => {
  const f = fixture(t);
  const writer = f.add('verify-same-writer', successWriter(f.cwd));
  let reviews = 0;
  const reviewer = f.add('verify-same-reviewer', async () => {
    reviews++;
    return { ok: true, text: '{"verdict":"pass","reason":"不应调用"}' };
  });
  const result = await runPipeline({
    goal: '验证无法独立验收时不得通过',
    cwd: f.cwd,
    concurrency: 1,
    taskPlan: [{
      ...spec,
      adapterId: writer,
      executionSource: [{
        candidateId: 'writer-identity',
        adapterId: writer,
        providerId: 'shared-provider',
        accountId: 'shared-account',
        modelId: 'shared-model',
        identityVerified: true,
      }],
    }],
    verifierAdapter: reviewer,
    routingConfig: defaultRoutingConfig(),
    modelInventory: async () => ({
      candidates: [
        candidate(reviewer, {
          providerId: 'shared-provider',
          accountId: 'shared-account',
          modelId: 'shared-model',
        }),
      ],
    }),
  });
  const verdict = result.verdicts.get('t1');
  assert.equal(reviews, 0);
  assert.equal(result.tasks[0].status, 'rejected');
  assert.equal(verdict.verdict, 'fail');
  assert.equal(verdict.incomplete, true);
  assert.match(verdict.reason, /独立验收/);
});

test('验收器认证失败不会读取候选或接力', async t => {
  const f = fixture(t);
  const writer = f.add('verify-auth-writer', successWriter(f.cwd));
  const reviewer = f.add('verify-auth-reviewer', async () => ({
    ok: false,
    text: '',
    error: 'HTTP 401 invalid key',
  }));
  let inventoryCalls = 0;
  const result = await runPipeline({
    goal: '验收器认证失败时不得自动接力',
    cwd: f.cwd,
    concurrency: 1,
    taskPlan: [{ ...spec, adapterId: writer }],
    verifierAdapter: reviewer,
    routingConfig: { ...defaultRoutingConfig(), allowUnverifiedIdentity: true },
    modelInventory: async () => {
      inventoryCalls++;
      return { candidates: [candidate('verify-auth-backup')] };
    },
  });
  assert.equal(inventoryCalls, 0);
  assert.equal(result.verdicts.get('t1').category, 'auth');
  assert.equal(result.verdicts.get('t1').relayUsed, false);
});

test('验收器从非结构化退出文本识别余额并标记可接力分类', async t => {
  const f = fixture(t);
  const reviewer = f.add('verify-unstructured-reviewer', async () => ({
    ok: false,
    text: 'DeepSeek API error: insufficient credits',
    error: '退出码 1',
  }));
  const task = makeTask({ ...spec, cwd: f.cwd });
  const verdict = await verify({ task, result: { status: 'ok', evidence: { changedFiles: ['out.txt'] } }, adapter: reviewer });
  assert.equal(verdict.verdict, 'fail');
  assert.equal(verdict.category, 'balance');
  assert.equal(verdict.retryable, false);
});
