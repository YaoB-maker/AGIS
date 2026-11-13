import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {captureWorkspaceIdentity,reconcileConnectionWork} from '../src/dispatch-recovery.mjs';
import {createDispatchStore} from '../src/dispatch-store.mjs';
import {createDispatchInput} from '../src/dispatch-contract.mjs';
import {createDispatcher} from '../src/dispatch.mjs';
import {createExecutionLeases} from '../src/execution-leases.mjs';

function fixture(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-dispatch-recovery-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const binding={driverId:'driver',driverVersion:'1',connectionId:'connection',revision:1,
    fingerprint:'frozen',nativeSessionId:'original-session',nativeTurnId:'original-turn'};
  const task={taskId:'task',cwd,workspaceIdentity:captureWorkspaceIdentity(cwd),snapshot:{},binding,
    attempt:{attemptId:'attempt'},status:'execution_unknown'};
  const proof={authoritative:true,readOnly:true,taskId:'task',attemptId:'attempt',binding,
    status:'completed',processReleased:true};
  return {cwd,task,proof,inspectRuntime:()=>({matches:true})};
}

test('recovery with no cross-process query stays unknown and never opens another driver',async t=>{
  const f=fixture(t);
  const result=await reconcileConnectionWork(f.task,{inspectRuntime:f.inspectRuntime});
  assert.equal(result.status,'unknown');
  assert.equal(result.reasonCode,'recovery_query_unsupported');
  assert.equal(result.processReleased,false);
});

test('recovery accepts terminal evidence only for the original attempt and native binding',async t=>{
  const f=fixture(t);
  const result=await reconcileConnectionWork(f.task,{inspectRuntime:f.inspectRuntime,queryExisting:async()=>f.proof});
  assert.equal(result.status,'succeeded');assert.equal(result.processReleased,true);
  for (const changed of [{...f.proof,attemptId:'new-attempt'},
    {...f.proof,binding:{...f.task.binding,nativeSessionId:'replacement'}},
    {...f.proof,authoritative:false}]) {
    const result=await reconcileConnectionWork(f.task,{inspectRuntime:f.inspectRuntime,queryExisting:async()=>changed});
    assert.equal(result.status,'unknown');assert.equal(result.processReleased,false);
  }
});

test('directory replacement and program upgrades prevent even read-only driver lookup',async t=>{
  const f=fixture(t);let queries=0;
  const queryExisting=async()=>{queries++;return f.proof;};
  const changed=await reconcileConnectionWork({...f.task,workspaceIdentity:{...f.task.workspaceIdentity,inode:'wrong'}},
    {inspectRuntime:f.inspectRuntime,queryExisting});
  assert.equal(changed.reasonCode,'workspace_binding_changed');
  const upgraded=await reconcileConnectionWork(f.task,{inspectRuntime:()=>({matches:false,reasonCode:'connection_runtime_changed'}),queryExisting});
  assert.equal(upgraded.reasonCode,'connection_runtime_changed');assert.equal(queries,0);
});

test('a reused PID or changed Gateway instance cannot release an unknown writer',async t=>{
  const f=fixture(t);
  f.task.binding={...f.task.binding,gatewayInstanceId:'gateway-one',gatewayEpoch:3,executionGeneration:2,
    processIdentity:{pid:123,startedAt:'original-start'}};
  const proof={...f.proof,binding:{...f.task.binding,processIdentity:{pid:123,startedAt:'reused-start'}}};
  assert.equal((await reconcileConnectionWork(f.task,{inspectRuntime:f.inspectRuntime,queryExisting:async()=>proof})).status,'unknown');
  proof.binding={...f.task.binding,gatewayInstanceId:'other-gateway'};
  assert.equal((await reconcileConnectionWork(f.task,{inspectRuntime:f.inspectRuntime,queryExisting:async()=>proof})).status,'unknown');
});

test('business completion and process release remain separate recovery evidence',async t=>{
  const f=fixture(t);
  const result=await reconcileConnectionWork(f.task,{inspectRuntime:f.inspectRuntime,
    queryExisting:async()=>({...f.proof,processReleased:false})});
  assert.equal(result.status,'succeeded');assert.equal(result.processReleased,false);
});

function persisted(t) {
  const f=fixture(t);
  const dispatchStore=createDispatchStore({cwd:f.cwd});
  const snapshot={connectionId:'connection',revision:1,driverId:'driver',driverVersion:'1',
    resolvedDriverVersion:'1',fingerprint:'frozen'};
  const input=createDispatchInput({requestId:'request',controllerWorkId:'parent',workspaceRoot:f.cwd,
    tasks:[{taskId:'task',role:'execute',connectionId:'connection',revision:1,goal:'Original work',
      allowedPaths:['src'],acceptance:['checked'],dependsOn:[],budgetMs:5000}]});
  const receipt=dispatchStore.beginBatch({ownerId:'owner',input,snapshots:[snapshot]});
  const taskId=receipt.taskIds[0];
  const leases=createExecutionLeases({cwd:f.cwd});
  const lease=leases.acquire({leaseId:`dispatch:${taskId}`,projectId:f.cwd,controllerId:'parent',mode:'write',allowedPaths:['src']});
  let starts=0,freezes=0;
  const driver={driverVersion:'1',async open(){return {status:'ready'};},async start(){starts++;return {terminal:{status:'completed'}};},
    async read(){return {events:[],cursor:0};},async close(){},async cancel(){return {confirmed:false};}};
  const drivers={resolveDriver:()=>driver};
  const registry={freezeConnection(){freezes++;throw new Error('connection has been deleted');}};
  const open=options=>createDispatcher({cwd:f.cwd,dispatchStore,leases,drivers,registry,inspectRuntime:f.inspectRuntime,...options});
  return {...f,dispatchStore,taskId,receipt,lease,leases,input,open,driver,starts:()=>starts,freezes:()=>freezes};
}

test('replaying an existing receipt survives connection deletion without refreezing its revision',async t=>{
  const f=persisted(t),dispatcher=f.open();
  const {schemaVersion,fingerprint,tasks,...input}=f.input;
  const raw={...input,tasks:tasks.map(({cwd,...task})=>task)};
  const replay=dispatcher.submit({userId:'owner'},raw);
  assert.deepEqual(replay,f.receipt);assert.equal(f.freezes(),0);
  await dispatcher.close();
});

test('a restarted attempted task reconciles the original call without another start',async t=>{
  const f=persisted(t);
  f.dispatchStore.updateTask(f.taskId,task=>{task.status='running';task.attempt={attemptId:'attempt'};task.binding=f.task.binding;});
  const dispatcher=f.open({queryExisting:async request=>({authoritative:true,readOnly:true,
    taskId:request.taskId,attemptId:request.attemptId,binding:request.binding,status:'completed',processReleased:true})});
  try {
    const result=await dispatcher.reconcile({userId:'owner'},f.taskId);
    assert.equal(result.status,'succeeded');assert.equal(f.starts(),0);
    assert.equal(f.leases.state(`dispatch:${f.taskId}`).status,'released');
  } finally {await dispatcher.close();}
});

test('unsupported recovery leaves the durable write lock unknown',async t=>{
  const f=persisted(t);
  f.dispatchStore.updateTask(f.taskId,task=>{task.status='waiting_user';task.attempt={attemptId:'attempt'};task.binding=f.task.binding;});
  const dispatcher=f.open();
  try {
    const result=await dispatcher.reconcile({userId:'owner'},f.taskId);
    assert.equal(result.status,'unknown');assert.equal(f.starts(),0);
    assert.equal(f.leases.state(`dispatch:${f.taskId}`).status,'unknown');
  } finally {await dispatcher.close();}
});

test('a lost permission ACK remains unknown and the same response is never sent again',async t=>{
  const f=persisted(t);let responds=0;
  f.driver.start=async()=>({nativeSessionId:'session',nativeTurnId:'turn',terminal:{status:'waiting_user'}});
  f.driver.read=async()=>({cursor:1,events:[{eventId:1,type:'user_request',promptId:'prompt',generation:1,
    sessionId:'session',turnId:'turn',options:['allow','deny']} ]});
  f.driver.continue=()=>new Promise(()=>{});
  f.driver.respond=async(_handle,response)=>{
    assert.equal(response.responseId,'answer');responds++;
    throw Object.assign(new Error('remote accepted but ACK was lost'),{code:'transport_lost'});
  };
  const dispatcher=f.open();
  const {schemaVersion,fingerprint,tasks,...input}=f.input;
  dispatcher.submit({userId:'owner'},{...input,tasks:tasks.map(({cwd,...task})=>task)});
  try {
    let task;
    for(let n=0;n<100;n++){
      task=dispatcher.get({userId:'owner'},f.taskId);
      if(task.status==='waiting_user')break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.equal(task.status,'waiting_user');
    const response={taskId:f.taskId,responseId:'answer',attemptId:task.attempt.attemptId,
      promptId:'prompt',generation:1,answer:{optionId:'allow'}};
    await assert.rejects(dispatcher.respond({userId:'owner'},response),{code:'transport_lost'});
    const repeated=await dispatcher.respond({userId:'owner'},response);
    assert.equal(repeated.status,'unknown');assert.equal(repeated.accepted,null);
    assert.equal(responds,1);
    await dispatcher.close();
    const reopened=f.open();
    try {
      assert.equal(reopened.getResponse({userId:'owner'},f.taskId,'answer').status,'unknown');
      assert.equal((await reopened.respond({userId:'owner'},response)).status,'unknown');
      assert.equal(responds,1);
    } finally {await reopened.close();}
  } finally {await dispatcher.close();}
});

test('a late waiting-user result cannot overwrite an already expired task',async t=>{
  const f=persisted(t);
  f.dispatchStore.updateTask(f.taskId,task=>{task.budgetMs=30;task.budget.maxMs=30;});
  f.driver.start=async()=>{
    await new Promise(resolve=>setTimeout(resolve,100));
    return {nativeSessionId:'session',nativeTurnId:'turn',terminal:{status:'waiting_user'}};
  };
  f.driver.continue=()=>new Promise(()=>{});
  const dispatcher=f.open();
  const {schemaVersion,fingerprint,tasks,...input}=f.input;
  dispatcher.submit({userId:'owner'},{...input,tasks:tasks.map(({cwd,...task})=>task)});
  try {
    await new Promise(resolve=>setTimeout(resolve,180));
    assert.equal(dispatcher.get({userId:'owner'},f.taskId).status,'execution_unknown');
    assert.equal(f.leases.state(`dispatch:${f.taskId}`).status,'unknown');
  } finally {await dispatcher.close();}
});
