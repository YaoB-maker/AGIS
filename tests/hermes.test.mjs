import assert from 'node:assert/strict';
import { test } from 'node:test';

test('Hermes 读取最终 result，不把中间文字当完成', async () => {
  const { parseHermesOutput } = await import('../src/adapters/hermes.mjs');
  const stream = [
    { type:'text', text:'我觉得已经完成' },
    { type:'result', session_id:'s1', exit_code:1, text:'执行未完成', error:'budget' },
  ].map(JSON.stringify).join('\n');
  const result = parseHermesOutput(stream,1);
  assert.equal(result.ok,false);
  assert.equal(result.sessionId,'s1');
  assert.match(result.error,/budget/);
});

test('Hermes 缺少终态或进程异常时拒绝成功', async () => {
  const { parseHermesOutput } = await import('../src/adapters/hermes.mjs');
  assert.equal(parseHermesOutput('{"type":"text","text":"done"}',0).ok,false);
  assert.equal(parseHermesOutput('{"type":"result","exit_code":0,"text":"{}"}',1).ok,false);
  assert.equal(parseHermesOutput('{"type":"result","exit_code":0,"text":"{}"}',0).ok,true);
});

test('主控凭证通过环境传入，不进入参数，个人 home 不被复用', async () => {
  const { buildHermesInvocation } = await import('../src/adapters/hermes.mjs');
  const invocation = buildHermesInvocation({cwd:process.cwd(),env:{MAGPIE_KEY:'private-test-key'}});
  assert.ok(!invocation.args.join(' ').includes('private-test-key'));
  assert.equal(invocation.env.OPENAI_API_KEY,'private-test-key');
  assert.match(invocation.env.HERMES_HOME,/[\\/]profiles[\\/]agis-[a-f0-9]{12}$/);
  assert.equal(invocation.env.HERMES_DISABLE_LAZY_INSTALLS,'1');
  assert.equal(invocation.transport,'runtime');
  assert.deepEqual(invocation.args.slice(0,3),['-I','-X','utf8']);
  assert.match(invocation.args.at(-1),/hermes-main\.py$/);
  assert.ok(!invocation.args.includes('--yolo'));
});

test('接力模型覆盖只写入本次 Hermes 调用环境', async () => {
  const { buildHermesInvocation } = await import('../src/adapters/hermes.mjs');
  const env = { AGIS_HERMES_MODEL: 'original-model', MAGPIE_KEY: 'private-test-key' };
  const invocation = buildHermesInvocation({ cwd: process.cwd(), env, model: 'relay-model' });
  assert.equal(invocation.env.AGIS_HERMES_INFERENCE_MODEL, 'relay-model');
  assert.equal(env.AGIS_HERMES_MODEL, 'original-model');
});
