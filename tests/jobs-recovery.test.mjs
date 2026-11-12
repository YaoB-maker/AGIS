import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {createJobs} from '../src/jobs.mjs';
import {startServer} from '../src/web/server.mjs';
import {clientFetch} from '../src/web/client-fetch.mjs';

const until=async check=>{for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}throw Error('fixture timeout');};
function fixture(t){const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-job-recovery-')),managers=[];t.after(async()=>{for(const jobs of managers)await jobs.close();fs.rmSync(cwd,{recursive:true,force:true});});return {cwd,open:options=>{const jobs=createJobs({cwd,budgetMs:null,...options});managers.push(jobs);return jobs;}};}

test('only an authoritative original terminal inspection releases a restarted native parent',async t=>{
  const f=fixture(t);let jobId,calls=0;
  const options={createAgent:()=>({handle:async(_m,_e,{onNativeSession})=>{calls++;onNativeSession({sessionId:'native1',cwd:f.cwd,model:'model api_key=synthetic-private-model'});throw Object.assign(Error('lost bridge'),{executionUnknown:true});}}),inspectNative:async({job})=>({ok:true,status:'terminal',outcome:'completed',controllerWorkId:job.id,source:'native_gateway_inspection',workspaceRoot:f.cwd,sessionId:'native1',admissionId:'admit1'})};
  const jobs=f.open(options),job=jobs.submit({message:'native recovery fixture',requestId:'request1'});jobId=job.id;await until(()=>job.finishedAt);
  await jobs.close();const restarted=f.open(options);assert.equal(restarted.isBusy(),true);
  const result=await restarted.reconcile(jobId);assert.equal(result.externalExecutionStatus,'terminal');assert.equal(restarted.isBusy(),false);assert.equal(calls,1);
  assert.doesNotMatch(JSON.stringify(result),/synthetic-private-model/);
  assert.equal(result.status,'interrupted'); // Recovery confirms lifecycle, not business acceptance.
});

test('running, mismatched or absent inspection proof keeps the native gate unknown',async t=>{
  const f=fixture(t);let proof;
  const jobs=f.open({createAgent:()=>({handle:async(_m,_e,{onNativeSession})=>{onNativeSession({sessionId:'native1',cwd:f.cwd});throw Object.assign(Error('lost bridge'),{executionUnknown:true});}}),inspectNative:async()=>proof});
  const job=jobs.submit({message:'native unknown proof fixture',requestId:'request1'});await until(()=>job.finishedAt);
  for(const candidate of [null,{ok:false,status:'unknown'},{ok:true,status:'started'},{ok:true,status:'terminal',source:'model',controllerWorkId:job.id,sessionId:'native1',admissionId:'admit1',workspaceRoot:f.cwd}]){
    proof=candidate;await jobs.reconcile(job.id);assert.equal(jobs.isBusy(),true);
  }
});

test('corrupt job records are preserved and remain visible without hiding healthy history',t=>{
  const f=fixture(t),home=path.join(f.cwd,'.agis','jobs');fs.mkdirSync(home,{recursive:true});
  fs.writeFileSync(path.join(home,'broken.json'),'{broken original');
  fs.writeFileSync(path.join(home,'good.json'),JSON.stringify({id:'good',status:'succeeded',events:[],message:'healthy history',startedAt:'2026-01-01'}));
  const jobs=f.open({createAgent:()=>assert.fail('no replay')});
  assert.equal(jobs.list().length,2);assert.equal(jobs.get('good').status,'succeeded');assert.equal(jobs.list().find(j=>j.readOnly)?.reason,'corrupt_job');
  assert.equal(fs.readFileSync(path.join(home,'broken.json'),'utf8'),'{broken original');assert.equal(jobs.isBusy(),true);
});

test('an amendment cancel persistence failure cannot revive the amendment after an explicit stop',async t=>{
  const f=fixture(t);let release,calls=0;const clean=new Promise(r=>release=r);
  const jobs=f.open({budgetMs:10000,createAgent:()=>({handle:async(_m,_e,{signal})=>{calls++;if(calls===1){await new Promise(r=>signal.addEventListener('abort',r,{once:true}));await clean;}}})});
  const original=jobs.submit({message:'original fixture work',requestId:'original'});await until(()=>calls===1);
  const amendment=jobs.amend(original.id,{message:'explicit fixture correction',requestId:'amendment'}).then(value=>({value}),error=>({error}));
  await new Promise(r=>setImmediate(r));
  const file=path.join(f.cwd,'.agis','amendments',crypto.createHash('sha256').update('amendment').digest('hex')+'.json'),rename=fs.renameSync;
  fs.renameSync=(from,to)=>{if(to===file)throw Error('amendment disk full');return rename(from,to);};
  let stopping;try{stopping=jobs.stop(original.id).then(value=>({value}),error=>({error}));}
  finally{fs.renameSync=rename;release();}
  const stopped=await stopping,amended=await amendment;
  assert.match(stopped.error?.message||'',/disk full/);assert.match(amended.error?.message||'',/取消|撤销/);assert.equal(calls,1);
});

test('HTTP reconciliation accepts no caller-supplied proof and obtains evidence only from the host inspector',async t=>{
  const f=fixture(t);let inspections=0,jobs;
  const runtime=await startServer({cwd:f.cwd,port:0,createAgent:()=>({handle:async()=>{}}),createJobManager:()=>jobs=f.open({createAgent:()=>({handle:async(_m,_e,{onNativeSession})=>{onNativeSession({sessionId:'native1',cwd:f.cwd});throw Object.assign(Error('unknown native exit'),{executionUnknown:true});}}),inspectNative:async({job})=>{inspections++;return {ok:true,status:'terminal',outcome:'completed',source:'native_gateway_inspection',controllerWorkId:job.id,workspaceRoot:f.cwd,sessionId:'native1',admissionId:'admit1'};}})});
  t.after(async()=>{runtime.server.closeAllConnections();await new Promise(r=>runtime.server.close(r));});
  const base='http://127.0.0.1:'+runtime.port,job=jobs.submit({message:'HTTP native recovery fixture',requestId:'request1'});await until(()=>job.finishedAt);
  let response=await clientFetch(base+'/api/jobs/'+job.id+'/reconcile',{method:'POST',body:JSON.stringify({proof:{status:'terminal'}})});
  assert.equal(response.status,400);assert.equal(inspections,0);
  response=await clientFetch(base+'/api/jobs/'+job.id+'/reconcile',{method:'POST',body:'{}'});
  assert.equal(response.status,200);assert.equal((await response.json()).externalExecutionStatus,'terminal');assert.equal(inspections,1);
});

test('native settings publish only redacted model labels from the private binding record',async t=>{
  const f=fixture(t),home=path.join(f.cwd,'.agis','native-hermes');fs.mkdirSync(home,{recursive:true});
  fs.writeFileSync(path.join(home,'conversation.json'),JSON.stringify({model:'model api_key=synthetic-private-binding-value'}));
  const runtime=await startServer({cwd:f.cwd,port:0});t.after(async()=>{runtime.server.closeAllConnections();await new Promise(r=>runtime.server.close(r));});
  const response=await clientFetch('http://127.0.0.1:'+runtime.port+'/api/settings');
  assert.equal(response.status,200);assert.doesNotMatch(await response.text(),/synthetic-private-binding-value/);
});

test('a persisted local failure with an unsettled parent still enters authoritative native recovery',async t=>{
  const f=fixture(t);let inspections=0;
  const options={createAgent:()=>({handle:async(_m,_e,{onNativeSession})=>{onNativeSession({sessionId:'native1',cwd:f.cwd});throw Error('known local bridge failure');}}),inspectNative:async({job})=>{inspections++;return {ok:true,status:'terminal',outcome:'failed',source:'native_gateway_inspection',controllerWorkId:job.id,sessionId:'native1',admissionId:'admit1',workspaceRoot:f.cwd};}};
  const jobs=f.open(options),job=jobs.submit({message:'terminal write crash window fixture',requestId:'request1'});await until(()=>job.finishedAt);assert.equal(job.status,'failed');await jobs.close();
  const file=path.join(f.cwd,'.agis','execution-leases','state.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'));saved.parents[job.id].status='active';fs.writeFileSync(file,JSON.stringify(saved));
  const reopened=f.open(options);assert.equal(reopened.isBusy(),true);assert.equal(reopened.get(job.id).externalExecutionStatus,'unknown');
  await reopened.reconcile(job.id);assert.equal(inspections,1);assert.equal(reopened.isBusy(),false);
});

test('explicit stop after restart targets the original native admission and never starts another agent',async t=>{
  const f=fixture(t);let stops=0,calls=0;
  const options={createAgent:()=>({handle:async(_m,_e,{onNativeSession})=>{calls++;onNativeSession({sessionId:'native1',cwd:f.cwd});throw Object.assign(Error('lost bridge'),{executionUnknown:true});}}),stopNative:async({job})=>{stops++;return {ok:true,status:'terminal',outcome:'interrupted',source:'native_gateway_inspection',controllerWorkId:job.id,workspaceRoot:f.cwd,sessionId:'native1',admissionId:'admit1'};}};
  const jobs=f.open(options),job=jobs.submit({message:'restart then explicit stop fixture',requestId:'request1'});await until(()=>job.finishedAt);await jobs.close();
  const restarted=f.open(options),result=await restarted.stop(job.id);
  assert.equal(stops,1);assert.equal(calls,1);assert.equal(result.externalExecutionStatus,'terminal');assert.equal(restarted.isBusy(),false);
});
