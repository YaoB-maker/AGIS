import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createAcpDriver} from '../src/agents/drivers/acp.mjs';

const fixture=fileURLToPath(new URL('./fixtures/agents/acp-agent.mjs',import.meta.url));
function descriptor(name,patch={}) {
  return {schemaVersion:1,id:`id-${name}`,revision:1,displayName:name,kind:'agent',enabled:true,
    allowedRoles:['execute'],driverId:'acp-stdio',driverVersion:'1',transport:'stdio',
    launch:{executable:process.execPath,args:[fixture],envRefs:{AGENT_NAME:`env:${name.toUpperCase()}_AGENT`}},
    ...patch};
}
function env(name,patch={}) {
  return {...process.env,[`${name.toUpperCase()}_AGENT`]:name,...patch};
}

test('同一ACP驱动运行两个未知品牌，不按品牌分支',async t=>{
  const driver=createAcpDriver();
  const reports=await Promise.all(['future-a','future-b'].map(async name=>{
    const snapshot={connection:descriptor(name),driverVersion:'1',fingerprint:`fp-${name}`,allowedRoles:['execute']};
    const handle=await driver.open(snapshot,{cwd:process.cwd(),env:env(name),signal:new AbortController().signal});
    t.after(()=>driver.close(handle));
    assert.equal(handle.agentInfo.name,name);
    assert.equal(handle.nativeSessionId,null);
    const session=await driver.start(handle,{taskId:`t-${name}`,attemptId:`a-${name}`,requestId:`r-${name}`});
    assert.equal(session.nativeSessionId,`session-${name}`);
    return {handle,session};
  }));
  assert.equal(reports.length,2);
  assert.notEqual(reports[0].session.nativeSessionId,reports[1].session.nativeSessionId);
});

test('session/new、prompt、update和结果终态分开，会话可继续',{timeout:15000},async t=>{
  const driver=createAcpDriver();
  const handle=await driver.open({connection:descriptor('continue'),driverVersion:'1',fingerprint:'fp',allowedRoles:['execute']},
    {cwd:process.cwd(),env:env('continue'),signal:new AbortController().signal});
  t.after(()=>driver.close(handle));
  const session=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1'});
  assert.equal(session.nativeSessionId,'session-continue');
  const first=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',sessionId:session.nativeSessionId,
    prompt:[{type:'text',text:'第一问'}]});
  assert.equal(first.terminal.status,'completed');
  const events=await driver.read(handle,{sessionId:session.nativeSessionId,cursor:0});
  assert.ok(events.events.some(event=>event.type==='message_delta'));
  const second=await driver.start(handle,{taskId:'t2',attemptId:'a2',requestId:'r2',sessionId:session.nativeSessionId,
    prompt:[{type:'text',text:'第二问'}]});
  assert.equal(second.terminal.status,'completed');
});

test('权限回应只来自仍有效的原生请求，旧代次拒绝',{timeout:15000},async t=>{
  const driver=createAcpDriver();
  const handle=await driver.open({connection:descriptor('permission',{launch:{executable:process.execPath,
    args:[fixture],envRefs:{AGENT_NAME:'env:PERMISSION_AGENT',AGENT_REQUIRE_PERMISSION:'env:PERMISSION_REQUIRED'}}}),
    driverVersion:'1',fingerprint:'fp',allowedRoles:['execute']},
    {cwd:process.cwd(),env:env('permission',{PERMISSION_REQUIRED:'1'}),signal:new AbortController().signal});
  t.after(()=>driver.close(handle));
  const session=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1'});
  const run=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',sessionId:session.nativeSessionId,
    prompt:[{type:'text',text:'需要权限'}]});
  await new Promise(resolve=>setTimeout(resolve,30));
  const events=await driver.read(handle,{sessionId:session.nativeSessionId,cursor:0});
  const request=events.events.find(event=>event.type==='user_request');
  assert.ok(request);
  await assert.rejects(driver.respond(handle,{...request,generation:request.generation-1,answer:'allow-once'}),/generation|stale/i);
  const receipt=await driver.respond(handle,{...request,answer:'allow-once'});
  assert.equal(receipt.accepted,true);
  const continued=await driver.continue(handle,await run);
  assert.equal(continued.terminal.status,'completed');
});

test('取消只有ACK但进程仍在时必须保持running，终态不可伪造',{timeout:15000},async t=>{
  const driver=createAcpDriver();
  const handle=await driver.open({connection:descriptor('cancel',{launch:{executable:process.execPath,
    args:[fixture],envRefs:{AGENT_NAME:'env:CANCEL_AGENT',AGENT_CANCEL_IGNORES:'env:CANCEL_IGNORE'}}}),
    driverVersion:'1',fingerprint:'fp',allowedRoles:['execute']},
    {cwd:process.cwd(),env:env('cancel',{CANCEL_IGNORE:'1'}),signal:new AbortController().signal});
  t.after(()=>driver.close(handle));
  const session=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1'});
  const run=driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',sessionId:session.nativeSessionId,
    prompt:[{type:'text',text:'慢任务'}],delay:1000});
  await new Promise(resolve=>setTimeout(resolve,30));
  const receipt=await driver.cancel(handle,{sessionId:session.nativeSessionId});
  assert.equal(receipt.requested,true);
  assert.equal(receipt.acknowledged,true);
  assert.equal(receipt.confirmed,false);
  const read=await driver.read(handle,{sessionId:session.nativeSessionId,cursor:0});
  assert.equal(read.terminal,false);
  await driver.close(handle);
  await run.catch(()=>{});
});

test('协议版本不兼容和进程异常退出保留稳定原因',async t=>{
  const driver=createAcpDriver();
  const bad=descriptor('bad',{launch:{executable:process.execPath,args:[fixture],envRefs:{AGENT_NAME:'env:BAD_AGENT'}}});
  const handle=await driver.open({connection:bad,driverVersion:'1',fingerprint:'fp',allowedRoles:['execute']},
    {cwd:process.cwd(),env:env('bad'),signal:new AbortController().signal,protocolVersion:2});
  t.after(()=>driver.close(handle));
  assert.equal(handle.status,'protocol_mismatch');
  assert.equal(handle.reasonCode,'protocol_mismatch');
});

test('UTF-8拆包和长消息仍按NDJSON边界解析',{timeout:15000},async t=>{
  const driver=createAcpDriver();
  const handle=await driver.open({connection:descriptor('utf8'),
    driverVersion:'1',fingerprint:'fp',allowedRoles:['execute']},
    {cwd:process.cwd(),env:env('utf8'),signal:new AbortController().signal});
  t.after(()=>driver.close(handle));
  const session=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1'});
  const text='汉字'.repeat(20000);
  const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',
    sessionId:session.nativeSessionId,prompt:[{type:'text',text}]});
  assert.equal(run.terminal.status,'completed');
  const read=await driver.read(handle,{cursor:0});
  assert.ok(read.events.some(event=>event.type==='message_delta'&&event.text.includes('汉字')));
});

test('进程异常退出立即拒绝挂起prompt，不等待两分钟超时',{timeout:15000},async t=>{
  const driver=createAcpDriver();
  const crash=descriptor('crash',{launch:{executable:process.execPath,args:[fixture],
    envRefs:{AGENT_NAME:'env:CRASH_AGENT',AGENT_CRASH_ON_PROMPT:'env:CRASH_PROMPT'}}});
  const handle=await driver.open({connection:crash,driverVersion:'1',fingerprint:'fp',allowedRoles:['execute']},
    {cwd:process.cwd(),env:env('crash',{CRASH_PROMPT:'1'}),signal:new AbortController().signal});
  t.after(()=>driver.close(handle));
  const session=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1'});
  const started=Date.now();
  const run=await driver.start(handle,{taskId:'t1',attemptId:'a1',requestId:'r1',
    sessionId:session.nativeSessionId,prompt:[{type:'text',text:'崩溃'}]});
  assert.equal(run.terminal.status,'interrupted');
  assert.equal(run.terminal.reasonCode,'process_exited');
  assert.ok(Date.now()-started<5000);
});
