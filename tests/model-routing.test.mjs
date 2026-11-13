import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FUTURE = '2026-12-01T00:00:00.000Z';
const SOON = '2026-11-12T00:00:00.000Z';

function candidate(overrides = {}) {
  const id = overrides.id || overrides.candidateId || 'candidate';
  return {
    candidateId: id,
    adapterId: overrides.adapterId ?? id,
    modelId: overrides.modelId ?? `model-${id}`,
    providerId: overrides.providerId ?? `provider-${id}`,
    accountId: overrides.accountId ?? `account-${id}`,
    identityVerified: overrides.identityVerified ?? true,
    roleCapabilities: overrides.roleCapabilities ?? ['main', 'execute', 'verify', 'reflect'],
    health: overrides.health ?? 'ready',
    funding: overrides.funding ?? 'credits',
    remaining: overrides.remaining ?? 10,
    unit: overrides.unit ?? 'credits',
    windows: overrides.windows ?? [],
    resetsAt: overrides.resetsAt ?? null,
    runsOutAt: overrides.runsOutAt ?? FUTURE,
    cooldownUntil: overrides.cooldownUntil ?? null,
    lastSuccessAt: overrides.lastSuccessAt ?? null,
    latencyMs: overrides.latencyMs ?? 100,
    ...overrides,
  };
}

async function routing() {
  const module = await import('../src/model-routing.mjs');
  // Quota fixtures use a fixed reference date; individual cases may override it.
  return { ...module, selectModelCandidate: options => module.selectModelCandidate({
    now: new Date('2026-11-10T00:00:00.000Z'), ...options,
  }) };
}

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-model-routing-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('credits outrank cash and soonest expiring credits win', async () => {
  const { defaultRoutingConfig, selectModelCandidate } = await routing();
  const result = selectModelCandidate({
    role: 'main',
    config: defaultRoutingConfig(),
    candidates: [
      candidate({ id: 'cash', funding: 'cash_balance', remaining: 500, unit: 'CNY' }),
      candidate({ id: 'late', funding: 'credits', remaining: 8, runsOutAt: FUTURE }),
      candidate({ id: 'soon', funding: 'credits', remaining: 3, runsOutAt: SOON }),
    ],
  });
  assert.equal(result.candidate.candidateId, 'soon');
  assert.equal(result.eligibleCount, 3);
});

test('same-unit balance prefers more remaining without comparing currencies to credits', async () => {
  const { defaultRoutingConfig, selectModelCandidate } = await routing();
  const result = selectModelCandidate({
    role: 'execute',
    config: defaultRoutingConfig(),
    candidates: [
      candidate({ id: 'cash-small', funding: 'cash_balance', remaining: 4, unit: 'CNY' }),
      candidate({ id: 'cash-large', funding: 'cash_balance', remaining: 20, unit: 'CNY' }),
      candidate({ id: 'credit-tiny', funding: 'credits', remaining: 1, unit: 'credits' }),
    ],
  });
  assert.equal(result.candidate.candidateId, 'credit-tiny');
});

test('exhausted hard windows, cooling candidates and expired credits are excluded', async () => {
  const { defaultRoutingConfig, selectModelCandidate } = await routing();
  const result = selectModelCandidate({
    role: 'main',
    config: defaultRoutingConfig(),
    now: new Date('2026-11-10T00:00:00.000Z'),
    candidates: [
      candidate({ id: 'window', windows: [{ remaining: 1 }, { remaining: 0 }] }),
      candidate({ id: 'cooling', cooldownUntil: '2026-11-10T01:00:00.000Z' }),
      candidate({ id: 'expired', runsOutAt: '2026-11-09T00:00:00.000Z' }),
      candidate({ id: 'ok' }),
    ],
  });
  assert.equal(result.candidate.candidateId, 'ok');
  assert.equal(result.excluded.length, 3);
});

test('role capabilities, health and used candidate ids are hard filters', async () => {
  const { defaultRoutingConfig, selectModelCandidate } = await routing();
  const result = selectModelCandidate({
    role: 'verify',
    config: defaultRoutingConfig(),
    usedCandidateIds: ['used'],
    candidates: [
      candidate({ id: 'wrong-role', roleCapabilities: ['execute'] }),
      candidate({ id: 'offline', health: 'offline' }),
      candidate({ id: 'used' }),
    ],
  });
  assert.equal(result.candidate, null);
  assert.equal(result.eligibleCount, 0);
  assert.equal(result.excluded.length, 3);
});

test('verifier must be independent and unknown identities are strict by default', async () => {
  const { defaultRoutingConfig, selectModelCandidate } = await routing();
  const writer = candidate({ id: 'writer', modelId: 'same-model', accountId: 'same-account' });
  const result = selectModelCandidate({
    role: 'verify',
    config: defaultRoutingConfig(),
    executionIdentities: [writer],
    candidates: [
      candidate({ id: 'same', modelId: 'same-model', accountId: 'same-account' }),
      candidate({ id: 'unknown', identityVerified: false }),
      candidate({ id: 'independent', modelId: 'review-model', accountId: 'review-account' }),
    ],
  });
  assert.equal(result.candidate.candidateId, 'independent');
  assert.match(JSON.stringify(result.excluded), /same identity|identity/i);
});

test('a different model on the same account or a different account on the same model is independent', async () => {
  const { defaultRoutingConfig, selectModelCandidate } = await routing();
  const writer = candidate({ id: 'writer', modelId: 'same-model', accountId: 'same-account' });
  const differentModel = selectModelCandidate({
    role: 'verify',
    config: defaultRoutingConfig(),
    executionIdentities: [writer],
    candidates: [candidate({ id: 'model', modelId: 'review-model', accountId: 'same-account' })],
  });
  const differentAccount = selectModelCandidate({
    role: 'verify',
    config: defaultRoutingConfig(),
    executionIdentities: [writer],
    candidates: [candidate({ id: 'account', modelId: 'same-model', accountId: 'review-account' })],
  });
  assert.equal(differentModel.candidate.candidateId, 'model');
  assert.equal(differentAccount.candidate.candidateId, 'account');
});

test('explicit permissive identity mode still rejects the same model and account', async () => {
  const { defaultRoutingConfig, selectModelCandidate } = await routing();
  const writer = candidate({ id: 'writer', identityVerified: false });
  const config = { ...defaultRoutingConfig(), allowUnverifiedIdentity: true };
  const result = selectModelCandidate({
    role: 'verify',
    config,
    executionIdentities: [writer],
    candidates: [
      candidate({ ...writer, id: 'same', identityVerified: false }),
      candidate({ id: 'different', identityVerified: false }),
    ],
  });
  assert.equal(result.candidate.candidateId, 'different');
});

test('permissive verifier mode requires a different provider and records provider-only independence', async () => {
  const { defaultRoutingConfig, selectModelCandidate } = await routing();
  const writer = candidate({
    id: 'writer',
    providerId: 'shared-provider',
    accountId: null,
    modelId: null,
    identityVerified: false,
  });
  const config = { ...defaultRoutingConfig(), allowUnverifiedIdentity: true };
  const result = selectModelCandidate({
    role: 'verify',
    config,
    executionIdentities: [writer],
    candidates: [
      candidate({
        id: 'same-provider',
        providerId: 'shared-provider',
        accountId: null,
        modelId: null,
        identityVerified: false,
      }),
      candidate({
        id: 'other-provider',
        providerId: 'other-provider',
        accountId: null,
        modelId: null,
        identityVerified: false,
      }),
    ],
  });
  assert.equal(result.candidate.candidateId, 'other-provider');
  assert.equal(result.independenceBasis, 'provider_only');
  assert.match(JSON.stringify(result.excluded), /provider/i);
});

test('routing config validates patches and writes atomically', async t => {
  const { defaultRoutingConfig, loadRoutingConfig, saveRoutingConfig } = await routing();
  const cwd = workspace(t);
  assert.deepEqual(loadRoutingConfig(cwd), defaultRoutingConfig());
  const saved = saveRoutingConfig(cwd, { enabled: false, roleOrder: { main: ['model:a'] } });
  assert.equal(saved.enabled, false);
  assert.deepEqual(loadRoutingConfig(cwd), saved);
  assert.throws(() => saveRoutingConfig(cwd, { maxHopsPerRole: 2 }), /最多为 1/);
  assert.throws(() => saveRoutingConfig(cwd, {
    fundingOrder: ['cash_balance', 'credits', 'subscription', 'free', 'metered', 'unknown'],
  }), /积分.*现金余额/);
  assert.throws(() => saveRoutingConfig(cwd, { secret: 'not allowed' }), /不支持/);
  assert.equal(fs.readdirSync(path.join(cwd, '.agis')).filter(name => name.includes('.tmp')).length, 0);
});

test('config remains frozen after settings file changes', async t => {
  const { defaultRoutingConfig, loadRoutingConfig } = await routing();
  const cwd = workspace(t);
  const config = defaultRoutingConfig();
  fs.mkdirSync(path.join(cwd, '.agis'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.agis', 'routing.json'), JSON.stringify({ ...config, enabled: false }));
  const frozen = loadRoutingConfig(cwd);
  fs.writeFileSync(path.join(cwd, '.agis', 'routing.json'), JSON.stringify({ ...config, enabled: true }));
  assert.equal(frozen.enabled, false);
  assert.equal(loadRoutingConfig(cwd).enabled, true);
});

test('only balance failures relay and one role hop is enforced', async () => {
  const { relayDecision } = await routing();
  assert.equal(relayDecision(new Error('HTTP 402 Insufficient Balance'), { role: 'main' }).relay, true);
  assert.equal(relayDecision(new Error('HTTP 401 invalid key'), { role: 'main' }).relay, false);
  assert.equal(relayDecision({ category: 'balance', retryable: false }, {
    role: 'main',
    relays: [{ role: 'main' }],
  }).relay, false);
  assert.equal(relayDecision({ category: 'balance' }, {
    role: 'verify',
    relays: [{ role: 'main' }],
  }).relay, true);
});
