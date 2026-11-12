import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure } from '../src/policy.mjs';
import { extractResult } from '../src/orchestrator.mjs';
import { planRetries } from '../src/retry.mjs';
import { makeTask } from '../src/contract.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPipeline } from '../src/pipeline.mjs';
import { defaultRoutingConfig } from '../src/model-routing.mjs';
import { redactDiagnostics } from '../src/diagnostics.mjs';

const longDiagnostics = [
  '2026-11-11T03:03:22Z WARN shell snapshot failed for powershell',
  'OpenAI Codex v0.167.0-alpha.3.2',
  ...Array.from({ length: 120 }, (_, index) => `startup diagnostic ${index}: ${'x'.repeat(40)}`),
  'ERROR: You’ve hit your usage limit. Upgrade to Pro or try again at 2:03 PM.',
].join('\n');

function failedExecution() {
  return extractResult({
    ok: false,
    text: '',
    error: `退出码 1：${longDiagnostics.slice(0, 500)}`,
    raw: { stderr: longDiagnostics },
  });
}

test('长原生日志末尾的使用额度错误保留在任务失败诊断中', () => {
  const result = failedExecution();
  assert.match(result.summary, /usage limit/);
  assert.match(result.failure.blockedAt, /usage limit/);
});

test('末尾的使用额度错误被识别为余额失败且不重复改派', () => {
  const result = failedExecution();
  assert.equal(classifyFailure(result).category, 'balance');
  const task = makeTask({ id: 't1', title: '审查补货项目', goal: '阅读需求文档并检查补货 MVP 的现有测试与实际行为。', acceptance: ['报告包含可复现问题'], allowedPaths: ['out.txt'], status: 'failed', attempt: 1 });
  assert.equal(planRetries([task], new Map([['t1', { result }]]), new Map(), {}).length, 0);
});

test('原生 stderr 中的额度耗尽进入主机接力判断', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-stderr-relay-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let relayCalls = 0;
  const result = await runPipeline({
    cwd,
    goal: '验证长 stderr 末尾的额度错误可以进入主机接力判断',
    taskPlan: [{ id: 't1', title: '写受控文件', goal: '在允许范围内写一个可独立验证的 out.txt 文件。', acceptance: ['out.txt contains ok'], allowedPaths: ['out.txt'], adapterId: 'writer' }],
    adapterRunners: {
      writer: async () => ({ ok: false, text: '', error: '退出码 1：startup diagnostic', raw: { stderr: longDiagnostics } }),
    },
    doVerify: false,
    routingConfig: { ...defaultRoutingConfig(), allowUnverifiedIdentity: true },
    modelInventory: async () => { relayCalls++; return { candidates: [] }; },
  });
  assert.equal(relayCalls, 1);
  assert.match(result.results.get('t1').result.summary, /usage limit/);
});

test('原生 stderr 里的凭证不进入任务摘要、接力判断或落盘诊断', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-stderr-redact-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const secret = 'sk-native-diagnostic-1234567890';
  const key = 'AGIS_DIAGNOSTIC_TEST_SECRET';
  const previous = process.env[key];
  process.env[key] = secret;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  const stderr = [
    `ERROR: Authorization: Bearer ${secret} failed; api_key="quoted-secret-value"; token=plain-secret-value`,
    'ERROR: You’ve hit your usage limit. Upgrade to Pro or try again at 2:03 PM.',
  ].join('\n');
  let relayCalls = 0;
  const result = await runPipeline({
    cwd,
    goal: '验证原生凭证不会随新诊断进入任务摘要',
    taskPlan: [{ id: 't1', title: '写受控文件', goal: '在允许范围内写一个可独立验证的 out.txt 文件。', acceptance: ['out.txt contains ok'], allowedPaths: ['out.txt'], adapterId: 'writer' }],
    adapterRunners: {
      writer: async () => ({ ok: false, text: '', error: '退出码 1：startup diagnostic', raw: { stderr } }),
    },
    doVerify: false,
    routingConfig: { ...defaultRoutingConfig(), allowUnverifiedIdentity: true },
    modelInventory: async () => { relayCalls++; return { candidates: [] }; },
  });
  const taskResult = result.results.get('t1').result;
  const runFiles = fs.readdirSync(path.join(cwd, 'runs'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => fs.readFileSync(path.join(entry.parentPath || entry.path, entry.name), 'utf8'))
    .join('\n');
  assert.match(taskResult.summary, /usage limit/);
  assert.equal(relayCalls, 1);
  for (const value of [taskResult.summary, taskResult.failure.blockedAt, taskResult.execution.raw.stderr, runFiles]) {
    assert.ok(!value.includes(secret), '环境凭证不应进入摘要或运行记录');
    assert.ok(!value.includes('quoted-secret-value'));
    assert.ok(!value.includes('plain-secret-value'));
  }
  assert.match(taskResult.execution.raw.stderr, /\[已隐藏\]/);
});

test('脱敏保留普通错误类别、退出码和余额诊断', () => {
  const secret = 'sk-native-diagnostic-1234567890';
  const input = `ERROR: request for token budget failed with ${secret}; ERROR: You've hit your usage limit`;
  const safe = redactDiagnostics(input, { AGIS_TEST_API_KEY: secret });
  assert.match(safe, /usage limit/i);
  assert.match(safe, /ERROR/);
  assert.ok(!safe.includes(secret));
  assert.doesNotMatch(safe, /\[已隐藏\].*\[已隐藏\]/);
  assert.equal(redactDiagnostics('退出码 1：connection reset'), '退出码 1：connection reset');
  assert.doesNotMatch(redactDiagnostics('ERROR: token budget exceeded; usage limit', {}), /\[已隐藏\]/);
  assert.equal(redactDiagnostics('ERROR: monkey: banana; usage limit', {}), 'ERROR: monkey: banana; usage limit');
});
