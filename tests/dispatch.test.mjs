import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDispatchService} from '../src/dispatch.mjs';
import {openDispatchStore} from '../src/dispatch-store.mjs';
import {saveRecord} from '../src/project-store.mjs';

function fixture(t,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agis-dispatch-'));
  const cwd=path.join(root,'host'),workspace=path.join(root,'project');
  fs.mkdirSync(cwd);fs.mkdirSync(workspace);fs.mkdirSync(path.join(workspace,'src'));
  const context={controllerWorkId:'controller-1',sessionId:'session-1',admissionId:'admission-1',workspaceRoot:workspace,authorization:{id:'approval-1',revision:1,policyHash:'policy-1',allowedAdapters:['writer'],allowedPaths:['src'],acceptance:['original acceptance'],maxTaskMs:1000,maxCalls:8,maxActiveMs:10000},callsUsed:0,activeMs:0,reservedMs:0};
  const task={id:'t1',role:'execute',goal:'Implement exactly the approved task',adapterId:'writer',allowedPaths:['src/out.mjs'],acceptance:['new check'],dependsOn:[],budgetMs:1000};
  const input={protocolVersion:1,requestId:'req-1',authorizationId:'approval-1',tasks:[task]};
  const adapters=[{id:'writer',roleCapabilities:['execute','verify'],run:()=>{throw Error('real runner must not be called');}}];
  const services=[];let calls=0;
  function open(overrides={}){const service=createDispatchService({cwd,adapters,executeTask:async()=>{calls++;return {status:'ok',summary:'stub result',evidence:{commands:['fixture'],changedFiles:[]}};},...options,...overrides});services.push(service);return service;}
  t.after(async()=>{await Promise.all(services.map(s=>s.close()));fs.rmSync(root,{recursive:true,force:true});});
  return {root,cwd,workspace,context,input,task,open,calls:()=>calls};
}
const done=async(service,ctx,id)=>{for(let i=0;i<100;i++){const r=await service.wait(ctx,id,{timeoutMs:50});if(['succeeded','failed','cancelled','execution_unknown'].includes(r.status))return r;}throw Error('fixture did not settle');};
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}

test('cached controller views cannot bypass persistence or closed-service gates',async t=>{
  const f=fixture(t);let failWrites=false;
  const s=f.open({saveState:(file,value)=>{
    if(failWrites)throw new Error('synthetic persistence failure');
    return saveRecord(file,value);
  }});
  const receipt=s.submit(f.input,f.context);
  await done(s,f.context,receipt.batchId);
  assert.equal(s.getControllerView('controller-1').dispatchStatus,'succeeded');

  failWrites=true;
  assert.throws(()=>s.submit({...f.input,requestId:'req-after-failure'},f.context),/synthetic persistence failure/);
  assert.throws(()=>s.getControllerView('controller-1'),e=>e.code==='persistence_failed');
  assert.throws(()=>s.listByController('controller-1'),e=>e.code==='persistence_failed');

  await s.close();
  assert.throws(()=>s.getControllerView('controller-1'),e=>e.code==='service_closed');
});

test('explicit adapter dispatch is durable, deduplicated and not independently accepted',async t=>{
  const f=fixture(t),s=f.open(),receipt=s.submit(f.input,f.context);
  assert.equal(receipt.accepted,true);assert.equal(receipt.status,'queued');
  assert.equal(s.usage(f.context).callsUsed,1);assert.equal(s.usage(f.context).reservedMs,1000);
  assert.equal(s.submit(f.input,f.context).batchId,receipt.batchId);
  const r=await done(s,f.context,receipt.batchId);
  assert.equal(f.calls(),1);assert.equal(r.status,'succeeded');
  assert.equal(s.usage(f.context).callsUsed,1);assert.equal(s.usage(f.context).reservedMs,0);
  assert.equal(r.tasks[0].adapterId,'writer');assert.equal(r.verificationStatus,'not_verified');
  assert.equal(r.tasks[0].result.summary,'stub result');
  const eventIds=r.events.map(e=>e.eventId);assert.deepEqual(eventIds,[...eventIds].sort((a,b)=>a-b));
  await s.close();const next=f.open();
  assert.equal(next.submit(f.input,{...f.context,callsUsed:8}).batchId,receipt.batchId);
  assert.equal(f.calls(),1);assert.equal(next.get(f.context,receipt.batchId).status,'succeeded');
});

test('independent verification binds a frozen manifest and signs the batch only after a parsed pass',async t=>{
  const f=fixture(t),reviewer={id:'reviewer',roleCapabilities:['verify'],run:()=>{throw Error('fixture runner');}};
  const verify={...f.task,id:'v1',role:'verify',adapterId:'reviewer',dependsOn:['t1'],sourceTaskIds:['t1']};
  const s=f.open({
    adapters:[{id:'writer',roleCapabilities:['execute'],run:()=>{}},reviewer],
    executeTask:async({task})=>{
      if(task.id==='t1'){
        fs.writeFileSync(path.join(f.workspace,'src','out.mjs'),'export const ok = true;\n');
      }else{
        assert.equal(fs.readFileSync(path.join(f.workspace,'src','out.mjs'),'utf8'),'export const ok = true;\n');
      }
      return task.role==='verify'
        ? {status:'ok',verdict:'pass',reason:'file content matches',evidence:{changedFiles:[],commands:[]}}
        : {status:'ok',summary:'created file',evidence:{changedFiles:['src/out.mjs'],commands:[]}};
    },
  });
  const context={...f.context,authorization:{...f.context.authorization,allowedAdapters:['writer','reviewer']}};
  const receipt=s.submit({...f.input,tasks:[f.task,verify]},context);
  const result=await done(s,context,receipt.batchId);
  assert.equal(result.status,'succeeded');
  assert.equal(result.verificationStatus,'pass');
  assert.equal(result.verification.taskId,'v1');
  assert.deepEqual(result.verification.sourceTaskIds,['t1']);
  assert.match(result.verification.manifestHash,/^[a-f0-9]{64}$/);
  assert.equal(result.verification.beforeHash,result.verification.afterHash);
  assert.deepEqual(result.verification.changedFiles,[]);
  assert.equal(result.verification.evidenceRef.kind,'dispatch_verification');
  assert.match(result.verification.evidenceRef.sha256,/^[a-f0-9]{64}$/);
  assert.match(result.tasks[0].manifestHash,/^[a-f0-9]{64}$/);
});

test('verification cannot sign pass after changing the business workspace',async t=>{
  const f=fixture(t),reviewer={id:'reviewer',roleCapabilities:['verify'],run:()=>{throw Error('fixture runner');}};
  const verify={...f.task,id:'v1',role:'verify',adapterId:'reviewer',dependsOn:['t1'],sourceTaskIds:['t1']};
  const s=f.open({
    adapters:[{id:'writer',roleCapabilities:['execute'],run:()=>{}},reviewer],
    executeTask:async({task})=>{
      if(task.id==='t1')fs.writeFileSync(path.join(f.workspace,'src','out.mjs'),'original\n');
      else fs.writeFileSync(path.join(f.workspace,'src','out.mjs'),'tampered\n');
      return task.role==='verify'
        ? {status:'ok',verdict:'pass',reason:'claimed pass after modifying',evidence:{changedFiles:[],commands:[]}}
        : {status:'ok',summary:'created file',evidence:{changedFiles:['src/out.mjs'],commands:[]}};
    },
  });
  const context={...f.context,authorization:{...f.context.authorization,allowedAdapters:['writer','reviewer']}};
  const receipt=s.submit({...f.input,tasks:[f.task,verify]},context);
  const result=await done(s,context,receipt.batchId);
  assert.equal(result.status,'failed');
  assert.equal(result.verificationStatus,'failed');
  assert.equal(result.verification.integrityChecked,true);
  assert.deepEqual(result.verification.changedFiles,['src/out.mjs']);
  assert.match(result.verification.reason,/改动/);
});

test('verification without a parseable verdict fails closed',async t=>{
  const f=fixture(t),reviewer={id:'reviewer',roleCapabilities:['verify'],run:()=>{throw Error('fixture runner');}};
  const verify={...f.task,id:'v1',role:'verify',adapterId:'reviewer',dependsOn:['t1'],sourceTaskIds:['t1']};
  const s=f.open({
    adapters:[{id:'writer',roleCapabilities:['execute'],run:()=>{}},reviewer],
    executeTask:async({task})=>{
      if(task.id==='t1')fs.writeFileSync(path.join(f.workspace,'src','out.mjs'),'original\n');
      return task.role==='verify'
        ? {status:'ok',summary:'looks fine',evidence:{changedFiles:[],commands:[]}}
        : {status:'ok',summary:'created file',evidence:{changedFiles:['src/out.mjs'],commands:[]}};
    },
  });
  const context={...f.context,authorization:{...f.context.authorization,allowedAdapters:['writer','reviewer']}};
  const receipt=s.submit({...f.input,tasks:[f.task,verify]},context);
  const result=await done(s,context,receipt.batchId);
  assert.equal(result.status,'failed');
  assert.equal(result.verificationStatus,'failed');
  assert.match(result.verification.reason,/可解析的验收结论/);
});

test('a later workspace change invalidates an earlier verification pass',async t=>{
  const f=fixture(t),reviewer={id:'reviewer',roleCapabilities:['verify'],run:()=>{throw Error('fixture runner');}};
  const verify={...f.task,id:'v1',role:'verify',adapterId:'reviewer',dependsOn:['t1'],sourceTaskIds:['t1']};
  const after={...f.task,id:'t2',dependsOn:['v1']};
  const s=f.open({
    adapters:[{id:'writer',roleCapabilities:['execute'],run:()=>{}},reviewer],
    executeTask:async({task})=>{
      if(task.id==='t1')fs.writeFileSync(path.join(f.workspace,'src','out.mjs'),'first\n');
      if(task.id==='t2')fs.writeFileSync(path.join(f.workspace,'src','out.mjs'),'changed after verification\n');
      return task.role==='verify'
        ? {status:'ok',verdict:'pass',reason:'first content matches',evidence:{changedFiles:[],commands:[]}}
        : {status:'ok',summary:'updated file',evidence:{changedFiles:['src/out.mjs'],commands:[]}};
    },
  });
  const context={...f.context,authorization:{...f.context.authorization,allowedAdapters:['writer','reviewer']}};
  const receipt=s.submit({...f.input,tasks:[f.task,verify,after]},context);
  const result=await done(s,context,receipt.batchId);
  assert.equal(result.status,'failed');
  assert.equal(result.verificationStatus,'failed');
  assert.equal(result.tasks.find(task=>task.id==='v1').reason,'verification_stale');
  assert.match(result.verification.reason,/成果发生变化/);
});
test('same request ID with different input conflicts and other controllers cannot read or cancel',async t=>{
  const f=fixture(t),s=f.open(),r=s.submit(f.input,f.context);
  assert.throws(()=>s.submit({...f.input,tasks:[{...f.task,goal:'A different explicitly requested task'}]},f.context),e=>e.code==='request_conflict');
  for(const operation of ['get','cancel'])assert.throws(()=>s[operation]({...f.context,sessionId:'other'},r.batchId),e=>e.code==='context_mismatch');
  assert.equal((await done(s,f.context,r.batchId)).status,'succeeded');
});
test('a ready dependent task executes once and failures block dependents without retries',async t=>{
  const f=fixture(t),seen=[],s=f.open({executeTask:async({task})=>{seen.push(task.id);return {status:task.id==='t1'?'failed':'ok',summary:'fixture',failure:{blockedAt:'fixture failure'}};}});
  const r=s.submit({...f.input,tasks:[{...f.task,id:'t2',dependsOn:['t1']},f.task]},f.context);
  const result=await done(s,f.context,r.batchId);assert.deepEqual(seen,['t1']);assert.equal(result.status,'failed');assert.equal(result.tasks[0].reason,'dependency_failed');
});
test('execution across batches stays serial and preserves dependencies even if input is unordered',async t=>{
  const f=fixture(t),gate=deferred(),seen=[];
  const s=f.open({executeTask:async({task})=>{seen.push(task.id);if(task.id==='t1')await gate.promise;return {status:'ok',summary:'fixture'};}});
  const a=s.submit({...f.input,tasks:[{...f.task,id:'t2',dependsOn:['t1']},f.task]},f.context);
  const b=s.submit({...f.input,requestId:'req-2',tasks:[{...f.task,id:'t3'}]},f.context);
  await new Promise(r=>setImmediate(r));assert.deepEqual(seen,['t1']);gate.resolve();
  await done(s,f.context,a.batchId);await done(s,f.context,b.batchId);assert.deepEqual(seen,['t1','t2','t3']);
});
test('bounded wait only returns progress and never cancels or dispatches again',async t=>{
  const f=fixture(t),gate=deferred();let calls=0;
  const s=f.open({executeTask:async()=>{calls++;await gate.promise;return {status:'ok',summary:'fixture'};}});
  const a=s.submit(f.input,f.context);const before=await s.wait(f.context,a.batchId,{timeoutMs:10});
  assert.equal(before.status,'running');assert.equal(calls,1);
  const afterCursor=s.get(f.context,a.batchId,{after:before.cursor});assert.equal(afterCursor.events.length,0);
  gate.resolve();assert.equal((await done(s,f.context,a.batchId)).status,'succeeded');
});

test('terminal result versions remain stable across duplicate reads and service restart',async t=>{
  const f=fixture(t),s=f.open(),r=s.submit(f.input,f.context);
  assert.equal(r.resultVersion,0);assert.equal(r.resultId,null);
  const result=await done(s,f.context,r.batchId);
  assert.equal(result.resultVersion,1);assert.equal(result.resultId,r.batchId+':v1');
  assert.deepEqual(s.get(f.context,r.batchId),result);
  await s.close();const next=f.open();assert.deepEqual(next.get(f.context,r.batchId),result);assert.equal(f.calls(),1);
});

test('trimmed event replay exposes the authoritative snapshot and rejects a future cursor',async t=>{
  const f=fixture(t),gate=deferred(),started=deferred();
  const s=f.open({executeTask:async({onState})=>{for(let i=0;i<205;i++)onState({status:'running',message:'fixture progress '+i});started.resolve();await gate.promise;return {status:'ok'};}});
  const r=s.submit(f.input,f.context);
  try{
    await started.promise;const progress=s.get(f.context,r.batchId,{after:0});
    assert.equal(progress.replayGap,true);assert.equal(progress.events.length,200);assert.equal(progress.tasks[0].workerState.message,'fixture progress 204');
    assert.equal(progress.snapshotVersion,progress.cursor);assert.ok(progress.firstEventId>1);
    assert.throws(()=>s.get(f.context,r.batchId,{after:progress.cursor+1}),e=>e.code==='invalid_cursor');
  }finally{gate.resolve();await done(s,f.context,r.batchId);}
});

test('cursor wait returns structured worker waiting state without inferring it from text or ending work',async t=>{
  const f=fixture(t),gate=deferred(),started=deferred();let notify,calls=0;
  const s=f.open({executeTask:async({onState})=>{calls++;notify=onState;started.resolve();await gate.promise;return {status:'ok'};}});
  const r=s.submit(f.input,f.context);await started.promise;const before=s.get(f.context,r.batchId);
  const waiting=s.wait(f.context,r.batchId,{after:before.cursor,timeoutMs:1000});
  try{
    notify({status:'waiting_user',message:'Please answer in the native agent'});
    const progress=await waiting;assert.equal(progress.status,'running');assert.equal(progress.needsUser,true);assert.equal(progress.resultVersion,0);assert.equal(calls,1);
    notify({status:'running',message:'waiting_user is only text here'});assert.equal(s.get(f.context,r.batchId).needsUser,false);
    assert.throws(()=>notify({status:'looks blocked'}),e=>e.code==='invalid_worker_state');
  }finally{gate.resolve();await done(s,f.context,r.batchId);}
});

test('large UTF-8 event history and terminal results remain readable within the Python wire limit',async t=>{
  const f=fixture(t),s=f.open({executeTask:async({onState})=>{for(let i=0;i<205;i++)onState({status:'running',message:'进度'.repeat(5000)});return {status:'ok',summary:'complete fixture',evidence:{commands:Array(100).fill('证据'.repeat(5000))}};}});
  const receipt=s.submit(f.input,f.context),result=await done(s,f.context,receipt.batchId);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<2_000_000);
  assert.equal(result.replayGap,true);assert.equal(result.tasks[0].resultTruncated,true);
  assert.equal(result.tasks[0].resultRef.kind,'dispatch_state_result');assert.equal(result.resultVersion,1);
  assert.equal(s.get(f.context,receipt.batchId).resultId,result.resultId);
});

test('oversized original contracts reject before starting rather than silently dropping acceptance',t=>{
  const f=fixture(t),s=f.open(),acceptance=Array.from({length:30},(_,i)=>String(i)+'验收'.repeat(3000));
  assert.throws(()=>s.submit({...f.input,tasks:[{...f.task,acceptance}]},f.context),e=>e.code==='contract_too_large');
  assert.equal(f.calls(),0);
});

test('old terminal records with oversized event windows are bounded on read without discarding source evidence',async t=>{
  const f=fixture(t),s=f.open(),receipt=s.submit(f.input,f.context);await done(s,f.context,receipt.batchId);await s.close();
  const file=path.join(f.cwd,'.agis','dispatch','state.json'),state=JSON.parse(fs.readFileSync(file,'utf8')),batch=state.batches[receipt.batchId];
  batch.eventSequence=200;batch.events=Array.from({length:200},(_,index)=>({eventId:index+1,type:'worker_state',message:'旧进度'.repeat(3000)}));
  fs.writeFileSync(file,JSON.stringify(state));const reopened=f.open(),result=reopened.get(f.context,receipt.batchId);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<2_000_000);assert.equal(result.replayGap,true);assert.ok(result.firstEventId>1);
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).batches[receipt.batchId].events.length,200);assert.equal(f.calls(),1);
});

test('a legal aggregate dispatch record larger than 16MiB can reopen without replay or data loss',async t=>{
  const f=fixture(t),s=f.open({executeTask:async()=>({status:'ok',summary:'large saved fixture',evidence:{commands:Array(900).fill('x'.repeat(20000))}})});
  const ctx={...f.context,authorization:{...f.context.authorization,maxTaskMs:20000,maxActiveMs:30000}},input={...f.input,tasks:[{...f.task,budgetMs:20000}]};
  const receipt=s.submit(input,ctx),result=await done(s,ctx,receipt.batchId);assert.equal(result.status,'succeeded');
  assert.ok(fs.statSync(path.join(f.cwd,'.agis','dispatch','state.json')).size>16*1024*1024);await s.close();
  const reopened=f.open();assert.equal(reopened.get(ctx,receipt.batchId).resultId,result.resultId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.cwd,'.agis','dispatch','state.json'),'utf8')).batches[receipt.batchId].tasks[0].result.evidence.commands.length,900);
});
test('cancel queued never starts, and running cancel retains the slot until actual cleanup',async t=>{
  const f=fixture(t),gate=deferred(),clean=deferred();let calls=0;
  const s=f.open({executeTask:async({signal})=>{calls++;gate.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));await clean.promise;return {status:'cancelled',summary:'stopped'};}});
  const a=s.submit(f.input,f.context);await gate.promise;
  const b=s.submit({...f.input,requestId:'req-2'},f.context);s.cancel(f.context,b.batchId);
  assert.equal(s.cancel(f.context,a.batchId).status,'stopping');assert.equal(calls,1);assert.equal(s.busy(),true);
  clean.resolve();assert.equal((await done(s,f.context,a.batchId)).status,'cancelled');assert.equal((await done(s,f.context,b.batchId)).status,'cancelled');assert.equal(calls,1);
});
test('unknown execution holds the write gate and never triggers another call',async t=>{
  const f=fixture(t),s=f.open({executeTask:async()=>({status:'interrupted',summary:'unconfirmed',execution:{interrupted:true}})});
  const r=s.submit(f.input,f.context);assert.equal((await done(s,f.context,r.batchId)).status,'execution_unknown');
  assert.equal(s.busy(),true);
  assert.throws(()=>s.submit({...f.input,requestId:'req-2'},f.context),e=>e.code==='execution_unknown');
});
test('recovery of persisted queued/running intent is unknown, with no automatic replay',async t=>{
  const f=fixture(t),s=f.open();const r=s.submit(f.input,f.context);await done(s,f.context,r.batchId);await s.close();
  const file=path.join(f.cwd,'.agis','dispatch','state.json'),state=JSON.parse(fs.readFileSync(file,'utf8'));
  state.batches[r.batchId].status='running';state.batches[r.batchId].tasks[0].status='running';
  fs.writeFileSync(file,JSON.stringify(state));const next=f.open();
  assert.equal(next.get(f.context,r.batchId).status,'execution_unknown');assert.equal(f.calls(),1);
  assert.equal(next.submit(f.input,f.context).batchId,r.batchId);assert.equal(f.calls(),1);
});
test('submission persistence failure never reaches a runner and service lock is exclusive',async t=>{
  const f=fixture(t);let writes=0;
  const s=f.open({saveState:()=>{if(++writes>1)throw Error('disk full');}});
  assert.throws(()=>s.submit(f.input,f.context),/disk full/);
  await new Promise(r=>setImmediate(r));assert.equal(f.calls(),0);
  assert.throws(()=>f.open(),/already|owner|busy|占用/i);
});
test('separate submissions share controller call reservations',async t=>{
  const f=fixture(t),s=f.open(),ctx={...f.context,authorization:{...f.context.authorization,maxCalls:1}};
  const r=s.submit(f.input,ctx);await done(s,ctx,r.batchId);
  assert.throws(()=>s.submit({...f.input,requestId:'req-2'},ctx),e=>e.code==='budget_exhausted');
});

test('explicit retries preserve task scope and acceptance and cannot reset attempts with a new batch',async t=>{
  const f=fixture(t),s=f.open();
  await done(s,f.context,s.submit(f.input,f.context).batchId);
  assert.throws(()=>s.submit({...f.input,requestId:'changed',tasks:[{...f.task,acceptance:['reduced check']}]},f.context),e=>e.code==='task_contract_changed');
  const second=s.submit({...f.input,requestId:'second'},f.context);await done(s,f.context,second.batchId);
  await s.close();const next=f.open();
  assert.throws(()=>next.submit({...f.input,requestId:'third'},f.context),e=>e.code==='attempts_exhausted');
  assert.equal(f.calls(),2);
});
test('returned data are snapshots, and diagnostics do not persist synthetic credentials',async t=>{
  const f=fixture(t),s=f.open({executeTask:async()=>({status:'failed',summary:'Authorization: Bearer synthetic-credential-value',failure:{blockedAt:'api_key=synthetic-credential-value'}})});
  const r=s.submit(f.input,f.context);const result=await done(s,f.context,r.batchId);
  assert.doesNotMatch(JSON.stringify(result),/synthetic-credential-value/);
  result.tasks[0].status='succeeded';assert.equal(s.get(f.context,r.batchId).tasks[0].status,'failed');
  assert.doesNotMatch(fs.readFileSync(path.join(f.cwd,'.agis','dispatch','state.json'),'utf8'),/synthetic-credential-value/);
});
test('known unstarted dependency failures release reserved time without refunding call attempts',async t=>{
  const f=fixture(t),ctx={...f.context,authorization:{...f.context.authorization,maxActiveMs:2000}};
  const s=f.open({executeTask:async()=>({status:'failed',summary:'fixture failure'})});
  const first=s.submit({...f.input,tasks:[f.task,{...f.task,id:'t2',dependsOn:['t1']}]},ctx);
  await done(s,ctx,first.batchId);
  const next=s.submit({...f.input,requestId:'req-2',tasks:[{...f.task,budgetMs:200}]},ctx);
  await done(s,ctx,next.batchId);
  const state=JSON.parse(fs.readFileSync(path.join(f.cwd,'.agis','dispatch','state.json'),'utf8'));
  assert.equal(state.ledgers[ctx.controllerWorkId].reservedMs,0);
});
test('timeout reports stopping until cleanup, then fails rather than becoming user cancelled',async t=>{
  const f=fixture(t),stopped=deferred(),clean=deferred();
  const s=f.open({executeTask:async({signal})=>{await new Promise(r=>signal.addEventListener('abort',r,{once:true}));stopped.resolve();await clean.promise;return {status:'cancelled',summary:'timeout cleanup confirmed'};}});
  const r=s.submit({...f.input,tasks:[{...f.task,budgetMs:20}]},f.context);
  await stopped.promise;
  try{assert.equal(s.get(f.context,r.batchId).status,'stopping');}finally{clean.resolve();}
  const result=await done(s,f.context,r.batchId);
  assert.equal(result.status,'failed');assert.equal(result.tasks[0].reason,'task_budget_exhausted');
});
test('default runner exception without an exit receipt remains unknown and blocks another call',async t=>{
  const f=fixture(t);let calls=0;
  f.context.authorization.verificationPolicy='session';
  const s=createDispatchService({cwd:f.cwd,adapters:[{id:'writer',roleCapabilities:['execute'],nativeDispatch:{supported:true},run:async()=>{calls++;throw Error('lost worker handle');}}]});
  t.after(()=>s.close());
  const r=s.submit(f.input,f.context);
  assert.equal((await done(s,f.context,r.batchId)).status,'execution_unknown');
  assert.equal(s.busy(),true);assert.equal(calls,1);
  assert.throws(()=>s.submit({...f.input,requestId:'req-2'},f.context),e=>e.code==='execution_unknown');
});
test('actual elapsed time is charged even when cleanup exceeds the requested task budget',async t=>{
  const f=fixture(t);let clock=0;
  const s=f.open({now:()=>clock,executeTask:async()=>{clock+=180;return {status:'ok',summary:'fixture'};}});
  const ctx={...f.context,authorization:{...f.context.authorization,maxTaskMs:100,maxActiveMs:200}};
  const input={...f.input,tasks:[{...f.task,budgetMs:100}]};
  await done(s,ctx,s.submit(input,ctx).batchId);
  assert.throws(()=>s.submit({...input,requestId:'req-2'},ctx),e=>e.code==='budget_exhausted');
});

test('cleanup overrun cancels already accepted later tasks rather than exceeding total budget',async t=>{
  const f=fixture(t);let clock=0,calls=0;
  const s=f.open({now:()=>clock,executeTask:async()=>{calls++;clock+=180;return {status:'ok',summary:'fixture'};}});
  const ctx={...f.context,authorization:{...f.context.authorization,maxTaskMs:100,maxActiveMs:200}};
  const r=s.submit({...f.input,tasks:[{...f.task,budgetMs:100},{...f.task,id:'t2',budgetMs:100,allowedPaths:['src/other.mjs']}]},ctx);
  const result=await done(s,ctx,r.batchId);
  assert.equal(calls,1);assert.equal(result.tasks[1].reason,'budget_exhausted');
});

test('cancel reaches a running worker even when its durable cancel record cannot be written',async t=>{
  const f=fixture(t),started=deferred();let fail=false,stopped=false;
  const s=f.open({saveState:(file,value)=>{if(fail)throw Error('disk full');fs.writeFileSync(file,JSON.stringify(value));},executeTask:async({signal})=>{started.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));stopped=true;return {status:'cancelled'};}});
  const r=s.submit(f.input,f.context);await started.promise;fail=true;
  try{assert.throws(()=>s.cancel(f.context,r.batchId),/disk full/);await new Promise(r=>setImmediate(r));assert.equal(stopped,true);}
  finally{fail=false;await s.close();}
});
test('stale lock recovery cannot unlink a new owner acquired by a competing opener',t=>{
  const f=fixture(t),home=path.join(f.cwd,'.agis','dispatch'),lock=path.join(home,'service.lock');
  fs.mkdirSync(home,{recursive:true});fs.writeFileSync(lock,JSON.stringify({owner:'dead',pid:2147483647}));
  const unlink=fs.unlinkSync;let raced=false,contender=null,first=null;
  fs.unlinkSync=file=>{if(file===lock&&!raced){raced=true;try{contender=openDispatchStore(f.cwd);}catch{}}return unlink(file);};
  try{first=openDispatchStore(f.cwd);assert.equal(contender,null,'only one opener may own the dispatch store');}
  finally{fs.unlinkSync=unlink;first?.close();contender?.close();}
});

for(const entry of [
  {verdict:'pass',ok:true,expected:'pass'},
  {verdict:'fail',ok:true,expected:'failed'},
  {verdict:'unknown',ok:true,expected:'failed'},
  {verdict:null,ok:true,expected:'failed'},
  {verdict:'pass',ok:false,expected:'failed'},
]){
  test('default native dispatch preserves only valid independent verdicts: '+JSON.stringify(entry),async t=>{
    const f=fixture(t);
    const verify={...f.task,id:'v1',role:'verify',adapterId:'reviewer',dependsOn:['t1'],sourceTaskIds:['t1']};
    const adapters=[
      {id:'writer',roleCapabilities:['execute'],nativeDispatch:{supported:true},run:async()=>{
        fs.writeFileSync(path.join(f.workspace,'src/out.mjs'),'original');
        return {ok:true,text:JSON.stringify({status:'ok',summary:'created file'})};
      }},
      {id:'reviewer',roleCapabilities:['verify'],nativeDispatch:{supported:true},run:async()=>{
        assert.equal(fs.readFileSync(path.join(f.workspace,'src/out.mjs'),'utf8'),'original');
        const report={status:'ok',summary:'checked file',reason:'raw bytes match acceptance'};
        if(entry.verdict!==null)report.verdict=entry.verdict;
        return {ok:entry.ok,text:'Inspection completed.\n'+JSON.stringify(report)};
      }},
    ];
    const context={...f.context,authorization:{...f.context.authorization,
      verificationPolicy:'session',allowedAdapters:['writer','reviewer']}};
    const service=f.open({adapters,executeTask:undefined});
    const receipt=service.submit({...f.input,tasks:[f.task,verify]},context);
    const result=await done(service,context,receipt.batchId);
    assert.equal(result.verificationStatus,entry.expected);
    assert.equal(result.status,entry.expected==='pass'?'succeeded':'failed');
    if(entry.ok&&['pass','fail'].includes(entry.verdict)){
      assert.equal(result.tasks[1].result.verdict,entry.verdict);
      assert.equal(result.tasks[1].result.reason,'raw bytes match acceptance');
      assert.match(result.verification.reason,/raw bytes match acceptance/);
    }
    assert.equal(result.verification.beforeHash,result.verification.afterHash);
    assert.deepEqual(result.verification.changedFiles,[]);
  });
}
