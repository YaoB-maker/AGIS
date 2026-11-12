import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createJobs} from '../src/jobs.mjs';
import {createDispatchService} from '../src/dispatch.mjs';
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
const tick=()=>new Promise(r=>setImmediate(r));
async function until(check){for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}throw Error('fixture timeout');}
function fixture(t,handle){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-parent-'));fs.mkdirSync(path.join(cwd,'src'));
  const jobs=createJobs({cwd,budgetMs:null,createAgent:()=>({handle})});
  const services=[];
  t.after(async()=>{for(const service of services)await service.close();if(jobs.active())await jobs.stop(jobs.active());jobs.close();fs.rmSync(cwd,{recursive:true,force:true});});
  const context=id=>({controllerWorkId:id,sessionId:'session1',admissionId:'admission1',workspaceRoot:cwd,authorization:{id:'approval1',revision:1,policyHash:'policy1',allowedAdapters:['writer'],allowedPaths:['src'],acceptance:['fixture'],maxTaskMs:2000,maxCalls:5,maxActiveMs:10000},callsUsed:0,activeMs:0,reservedMs:0});
  const input={protocolVersion:1,requestId:'req1',authorizationId:'approval1',tasks:[{id:'t1',role:'execute',adapterId:'writer',goal:'Implement the approved fixture task',allowedPaths:['src'],acceptance:['fixture'],dependsOn:[],budgetMs:2000}]};
  const service=executeTask=>{const value=createDispatchService({cwd,adapters:[{id:'writer',roleCapabilities:['execute']}],executeTask});services.push(value);return value;};
  return {jobs,context,input,service};
}
test('native coordinator can dispatch its own child and complete without a parent/child deadlock',async t=>{
  const f=fixture(t,async(_m,_e,{signal})=>new Promise(r=>signal.addEventListener('abort',r,{once:true})));
  const parent=f.jobs.submit({message:'coordinate approved fixture',requestId:'parent'});
  const service=f.service(async()=>({status:'ok',summary:'fixture child'}));
  const context=f.context(parent.id),receipt=service.submit(f.input,context);
  await until(()=>service.get(context,receipt.batchId).status==='succeeded');
  assert.equal(service.get(context,receipt.batchId).status,'succeeded');await f.jobs.stop(parent.id);
});
test('parent stop cancels children and waits for their actual cleanup',async t=>{
  const started=deferred(),clean=deferred();
  const f=fixture(t,async(_m,_e,{signal})=>new Promise(r=>signal.addEventListener('abort',r,{once:true})));
  const parent=f.jobs.submit({message:'coordinate stop fixture',requestId:'parent'});
  const service=f.service(async({signal})=>{started.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));await clean.promise;return {status:'cancelled',summary:'confirmed cleanup'};});
  const context=f.context(parent.id),receipt=service.submit(f.input,context);await started.promise;
  let stopped=false;const stopping=f.jobs.stop(parent.id).then(()=>stopped=true);
  await tick();await tick();
  try{assert.equal(stopped,false);}finally{clean.resolve();}
  await stopping;assert.equal(service.get(context,receipt.batchId).status,'cancelled');
});
test('native stop unknown blocks new work after the local job ends',async t=>{
  const f=fixture(t,async()=>{throw Object.assign(new Error('cancel unknown'),{stopUnconfirmed:true});});
  const job=f.jobs.submit({message:'unknown native stop fixture',requestId:'parent'});
  await until(()=>Boolean(job.finishedAt));
  assert.equal(f.jobs.isBusy(),true);
  assert.throws(()=>f.jobs.submit({message:'must not start another write',requestId:'next'}),e=>e.code==='execution_unknown');
});

test('closing jobs after the coordinator ends still stops and awaits its running children',async t=>{
  const rootDone=deferred(),started=deferred(),clean=deferred();let aborted=false;
  const f=fixture(t,async()=>rootDone.promise);
  const parent=f.jobs.submit({message:'coordinator ends before child',requestId:'parent'});
  const service=f.service(async({signal})=>{started.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));aborted=true;await clean.promise;return {status:'cancelled'};});
  service.submit(f.input,f.context(parent.id));await started.promise;rootDone.resolve();await until(()=>parent.finishedAt);
  let closed=false;const closing=f.jobs.close().then(()=>closed=true);await tick();
  try{assert.equal(aborted,true);assert.equal(closed,false);assert.equal(f.jobs.isBusy(),true);}
  finally{clean.resolve();await closing;}
});
