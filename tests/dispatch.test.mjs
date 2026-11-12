import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createDispatchService} from '../src/dispatch.mjs';
import {openDispatchStore} from '../src/dispatch-store.mjs';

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
