import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-model-inventory-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function fakeMagpie({ models, quotas, modelStatus = 200, quotaStatus = 200 }) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/v1/models')) {
      return {
        ok: modelStatus >= 200 && modelStatus < 300,
        status: modelStatus,
        json: async () => ({ object: 'list', data: models }),
      };
    }
    if (String(url).endsWith('/v1/magpie/quotas')) {
      return {
        ok: quotaStatus >= 200 && quotaStatus < 300,
        status: quotaStatus,
        json: async () => ({ object: 'list', data: quotas }),
      };
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { fetchImpl, calls };
}

test('collects gateway and local inventory without paid probes or leaked account ids', async t => {
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  const { collectModelInventory } = await import('../src/model-inventory.mjs');
  const { ADAPTERS } = await import('../src/adapters/registry.mjs');
  const originalProbes = new Map(ADAPTERS.map(adapter => [adapter.id, adapter.probe]));
  let probes = 0;
  ADAPTERS.forEach(adapter => { adapter.probe = () => { probes++; throw new Error('paid probe forbidden'); }; });
  t.after(() => ADAPTERS.forEach(adapter => { adapter.probe = originalProbes.get(adapter.id); }));
  const fake = fakeMagpie({
    models: [
      { id: 'auto/good', owned_by: 'workbuddy', tool_call: true, structured_output: true, context_length: 32000 },
      { id: 'auto/no-tools', owned_by: 'deepseek', tool_call: false, structured_output: true },
    ],
    quotas: [
      {
        provider: 'workbuddy',
        kind: 'subscription',
        user: 'private-user@example.com',
        windows: [{
          name: 'Total credits',
          unit: 'credits',
          remaining: 30,
          runsOutAt: '2026-11-12T00:00:00Z',
        }],
      },
      { provider: 'deepseek', kind: 'balance', balance: '¥10.00', windows: [] },
    ],
  });
  const inventory = await collectModelInventory({
    cwd: workspace(t),
    config: defaultRoutingConfig(),
    fetchImpl: fake.fetchImpl,
    env: { MAGPIE_URL: 'http://127.0.0.1:9999', MAGPIE_KEY: 'private-gateway-key' },
    now: new Date('2026-11-10T00:00:00Z'),
  });
  const good = inventory.candidates.find(candidate => candidate.modelId === 'auto/good');
  assert.equal(good.funding, 'credits');
  assert.equal(good.remaining, 30);
  assert.deepEqual(good.roleCapabilities, ['main', 'reflect']);
  assert.equal(good.identityVerified, true);
  assert.ok(!JSON.stringify(inventory).includes('private-user@example.com'));
  assert.ok(!JSON.stringify(inventory).includes('private-gateway-key'));
  assert.equal(probes, 0);
  assert.deepEqual(fake.calls.map(call => new URL(call.url).pathname), ['/v1/models', '/v1/magpie/quotas']);
  assert.equal(fake.calls[0].options.headers.authorization, 'Bearer private-gateway-key');
});

test('normalizes credit units, hard windows and conservative exhaustion', async () => {
  const { normalizeQuotaProvider } = await import('../src/model-inventory.mjs');
  const credits = normalizeQuotaProvider({
    provider: 'workbuddy',
    kind: 'subscription',
    windows: [
      { name: 'Credits', unit: 'credits', remaining: 4, runsOutAt: '2026-11-12T00:00:00Z' },
      { name: 'Total credits', unit: 'credits', remaining: 8, runsOutAt: '2026-11-13T00:00:00Z' },
      { name: 'tokens', remaining: 1 },
    ],
  });
  assert.equal(credits.funding, 'credits');
  assert.equal(credits.remaining, 8);
  assert.equal(credits.unit, 'credits');
  assert.equal(credits.health, 'ready');
  const exhausted = normalizeQuotaProvider({
    provider: 'x',
    kind: 'subscription',
    windows: [{ name: 'Credits', unit: 'credits', remaining: 4 }, { name: 'tokens', remaining: 0 }],
  });
  assert.equal(exhausted.health, 'exhausted');
});

test('normalizes percent windows and full credit windows without turning unknown into zero', async () => {
  const { normalizeQuotaProvider } = await import('../src/model-inventory.mjs');
  const percent = normalizeQuotaProvider({
    provider: 'percent-provider',
    kind: 'subscription',
    windows: [{ name: 'weekly', usedPercent: 25, remaining: null }],
  });
  assert.equal(percent.remaining, null);
  assert.equal(percent.health, 'ready');

  const usedAll = normalizeQuotaProvider({
    provider: 'used-all',
    kind: 'subscription',
    windows: [{ name: 'monthly', used: 100, total: 100, remaining: null }],
  });
  assert.equal(usedAll.health, 'exhausted');
});

test('credits remain the primary balance when a provider also reports cash', async () => {
  const { normalizeQuotaProvider } = await import('../src/model-inventory.mjs');
  const mixed = normalizeQuotaProvider({
    provider: 'mixed',
    kind: 'balance',
    balance: '¥50.00',
    windows: [{
      name: 'Total credits',
      unit: 'credits',
      remaining: 7,
    }],
  });
  assert.equal(mixed.funding, 'credits');
  assert.equal(mixed.remaining, 7);
  assert.equal(mixed.unit, 'credits');
  assert.equal(mixed.health, 'ready');
});

test('parses cash balances without comparing currencies', async () => {
  const { normalizeQuotaProvider } = await import('../src/model-inventory.mjs');
  assert.deepEqual(
    (({ funding, remaining, unit, health }) => ({ funding, remaining, unit, health }))(
      normalizeQuotaProvider({ provider: 'deepseek', kind: 'balance', balance: '¥2.02', windows: [] }),
    ),
    { funding: 'cash_balance', remaining: 2.02, unit: 'CNY', health: 'ready' },
  );
  assert.equal(normalizeQuotaProvider({ provider: 'usd', kind: 'balance', balance: '$12.50' }).unit, 'USD');
  assert.equal(normalizeQuotaProvider({ provider: 'unknown', kind: 'balance' }).health, 'unknown');
});

test('adapter role capabilities are explicit and independent of probe calls', async t => {
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  const { adapterRoleCandidates } = await import('../src/model-inventory.mjs');
  const { ADAPTERS } = await import('../src/adapters/registry.mjs');
  const original = ADAPTERS.map(adapter => adapter.probe);
  let probes = 0;
  ADAPTERS.forEach(adapter => { adapter.probe = () => { probes++; throw new Error('probe forbidden'); }; });
  t.after(() => ADAPTERS.forEach((adapter, index) => { adapter.probe = original[index]; }));
  const candidates = adapterRoleCandidates(defaultRoutingConfig());
  assert.ok(candidates.every(candidate => Array.isArray(candidate.roleCapabilities)));
  assert.ok(candidates.find(candidate => candidate.adapterId === 'codex').roleCapabilities.includes('execute'));
  assert.ok(candidates.find(candidate => candidate.adapterId === 'claude').roleCapabilities.includes('verify'));
  assert.ok(!candidates.some(candidate => candidate.adapterId === 'magpie'));
  assert.equal(probes, 0);
});

test('malformed or unavailable Magpie responses become warnings and unsafe models stay excluded', async t => {
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  const { collectModelInventory } = await import('../src/model-inventory.mjs');
  const fake = fakeMagpie({
    models: [{ id: 'auto/missing-quota', owned_by: 'missing', tool_call: true, structured_output: true }],
    quotas: [{ provider: 'other', kind: 'subscription', windows: [] }],
  });
  const inventory = await collectModelInventory({
    cwd: workspace(t),
    config: defaultRoutingConfig(),
    fetchImpl: fake.fetchImpl,
    env: { MAGPIE_URL: 'http://127.0.0.1:9999', MAGPIE_KEY: 'key' },
  });
  const model = inventory.candidates.find(candidate => candidate.modelId === 'auto/missing-quota');
  assert.equal(model.health, 'unknown');
  assert.ok(inventory.warnings.some(warning => /quota/i.test(warning)));
  const down = await collectModelInventory({
    cwd: workspace(t),
    config: defaultRoutingConfig(),
    fetchImpl: fakeMagpie({ models: [], quotas: [], quotaStatus: 503, modelStatus: 503 }).fetchImpl,
    env: { MAGPIE_URL: 'http://127.0.0.1:9999', MAGPIE_KEY: 'key' },
  });
  assert.equal(down.gatewayReachable, false);
  assert.ok(down.warnings.some(warning => /503/.test(warning)));
});
