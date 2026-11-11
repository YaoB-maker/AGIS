import assert from 'node:assert/strict';
import { test } from 'node:test';

function candidate(overrides = {}) {
  const candidateId = overrides.candidateId || 'candidate';
  return {
    candidateId,
    adapterId: 'magpie',
    providerId: 'provider',
    accountId: `account-${candidateId}`,
    modelId: `model-${candidateId}`,
    health: 'ready',
    funding: 'credits',
    remaining: 10,
    unit: 'credits',
    roleCapabilities: ['main', 'reflect'],
    identityVerified: true,
    ...overrides,
  };
}

test('主控余额失败后只接力一次并先发结构化事件', async () => {
  const { runRoleWithRelay } = await import('../src/model-relay.mjs');
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  const events = [];
  const calls = [];
  const result = await runRoleWithRelay({
    role: 'main',
    initialCandidate: candidate({ candidateId: 'first', modelId: 'first-model' }),
    config: defaultRoutingConfig(),
    inventory: async () => ({
      candidates: [candidate({ candidateId: 'second', modelId: 'second-model' })],
    }),
    invoke: async model => {
      calls.push(model.candidateId);
      return model.candidateId === 'first'
        ? { ok: false, error: 'HTTP 402 Insufficient Balance' }
        : { ok: true, text: '{"action":"reply","text":"ok"}' };
    },
    onRelay: event => events.push(event),
  });
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(result.result.ok, true);
  assert.equal(result.candidate.candidateId, 'second');
  assert.equal(result.relays.length, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'model_relay');
  assert.equal(events[0].from.modelId, 'first-model');
  assert.equal(events[0].to.modelId, 'second-model');
});

test('认证、网络和超时失败不会触发候选库存读取', async () => {
  const { runRoleWithRelay } = await import('../src/model-relay.mjs');
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  let inventoryCalls = 0;
  for (const error of ['HTTP 401 invalid key', 'network connection reset', 'Hermes 回合超时']) {
    const result = await runRoleWithRelay({
      role: 'main',
      initialCandidate: candidate({ candidateId: 'first' }),
      config: defaultRoutingConfig(),
      inventory: async () => {
        inventoryCalls++;
        return { candidates: [candidate({ candidateId: 'second' })] };
      },
      invoke: async () => ({ ok: false, error }),
    });
    assert.equal(result.relays.length, 0);
    assert.match(result.stoppedReason, /classification|category|not balance|失败/);
  }
  assert.equal(inventoryCalls, 0);
});

test('复盘在已有经验文件改动后禁止接力', async () => {
  const { runRoleWithRelay } = await import('../src/model-relay.mjs');
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  let inventoryCalls = 0;
  const result = await runRoleWithRelay({
    role: 'reflect',
    initialCandidate: candidate({ candidateId: 'first' }),
    config: defaultRoutingConfig(),
    inventory: async () => {
      inventoryCalls++;
      return { candidates: [candidate({ candidateId: 'second' })] };
    },
    invoke: async () => ({
      ok: false,
      error: 'insufficient credits',
      learningChanges: ['memories/x.md'],
    }),
  });
  assert.equal(result.relays.length, 0);
  assert.equal(inventoryCalls, 0);
  assert.match(result.stoppedReason, /经验文件/);
});

test('主控失败回合只要出现过工具调用就不重放接力请求', async () => {
  const { runRoleWithRelay } = await import('../src/model-relay.mjs');
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  let inventoryCalls = 0;
  const result = await runRoleWithRelay({
    role: 'main',
    initialCandidate: candidate({ candidateId: 'first' }),
    config: defaultRoutingConfig(),
    inventory: async () => {
      inventoryCalls++;
      return { candidates: [candidate({ candidateId: 'second' })] };
    },
    invoke: async () => ({
      ok: false,
      error: 'insufficient balance',
      toolEvents: [{ type: 'tool_use', name: 'memory' }],
    }),
  });
  assert.equal(result.relays.length, 0);
  assert.equal(inventoryCalls, 0);
  assert.match(result.stoppedReason, /工具|副作用/);
});

test('当前 Hermes 候选只保存地址别名，不声明可信身份', async () => {
  const { initialRoleCandidate } = await import('../src/model-relay.mjs');
  const current = initialRoleCandidate('main', {
    AGIS_HERMES_BASE_URL: 'http://127.0.0.1:3425/v1',
    AGIS_HERMES_MODEL: 'deepseek/test',
  });
  assert.equal(current.modelId, 'deepseek/test');
  assert.equal(current.identityVerified, false);
});

test('接力候选再次余额失败时不会发生第二次接力', async () => {
  const { runRoleWithRelay } = await import('../src/model-relay.mjs');
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  let calls = 0;
  let inventoryCalls = 0;
  const result = await runRoleWithRelay({
    role: 'main',
    initialCandidate: candidate({ candidateId: 'first' }),
    config: defaultRoutingConfig(),
    inventory: async () => {
      inventoryCalls++;
      return { candidates: [candidate({ candidateId: 'second' }), candidate({ candidateId: 'third' })] };
    },
    invoke: async () => {
      calls++;
      return { ok: false, error: 'insufficient balance' };
    },
  });
  assert.equal(calls, 2);
  assert.equal(inventoryCalls, 1);
  assert.equal(result.relays.length, 1);
  assert.match(result.stoppedReason, /limit|relay|接力/);
});

test('中断信号不会读取库存或启动候选', async () => {
  const { runRoleWithRelay } = await import('../src/model-relay.mjs');
  const { defaultRoutingConfig } = await import('../src/model-routing.mjs');
  const controller = new AbortController();
  let inventoryCalls = 0;
  const result = await runRoleWithRelay({
    role: 'main',
    initialCandidate: candidate({ candidateId: 'first' }),
    config: defaultRoutingConfig(),
    inventory: async () => {
      inventoryCalls++;
      return { candidates: [candidate({ candidateId: 'second' })] };
    },
    invoke: async () => {
      controller.abort(new Error('用户停止'));
      return { ok: false, error: 'HTTP 402 Insufficient Balance' };
    },
    signal: controller.signal,
  });
  assert.equal(inventoryCalls, 0);
  assert.equal(result.relays.length, 0);
  assert.match(result.stoppedReason, /停止|取消/);
});
