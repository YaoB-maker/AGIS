import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createClaudeCliDriver} from '../src/agents/drivers/claude-cli.mjs';

const fixture=fileURLToPath(new URL('./fixtures/agents/claude-cli.mjs',import.meta.url));
const sessionId='11111111-1111-4111-8111-111111111111';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function descriptor(patch={}) {
  return {schemaVersion:1,id:'claude-native',revision:1,displayName:'Claude Code',
    kind:'agent',enabled:true,allowedRoles:['execute'],driverId:'claude-cli',driverVersion:'1',
    transport:'stdio',launch:{executable:process.execPath,args:[fixture],envRefs:{}},...patch};
}
function snapshot(patch={}) {
  return {connection:descriptor(patch),driverVersion:'1',fingerprint:'claude-fp',allowedRoles:['execute']};
}
function workspace(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-claude-cli-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  return cwd;
}
async function open(t,{patch={},envPatch={}}={}) {
  const driver=createClaudeCliDriver();
  const base=snapshot(patch);
  base.connection.launch={...base.connection.launch,
    envRefs:{...base.connection.launch.envRefs,
      ...Object.fromEntries(Object.keys(envPatch).map(key=>[key,`env:${key}`]))}};
  const handle=await driver.open(base,{cwd:process.cwd(),env:{...process.env,...envPatch},
    signal:new AbortController().signal});
  t.after(()=>driver.close(handle));
  return {driver,handle};
}
function logPath(t) {
  return path.join(workspace(t),'claude.jsonl');
}

test('打开CLI只确认入口就绪，不伪造协议握手',async t=>{
  const {driver,handle}=await open(t);
  assert.equal(handle.status,'ready');
  assert.equal(handle.reasonCode,'cli_entry_ready');
  assert.deepEqual(handle.capabilities,{
    streaming:true,
    structuredResult:true,
    resume:true,
    interactiveApproval:false,
    liveReconcile:false,
  });
  assert.equal((await driver.read(handle,{cursor:0})).terminal,false);
});

test('stream事件只提供进度，最终result与退出状态共同形成completed',{timeout:15000},async t=>{
  const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'success'}});
  const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'实现说明'});
  assert.equal(run.nativeSessionId,sessionId);
  assert.equal(run.nativeTurnId,null);
  assert.equal(run.terminal.status,'completed');
  assert.equal(run.terminal.reasonCode,null);
  const page=await driver.read(handle,{cursor:0});
  assert.equal(page.gap,false);
  assert.ok(page.events.some(event=>event.type==='session'&&event.sessionId===sessionId));
  assert.ok(page.events.some(event=>event.type==='message_delta'&&event.text.includes('你好')));
  assert.ok(page.events.some(event=>event.type==='tool'&&event.toolType==='tool_use'&&event.toolCallId==='tool-1'));
  assert.ok(page.events.some(event=>event.type==='tool'&&event.toolType==='tool_result'&&event.toolCallId==='tool-1'));
  assert.ok(page.events.some(event=>event.type==='usage'&&event.totalCostUsd===0));
  assert.equal(page.events.filter(event=>event.type==='terminal').length,1);
  assert.equal(page.events.filter(event=>event.type==='message_delta').map(event=>event.text).join(''),'你好，世界');
});

test('续聊传原生session ID，且不覆盖原生model、provider或权限配置',{timeout:15000},async t=>{
  const log=logPath(t);
  const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'success',CLAUDE_LOG:log}});
  await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',sessionId,prompt:'继续'});
  const record=fs.readFileSync(log,'utf8').trim().split(/\r?\n/).map(JSON.parse).at(-1);
  assert.deepEqual(record.args.slice(0,5),['-p','--output-format','stream-json','--verbose','--include-partial-messages']);
  assert.deepEqual(record.args.slice(5),['--resume',sessionId]);
  assert.equal(record.stdin,'继续');
  for(const forbidden of ['--permission-mode','--dangerously-skip-permissions','--model','--settings',
    '--bare','--tools','--mcp-config','--allowedTools','--disallowedTools'])
    assert.ok(!record.args.includes(forbidden),forbidden);
});

test('退出0但result失败仍为failed，成功result不能掩盖非零退出',{timeout:15000},async t=>{
  {
    const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'result-fail'}});
    const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'失败'});
    assert.equal(run.terminal.status,'failed');
    assert.match(run.terminal.reasonCode,/error_max_turns/);
  }
  {
    const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'exit-7'}});
    const run=await driver.start(handle,{taskId:'t2',attemptId:'a2',requestId:'r2',prompt:'退出异常'});
    assert.equal(run.terminal.status,'failed');
    assert.equal(run.terminal.reasonCode,'process_exit_7');
  }
});

test('缺少result不因退出0而成功，异常退出映射interrupted',{timeout:15000},async t=>{
  {
    const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'missing-result'}});
    const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'缺终态'});
    assert.equal(run.terminal.status,'unknown');
    assert.equal(run.terminal.reasonCode,'missing_result');
  }
  {
    const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'crash'}});
    const run=await driver.start(handle,{taskId:'t2',attemptId:'a2',requestId:'r2',prompt:'崩溃'});
    assert.equal(run.terminal.status,'interrupted');
    assert.equal(run.terminal.reasonCode,'process_exited');
    const page=await driver.read(handle,{cursor:0});
    const terminalIndex=page.events.findLastIndex(event=>event.type==='terminal');
    assert.equal(page.events[terminalIndex].status,'interrupted');
    assert.equal(page.events[terminalIndex].reasonCode,'process_exited');
  }
});

test('取消等待进程树释放并确认，终态区分cancelled与agent成功',{timeout:15000},async t=>{
  const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'slow'}});
  const running=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'慢任务'});
  await sleep(50);
  const receipt=await driver.cancel(handle,{sessionId});
  assert.equal(receipt.requested,true);
  assert.equal(receipt.acknowledged,false);
  assert.equal(receipt.confirmed,true);
  assert.equal(receipt.evidence,'process_tree_released');
  const run=await running;
  assert.equal(run.terminal.status,'interrupted');
  assert.equal(run.terminal.reasonCode,'cancelled');
});

test('permission_denied只记录原生拒绝，不伪造可回应审批',{timeout:15000},async t=>{
  const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'permission-denied'}});
  const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'需要权限'});
  assert.equal(run.terminal.status,'completed');
  const page=await driver.read(handle,{cursor:0});
  assert.ok(page.events.some(event=>event.type==='progress'&&event.event==='permission_denied'));
  assert.ok(!page.events.some(event=>event.type==='user_request'));
  await assert.rejects(driver.respond(handle,{sessionId,promptId:'permission-1',generation:1,
    answer:'allow-once'}),error=>error.code==='capability_missing');
});

test('纯CLI不提供运行中查询，reconcile明确capability_missing',{timeout:15000},async t=>{
  const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'slow'}});
  const running=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'慢任务'});
  await sleep(30);
  const state=await driver.reconcile(handle,{nativeSessionId:sessionId});
  assert.equal(state.status,'unknown');
  assert.equal(state.reasonCode,'capability_missing');
  await driver.cancel(handle,{sessionId});
  await running;
});

test('UTF-8拆包、终态迟到事件和非法游标保持可解释',{timeout:15000},async t=>{
  {
    const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'utf8'}});
    const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'UTF-8'});
    assert.equal(run.terminal.status,'completed');
    const page=await driver.read(handle,{cursor:0});
    assert.ok(page.events.some(event=>event.type==='message_delta'&&event.text.includes('汉字')));
    const gap=await driver.read(handle,{cursor:99999});
    assert.equal(gap.gap,true);
    assert.equal(gap.events.length,0);
  }
  {
    const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'late-after-result'}});
    const run=await driver.start(handle,{taskId:'t2',attemptId:'a2',requestId:'r2',prompt:'迟到'});
    assert.equal(run.terminal.status,'completed');
    await sleep(20);
    const page=await driver.read(handle,{cursor:0});
    const terminal=page.events.findLastIndex(event=>event.type==='terminal');
    const late=page.events.findLastIndex(event=>event.type==='message_delta'&&event.text==='late');
    assert.ok(terminal>=0);
    assert.ok(late<0||late<terminal);
  }
});

test('非法JSON帧和超限帧终止协议且不伪成功',{timeout:15000},async t=>{
  {
    const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'malformed'}});
    const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'坏帧'});
    assert.equal(run.terminal.status,'unknown');
    assert.equal(run.terminal.reasonCode,'invalid_json_frame');
  }
  {
    const {driver,handle}=await open(t,{envPatch:{CLAUDE_SCENARIO:'large-frame'}});
    const run=await driver.start(handle,{taskId:'t2',attemptId:'a2',requestId:'r2',prompt:'大帧'});
    assert.equal(run.terminal.status,'unknown');
    assert.equal(run.terminal.reasonCode,'frame_too_large');
  }
});

test('Claude launch参数不能携带协议或原生配置覆盖',async t=>{
  const {driver,handle}=await open(t,{patch:{launch:{executable:process.execPath,
    args:[fixture,'--permission-mode','bypassPermissions'],envRefs:{}}}});
  assert.equal(handle.status,'unsupported');
  assert.equal(handle.reasonCode,'configuration_override_forbidden');
});

test('旧Claude适配器默认不再传bypassPermissions',async()=>{
  const {buildClaudeArgs}=await import('../src/adapters/claude.mjs');
  const defaults=buildClaudeArgs();
  assert.deepEqual(defaults,['-p','--output-format','json']);
  assert.ok(!defaults.includes('--permission-mode'));
  assert.deepEqual(buildClaudeArgs({permissionMode:'manual'}),[
    '-p','--output-format','json','--permission-mode','manual',
  ]);
});
