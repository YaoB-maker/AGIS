import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-settings-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('设置脱敏、部分更新、密钥删除和无效输入不损坏原配置', async t => {
  const { getSettings, saveSettings, settingsEnv } = await import('../src/settings.mjs');
  const cwd = workspace(t);
  const saved = saveSettings(cwd, { baseUrl: 'https://example.com/v1/', model: 'demo', apiKey: 'private-key-123' });
  assert.equal(saved.hasApiKey, true);
  assert.ok(!JSON.stringify(saved).includes('private-key-123'));
  saveSettings(cwd, { model: 'next' });
  assert.equal(settingsEnv(cwd).AGIS_HERMES_API_KEY, 'private-key-123');
  assert.equal(getSettings(cwd).model, 'next');
  const before = fs.readFileSync(path.join(cwd, '.agis/settings.json'), 'utf8');
  assert.throws(() => saveSettings(cwd, { baseUrl: 'file:///secret' }));
  assert.throws(() => saveSettings(cwd, { model: '' }));
  assert.equal(fs.readFileSync(path.join(cwd, '.agis/settings.json'), 'utf8'), before);
  assert.equal(fs.readdirSync(path.join(cwd, '.agis')).filter(x => x.endsWith('.tmp')).length, 0);
  saveSettings(cwd, { apiKey: '' });
  assert.equal(settingsEnv(cwd).AGIS_HERMES_API_KEY, '');
});

test('健康只读不请求网络；显式 HTTP 测试验证模型且与实际调用独立', async t => {
  const { saveSettings, testConnection, modelHealth, recordModelResult } = await import('../src/settings.mjs');
  const cwd = workspace(t);
  let requests = 0, status = 200;
  const server = http.createServer(async (req, res) => {
    requests++;
    let body = ''; for await (const chunk of req) body += chunk;
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer private-key-123');
    assert.equal(JSON.parse(body).model, 'demo');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? { choices: [{ message: { content: 'OK' } }] } : { error: { message: 'private-key-123 rejected' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  saveSettings(cwd, { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'demo', apiKey: 'private-key-123' });
  assert.equal(modelHealth(cwd).connection.status, 'untested');
  assert.equal(requests, 0);
  assert.equal((await testConnection(cwd)).ok, true);
  assert.equal(modelHealth(cwd).connection.ok, true);
  assert.equal(modelHealth(cwd).actualCall.status, 'untested');
  recordModelResult(cwd, { ok: false, error: 'private-key-123 rejected', text: 'private-key-123', raw: { apiKey: 'private-key-123' } });
  assert.equal(modelHealth(cwd).actualCall.ok, false);
  assert.ok(!JSON.stringify(modelHealth(cwd)).includes('private-key-123'));
  status = 402;
  const failed = await testConnection(cwd);
  assert.equal(failed.ok, false);
  assert.equal(failed.statusCode, 402);
  assert.equal(failed.category, 'balance');
  assert.match(failed.error, /余额/);
  assert.ok(!JSON.stringify(failed).includes('private-key-123'));
  saveSettings(cwd, { model: 'different' });
  assert.equal(modelHealth(cwd).connection.status, 'untested');
  assert.equal(modelHealth(cwd).actualCall.status, 'untested');
});

test('无配置健康读取不创建文件，损坏 JSON 不静默覆盖', async t => {
  const { modelHealth, saveSettings } = await import('../src/settings.mjs');
  const cwd = workspace(t);
  modelHealth(cwd);
  assert.equal(fs.existsSync(path.join(cwd, '.agis')), false);
  fs.mkdirSync(path.join(cwd, '.agis'));
  fs.writeFileSync(path.join(cwd, '.agis/settings.json'), '{bad');
  assert.throws(() => saveSettings(cwd, { model: 'demo' }));
  assert.equal(fs.readFileSync(path.join(cwd, '.agis/settings.json'), 'utf8'), '{bad');
});

test('自动体检不执行任何适配器 probe', async t => {
  const { ADAPTERS, healthCheck } = await import('../src/adapters/registry.mjs');
  const originals = ADAPTERS.map(a => a.probe);
  let calls = 0;
  t.after(() => ADAPTERS.forEach((a, i) => { a.probe = originals[i]; }));
  ADAPTERS.forEach(a => { a.probe = () => { calls++; throw new Error('paid probe'); }; });
  const result = await healthCheck(workspace(t));
  assert.equal(calls, 0);
  assert.ok(result.every(row => row.installation && row.connection && row.actualCall));
});

test('Hermes 每次读取项目最新设置且密钥不进入参数', async t => {
  const { saveSettings } = await import('../src/settings.mjs');
  const { buildHermesInvocation } = await import('../src/adapters/hermes.mjs');
  const cwd = workspace(t);
  saveSettings(cwd, { model: 'first', apiKey: 'project-key' });
  assert.equal(buildHermesInvocation({ cwd }).env.AGIS_HERMES_INFERENCE_MODEL, 'first');
  saveSettings(cwd, { model: 'second' });
  const invocation = buildHermesInvocation({ cwd });
  assert.equal(invocation.env.AGIS_HERMES_INFERENCE_MODEL, 'second');
  assert.equal(invocation.env.OPENAI_API_KEY, 'project-key');
  assert.ok(!invocation.args.join(' ').includes('project-key'));
  const snapshot = { ...process.env, AGIS_HERMES_MODEL: 'snapshot', AGIS_HERMES_API_KEY: 'snapshot-key' };
  assert.equal(buildHermesInvocation({ cwd, env: snapshot }).env.AGIS_HERMES_INFERENCE_MODEL, 'snapshot');
});

test('Hermes 本地安装检查识别 launcher 的 Python shebang', async t => {
  const { modelHealth } = await import('../src/settings.mjs');
  const cwd = workspace(t), root = path.join(cwd, 'hermes'), python = path.join(root, 'tools', 'python.exe'), bin = path.join(root, 'bin', 'hermes.exe');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.mkdirSync(path.join(root, 'hermes-agent'), { recursive: true });
  fs.writeFileSync(python, ''); fs.writeFileSync(bin, `binary#!${python}\nzip`);
  fs.writeFileSync(path.join(root, 'hermes-agent', 'run_agent.py'), '');
  const old = { root: process.env.AGIS_HERMES_ROOT, bin: process.env.AGIS_HERMES_BIN, python: process.env.AGIS_HERMES_PYTHON };
  t.after(() => { for (const [key, value] of [['AGIS_HERMES_ROOT', old.root], ['AGIS_HERMES_BIN', old.bin], ['AGIS_HERMES_PYTHON', old.python]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.AGIS_HERMES_ROOT = root; process.env.AGIS_HERMES_BIN = bin; delete process.env.AGIS_HERMES_PYTHON;
  assert.equal(modelHealth(cwd).installation.ok, true);
});

test('进行中的连接测试结果属于旧快照，不能污染新设置健康状态', async t => {
  const { saveSettings, testConnection, modelHealth } = await import('../src/settings.mjs');
  const cwd = workspace(t);
  let received;
  const arrived = new Promise(resolve => { received = resolve; });
  let respond;
  const server = http.createServer((req, res) => { req.resume(); respond = () => res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] })); received(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  saveSettings(cwd, { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'old', apiKey: 'old-key' });
  const pending = testConnection(cwd);
  await arrived;
  saveSettings(cwd, { model: 'new', apiKey: 'new-key' });
  respond();
  assert.equal((await pending).ok, true);
  assert.equal(modelHealth(cwd).connection.status, 'untested');
});

test('HTTP 200 错误体或空答复不能通过显式模型测试', async t => {
  const { saveSettings, testConnection } = await import('../src/settings.mjs');
  const cwd = workspace(t);
  const server = http.createServer((req, res) => { req.resume(); res.end('{"error":{"message":"hidden-private-key"}}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  saveSettings(cwd, { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'hidden-private-key' });
  const result = await testConnection(cwd);
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes('hidden-private-key'));
});

test('环境 URL 尾斜杠规范化不使刚完成的连接证据失效', async t => {
  const { saveSettings, testConnection, modelHealth } = await import('../src/settings.mjs');
  const cwd = workspace(t);
  const server = http.createServer((req, res) => { req.resume(); res.end('{"choices":[{"message":{"content":"OK"}}]}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const old = process.env.AGIS_HERMES_BASE_URL;
  t.after(() => { if (old === undefined) delete process.env.AGIS_HERMES_BASE_URL; else process.env.AGIS_HERMES_BASE_URL = old; });
  process.env.AGIS_HERMES_BASE_URL = `http://127.0.0.1:${server.address().port}/v1/`;
  saveSettings(cwd, { model: 'demo', apiKey: '' });
  assert.equal((await testConnection(cwd)).ok, true);
  assert.equal(modelHealth(cwd).connection.ok, true);
});

test('Hermes 真实进程返回脱敏、记录证据、等待取消完成且保留设置快照', async t => {
  const { resolveHermesRuntime, saveSettings, settingsEnv, modelHealth } = await import('../src/settings.mjs');
  const { runHermesMain } = await import('../src/adapters/hermes.mjs');
  const python = resolveHermesRuntime().python;
  if (!fs.existsSync(python)) return t.skip('没有本地 Python 运行环境');
  const cwd = workspace(t), root = path.join(cwd, 'runtime'), source = path.join(root, 'hermes-agent');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'hermes_bootstrap.py'), '');
  fs.writeFileSync(path.join(source, 'run_agent.py'), `import os, time
class AIAgent:
    def __init__(self, **kwargs): pass
    def run_conversation(self, prompt):
        if prompt == 'wait': time.sleep(60)
        if prompt == 'fail': return {'failed': True, 'error': os.environ['OPENAI_API_KEY']}
        return {'completed': True, 'final_response': os.environ['AGIS_HERMES_INFERENCE_MODEL']}
`);
  saveSettings(cwd, { model: 'snapshot-model', apiKey: 'private-runtime-key' });
  const env = { ...process.env, ...settingsEnv(cwd), AGIS_HERMES_PYTHON: python, AGIS_HERMES_ROOT: root };
  const events = [];
  const failed = await runHermesMain({ cwd, prompt: 'fail', env, snapshotEnv: true, onEvent: event => events.push(event) });
  assert.equal(failed.ok, false);
  assert.ok(!JSON.stringify([failed, events, modelHealth(cwd)]).includes('private-runtime-key'));
  assert.equal(modelHealth(cwd).actualCall.ok, false);
  const controller = new AbortController();
  const cancelled = await runHermesMain({ cwd, prompt: 'wait', env, signal: controller.signal, onEvent: event => { if (event.type === 'system') controller.abort(); } });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.interrupted, false);
  saveSettings(cwd, { model: 'updated-model' });
  const completed = await runHermesMain({ cwd, prompt: 'ok', env, snapshotEnv: true });
  assert.equal(completed.ok, true);
  assert.equal(completed.text, 'snapshot-model');
  assert.equal(modelHealth(cwd).actualCall.status, 'untested');
});

test('已取消的 Hermes 任务不创建 profile 或健康记录', async t => {
  const { runHermesMain } = await import('../src/adapters/hermes.mjs');
  const cwd = workspace(t), root = path.join(cwd, 'runtime');
  const controller = new AbortController(); controller.abort();
  const result = await runHermesMain({ cwd, prompt: 'unused', signal: controller.signal, env: { ...process.env, AGIS_HERMES_ROOT: root } });
  assert.equal(result.cancelled, true);
  assert.deepEqual(fs.readdirSync(cwd), []);
});
