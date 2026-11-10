import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

test('policy snapshots are stable, content hashed and isolated from caller mutation', async () => {
  const { policySnapshot } = await import('../src/policy.mjs');
  const first = policySnapshot();
  assert.deepEqual(first.limits, {jobBudgetMs:900000,maxTasks:4,maxAttempts:2,maxContinuations:3});
  assert.ok(first.version);
  assert.match(first.rulesText, /[\u4e00-\u9fff]/);
  const { hash, ...content } = first;
  assert.equal(hash, crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex'));
  const saved = structuredClone(first);
  first.limits.maxTasks = 100;
  first.rulesText = 'tampered';
  assert.deepEqual(policySnapshot(), saved);
});

test('failure classification separates permanent credentials/balance from transient failures', async () => {
  const { classifyFailure } = await import('../src/policy.mjs');
  for (const [error, kind, retryable] of [
    [new Error('HTTP 402 Insufficient Balance'), 'balance', false],
    [{status:429,error:{code:'insufficient_quota'}}, 'balance', false],
    ['余额不足', 'balance', false],
    [{statusCode:401}, 'auth', false],
    [new Error('HTTP 403 Forbidden'), 'auth', false],
    [{code:'invalid_api_key'}, 'auth', false],
    [new Error('HTTP 429 Too Many Requests'), 'rate_limit', true],
    [{status:429}, 'rate_limit', true],
    [new Error('fetch failed', {cause:{code:'ECONNRESET'}}), 'network', true],
    [{code:'ETIMEDOUT'}, 'network', true],
    [new Error('something broke'), 'unknown', false],
    [null, 'unknown', false],
  ]) assert.deepEqual(classifyFailure(error), {category:kind,retryable});
});
