import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/web/server.mjs';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

async function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-relay-http-'));
  const inventoryCalls = [];
  const manager = {
    active: () => null,
    control: () => ({ paused: false }),
    events: () => [],
    get: () => null,
    list: () => [],
    setPaused: () => ({ paused: false }),
    submit: () => { throw new Error('unused'); },
    close() {},
  };
  const { server } = await startServer({
    cwd,
    port: 0,
    createJobManager: () => manager,
    collectInventory: async options => {
      inventoryCalls.push(options);
      return {
        source: 'test_read_only',
        gatewayReachable: true,
        candidates: [{
          candidateId: 'magpie:writer-b',
          adapterId: 'magpie',
          providerId: 'writer-provider',
          accountId: 'hashed-account',
          modelId: 'auto/writer-b',
          health: 'ready',
          funding: 'credits',
          remaining: null,
          unit: 'credits',
          roleCapabilities: ['main', 'reflect'],
          identityVerified: true,
          Authorization: 'Bearer private-key',
          Cookie: 'session=secret',
        }],
        warnings: [],
        collectedAt: '2026-11-10T02:00:00.000Z',
      };
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (url, method = 'GET', body) => fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { cwd, request, inventoryCalls };
}

test('routing endpoints expose limits and inventory without secrets', async t => {
  const f = await fixture(t);
  const routing = await f.request('/api/routing');
  assert.equal(routing.status, 200);
  const routingBody = await routing.json();
  assert.deepEqual(routingBody.fundingOrder, [
    'credits', 'subscription', 'free', 'cash_balance', 'metered', 'unknown',
  ]);
  assert.deepEqual(routingBody.roleOrder, {
    main: [], execute: [], verify: [], reflect: [],
  });
  assert.equal(routingBody.config.maxHopsPerRole, 1);

  const patched = await (await f.request('/api/routing', 'PATCH', {
    enabled: false,
    minimumCredits: 3,
  })).json();
  assert.equal(patched.enabled, false);
  assert.equal(patched.minimumCredits, 3);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(f.cwd, '.agis', 'routing.json'), 'utf8')),
    patched,
  );

  assert.equal((await f.request('/api/routing', 'PATCH', {
    apiKey: 'private-key',
  })).status, 400);
  assert.equal((await f.request('/api/routing', 'PATCH', {
    maxHopsPerRole: 2,
  })).status, 400);
  assert.equal((await f.request('/api/routing', 'PATCH', {
    fundingOrder: ['cash_balance', 'credits', 'subscription', 'free', 'metered', 'unknown'],
  })).status, 400);

  const inventory = await (await f.request('/api/model-inventory')).json();
  assert.equal(f.inventoryCalls.length, 1);
  assert.deepEqual(f.inventoryCalls[0], { cwd: f.cwd });
  assert.equal(inventory.candidates[0].modelId, 'auto/writer-b');
  assert.equal(inventory.candidates[0].remaining, null);
  const serialized = JSON.stringify(inventory);
  assert.doesNotMatch(serialized, /private-key|Authorization|Cookie/);
  assert.doesNotMatch(serialized, /accountId/);
});

test('run detail exposes ordered relay evidence and relay task provenance', async t => {
  const f = await fixture(t);
  const dir = path.join(f.cwd, 'runs', 'run-relay');
  writeJson(path.join(dir, 'meta.json'), {
    runId: 'run-relay',
    goal: '完成接力工作',
    adapter: 'writer-a',
    startedAt: '2026-11-10T01:00:00.000Z',
    finishedAt: '2026-11-10T01:02:00.000Z',
    status: 'succeeded',
  });
  writeJson(path.join(dir, 'routing', 'initial.json'), {
    config: {
      enabled: true,
      fundingOrder: ['credits', 'subscription', 'free', 'cash_balance', 'metered', 'unknown'],
    },
    capturedAt: '2026-11-10T01:00:00.000Z',
  });
  writeJson(path.join(dir, 'routing', 'relays.json'), [{
    sequence: 1,
    role: 'execute',
    decision: 'selected',
    reason: 'balance_exhausted',
    fromAdapterId: 'writer-a',
    toAdapterId: 'writer-b',
    fromFunding: 'cash_balance',
    toFunding: 'credits',
    status: 'completed',
    excluded: [{ candidateId: 'writer-c', reason: 'health exhausted' }],
  }, {
    sequence: 2,
    role: 'verify',
    decision: 'selected',
    reason: 'balance_exhausted',
    fromAdapterId: 'review-a',
    toAdapterId: 'review-b',
    status: 'completed',
  }]);
  writeJson(path.join(dir, 'tasks', 't1.task.json'), {
    id: 't1',
    title: '执行任务',
    status: 'failed',
    adapterId: 'writer-a',
    acceptance: ['结果可验收'],
    allowedPaths: ['out.txt'],
    goal: '写出结果',
  });
  writeJson(path.join(dir, 'tasks', 't1.result.json'), {
    status: 'failed',
    failure: { blockedAt: '余额不足' },
  });
  writeJson(path.join(dir, 'tasks', 't1-relay1.task.json'), {
    id: 't1-relay1',
    title: '执行任务（接力）',
    status: 'ok',
    adapterId: 'writer-b',
    relayOf: 't1',
    relayRole: 'execute',
    originalAdapterId: 'writer-a',
    executionSource: [{
      candidateId: 'magpie:writer-b',
      adapterId: 'writer-b',
      providerId: 'writer-provider',
      accountId: 'hashed-account',
      modelId: 'auto/writer-b',
      identityVerified: true,
    }],
    acceptance: ['结果可验收'],
    allowedPaths: ['out.txt'],
    goal: '写出结果',
  });
  writeJson(path.join(dir, 'tasks', 't1-relay1.result.json'), { status: 'ok', summary: '已完成' });
  writeJson(path.join(dir, 'tasks', 't1-relay1.verify.json'), { verdict: 'pass', reason: '验收通过' });

  const detail = await (await f.request('/api/run/run-relay')).json();
  assert.equal(detail.routing.initial.config.maxHopsPerRole, undefined);
  assert.equal(detail.routing.initial.config.enabled, true);
  assert.equal(detail.routing.relays[0].role, 'execute');
  assert.equal(detail.routing.relays[1].role, 'verify');
  const relay = detail.tasks.find(task => task.id === 't1-relay1');
  assert.equal(relay.relayOf, 't1');
  assert.equal(relay.relayRole, 'execute');
  assert.equal(relay.originalAdapterId, 'writer-a');
  assert.equal(relay.executionSource[0].modelId, 'auto/writer-b');
});
