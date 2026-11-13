import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createCodexAppServerDriver,createCodexExecProfile} from '../src/agents/drivers/codex-app-server.mjs';

const fixture=fileURLToPath(new URL('./fixtures/agents/codex-app-server.mjs',import.meta.url));

function descriptor(patch={}) {
  return {schemaVersion:1,id:'codex-native',revision:1,displayName:'Codex',
    kind:'agent',enabled:true,allowedRoles:['execute'],driverId:'codex-app-server',driverVersion:'1',
    transport:'stdio',launch:{executable:process.execPath,args:[fixture,'app-server','--listen','stdio://'],
      envRefs:{}},...patch};
}
function snapshot(patch={}) {
  return {connection:descriptor(patch),driverVersion:'1',fingerprint:'codex-fp',allowedRoles:['execute']};
}
function workspace(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-codex-rpc-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  return cwd;
}
async function open(t,patch={},envPatch={},options={}) {
  const driver=createCodexAppServerDriver();
  const base=snapshot(patch);
  base.connection.launch={
    ...base.connection.launch,
    envRefs:{...base.connection.launch.envRefs,
      ...Object.fromEntries(Object.keys(envPatch).map(key=>[key,`env:${key}`]))},
  };
  const handle=await driver.open(base,{cwd:process.cwd(),env:{...process.env,...envPatch},
    signal:new AbortController().signal,...options});
  t.after(()=>driver.close(handle));
  return {driver,handle};
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('initialize完成后发送initialized，线程与回合使用原生ID并保留delta',{timeout:15000},async t=>{
  const log=path.join(workspace(t),'requests.jsonl');
  const {driver,handle}=await open(t,{launch:{...descriptor().launch,
    envRefs:{CODEX_REQUEST_LOG:'env:CODEX_REQUEST_LOG'}}},{CODEX_REQUEST_LOG:log});
  assert.equal(handle.status,'handshake_ok');
  assert.equal(handle.agentInfo.userAgent,'fake-codex/0.167.0');
  const session=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1'});
  assert.equal(session.nativeSessionId,'thread-1');
  const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',
    sessionId:session.nativeSessionId,prompt:'hello'});
  assert.equal(run.nativeTurnId,'turn-1');
  assert.equal(run.terminal.status,'completed');
  const read=await driver.read(handle,{cursor:0});
  const reply=read.events.filter(event=>event.type==='message_delta').map(event=>event.text).join('');
  assert.ok(reply.includes('reply:hello'));
  const messages=fs.readFileSync(log,'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const initialized=messages.findIndex(message=>message.method==='initialized');
  const threadStart=messages.findIndex(message=>message.method==='thread/start');
  assert.ok(initialized>=0&&initialized<threadStart);
  for(const message of messages) {
    assert.equal(message.jsonrpc,undefined);
    if(message.method==='thread/start')
      assert.deepEqual(Object.keys(message.params).sort(),['cwd']);
    if(message.method==='thread/resume')
      assert.deepEqual(Object.keys(message.params).sort(),['cwd','threadId']);
    if(message.method==='turn/start')
      assert.deepEqual(Object.keys(message.params).sort(),['input','threadId']);
  }
});

test('已有原生线程时使用thread/resume继续回合',{timeout:15000},async t=>{
  const {driver,handle}=await open(t);
  const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',
    sessionId:'thread-existing',prompt:'continue'});
  assert.equal(run.nativeSessionId,'thread-existing');
  assert.equal(run.terminal.status,'completed');
});

test('初始化RPC超时只约束握手并稳定分类',{timeout:15000},async t=>{
  const {handle}=await open(t,{},{CODEX_INIT_DELAY:'1'},{timeoutMs:100});
  assert.equal(handle.status,'unknown');
  assert.equal(handle.reasonCode,'initialize_failed');
});

test('握手成功后原RPC时限不会终止仍在运行的app-server',{timeout:15000},async t=>{
  const {driver,handle}=await open(t,{},{},{timeoutMs:1000});
  await sleep(1200);
  assert.equal(handle.status,'handshake_ok');
  assert.equal(handle.processExit,null);
  const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',
    sessionId:'thread-existing',prompt:'after-handshake'});
  assert.equal(run.terminal.status,'completed');
});

test('completed、failed和进程异常退出严格映射终态',{timeout:15000},async t=>{
  {
    const {driver,handle}=await open(t);
    const result=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'fail-turn'});
    assert.equal(result.terminal.status,'failed');
    assert.match(result.terminal.reasonCode,/synthetic_failure/);
  }
  {
    const {driver,handle}=await open(t,{},{CODEX_CRASH_ON_TURN:'1'});
    const result=await driver.start(handle,{taskId:'t2',attemptId:'a2',requestId:'r2',prompt:'crash'});
    assert.equal(result.terminal.status,'interrupted');
    assert.equal(result.terminal.reasonCode,'process_exited');
  }
});

test('命令、文件和权限审批通过原生JSON-RPC回应，权限只授予请求子集',{timeout:20000},async t=>{
  for(const [prompt,choice] of [['approval-command','accept'],['approval-file','decline']]) {
    const {driver,handle}=await open(t);
    const running=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt});
    let request;
    for(let i=0;i<50&&!request;i++) {
      await sleep(10);
      request=(await driver.read(handle,{cursor:0})).events.find(event=>event.type==='user_request');
    }
    assert.ok(request);
    await assert.rejects(driver.respond(handle,{...request,generation:request.generation-1,answer:choice}),/generation|stale/i);
    const receipt=await driver.respond(handle,{...request,answer:choice});
    assert.equal(receipt.accepted,true);
    assert.equal((await running).terminal.status,'completed');
    await assert.rejects(driver.respond(handle,{...request,answer:choice}),/stale|active/i);
  }
  {
    const {driver,handle}=await open(t);
    const running=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'approval-permissions'});
    let early=null;
    for(let i=0;i<50&&!early;i++) {
      await sleep(10);
      early=(await driver.read(handle,{cursor:0})).events.find(event=>event.type==='user_request');
    }
    assert.ok(early);
    const earlyReceipt=await driver.respond(handle,{...early,
      answer:{permissions:{network:{enabled:false}},scope:'turn'}});
    assert.equal(earlyReceipt.accepted,true);
    assert.equal((await running).terminal.status,'completed');
  }
  {
    const {driver,handle}=await open(t);
    const running=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'approval-permissions'});
    let request;
    for(let i=0;i<50&&!request;i++) {
      await sleep(10);
      request=(await driver.read(handle,{cursor:0})).events.find(event=>event.type==='user_request');
    }
    assert.ok(request);
    const extra={fileSystem:{write:['C:\\workspace\\allowed','C:\\outside']},network:{enabled:false}};
    await assert.rejects(driver.respond(handle,{...request,
      answer:{permissions:extra,scope:'turn'}}),/subset|permission/i);
    const subset={fileSystem:{write:['C:\\workspace\\allowed']}};
    const receipt=await driver.respond(handle,{...request,answer:{permissions:subset,scope:'turn'}});
    assert.equal(receipt.accepted,true);
    assert.equal((await running).terminal.status,'completed');
  }
});

test('interrupt请求ACK不等于停止，收到interrupted终态后才确认',{timeout:15000},async t=>{
  {
    const {driver,handle}=await open(t);
    const running=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'慢任务'});
    await sleep(30);
    const state=await driver.read(handle,{cursor:0});
    const threadId=state.events.find(event=>event.type==='session')?.sessionId;
    const turnId=state.events.find(event=>event.type==='turn')?.turnId;
    assert.equal(threadId,'thread-1');
    assert.equal(turnId,'turn-1');
    const receipt=await driver.cancel(handle,{threadId,turnId});
    assert.equal(receipt.requested,true);
    assert.equal(receipt.acknowledged,true);
    assert.equal(receipt.confirmed,false);
    const result=await running;
    assert.equal(result.terminal.status,'interrupted');
  }
  {
    const {driver,handle}=await open(t,{},{CODEX_IGNORE_INTERRUPT:'1'});
    const running=driver.start(handle,{taskId:'t2',attemptId:'a2',requestId:'r2',prompt:'慢任务'});
    await sleep(30);
    const state=await driver.read(handle,{cursor:0});
    const receipt=await driver.cancel(handle,{threadId:'thread-1',turnId:'turn-1'});
    assert.equal(receipt.confirmed,false);
    const after=await driver.read(handle,{cursor:state.cursor});
    assert.equal(after.terminal,false);
    await driver.close(handle);
    await running.catch(()=>{});
  }
});

test('非法游标报告gap，终态后的迟到delta不能改写终态',{timeout:15000},async t=>{
  const {driver,handle}=await open(t,{},{CODEX_LATE_EVENT:'1'});
  const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'late'});
  assert.equal(run.terminal.status,'completed');
  await sleep(20);
  const page=await driver.read(handle,{cursor:9999});
  assert.equal(page.gap,true);
  assert.equal(page.events.length,0);
  const all=await driver.read(handle,{cursor:0});
  const terminalIndex=all.events.findLastIndex(event=>event.type==='terminal');
  const lateIndex=all.events.findLastIndex(event=>event.type==='message_delta'&&event.text==='late');
  assert.ok(terminalIndex>=0);
  assert.ok(lateIndex<0||lateIndex<terminalIndex);
});

test('已回应审批收到原生resolved后产生user_settled，旧响应不能再次提交',{timeout:15000},async t=>{
  const {driver,handle}=await open(t);
  const running=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'approval-command'});
  let request;
  for(let i=0;i<50&&!request;i++) {
    await sleep(10);
    request=(await driver.read(handle,{cursor:0})).events.find(event=>event.type==='user_request');
  }
  assert.ok(request);
  await driver.respond(handle,{...request,answer:'accept'});
  await running;
  const page=await driver.read(handle,{cursor:0});
  assert.ok(page.events.some(event=>event.type==='user_settled'&&event.promptId===request.promptId));
  assert.equal(handle.pendingApprovals.size,0);
});

test('错误初始化和帧超限稳定分类，不伪握手',{timeout:15000},async t=>{
  {
    const {driver,handle}=await open(t,{},{CODEX_BAD_INITIALIZE:'1'});
    assert.equal(handle.status,'protocol_mismatch');
    assert.equal(handle.reasonCode,'protocol_mismatch');
  }
  {
    const {driver,handle}=await open(t,{},{CODEX_LARGE_FRAME:'1'});
    assert.equal(handle.status,'protocol_mismatch');
    assert.equal(handle.reasonCode,'frame_too_large');
  }
});

test('UTF-8长消息按JSONL边界解析，事件有界可重读',{timeout:15000},async t=>{
  const {driver,handle}=await open(t);
  const result=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',prompt:'utf8'});
  assert.equal(result.terminal.status,'completed');
  const page=await driver.read(handle,{cursor:0});
  assert.ok(page.events.some(event=>event.type==='message_delta'&&event.text.includes('汉字')));
  assert.ok(Buffer.byteLength(JSON.stringify(page.events))<2*1024*1024);
});

test('exec --json兼容profile明确能力受限，不冒充app-server交互',()=>{
  const profile=createCodexExecProfile();
  assert.equal(profile.driverId,'codex-exec-json');
  assert.equal(profile.capabilities.interactiveApproval,false);
  assert.equal(profile.capabilities.resume,false);
  assert.equal(profile.capabilities.streaming,false);
  assert.equal(profile.capabilities.agentCalls,true);
});
