import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startServer} from '../src/web/server.mjs';

async function waitFor(fn){const until=Date.now()+2500;while(!await fn()){assert.ok(Date.now()<until,'transition timed out');await new Promise(r=>setTimeout(r,5));}}
function gate(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
async function fixture(t,options={}) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-delivery-http-'));
  const {server}=await startServer({cwd,port:0,...options});
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const request=(route,body)=>fetch(base+route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  return {cwd,request};
}

test('HTTP 经验恢复先取消后台并等待清理，恢复期间拒绝新工作',async t=>{
  const cleanup=gate(),restore=gate();let aborted=false,cleaned=false,restoring=false;
  const {request}=await fixture(t,{
    createAgent:()=>({handle:async(message,emit)=>{emit({type:'done',runId:'r',success:true,text:'交付'});if(message==='first')return {learning:{run:async({signal})=>{await new Promise(r=>signal.addEventListener('abort',()=>{aborted=true;r();},{once:true}));await cleanup.promise;cleaned=true;return {status:'cancelled',saved:false};}}};}}),
    restoreLearningVersion:async()=>{assert.equal(cleaned,true);restoring=true;await restore.promise;return {restored:true};},
  });
  const j=await(await request('/api/jobs',{message:'first',requestId:'first'})).json();
  await waitFor(async()=>{const job=await(await request('/api/jobs/'+j.id)).json();return job.learning?.status==='running'&&job.status==='succeeded';});
  const restoration=request('/api/learning/versions/v1/restore',{});
  await waitFor(()=>aborted);
  assert.equal((await request('/api/jobs',{message:'next',requestId:'next'})).status,409);
  cleanup.resolve();await waitFor(()=>restoring);
  assert.equal((await request('/api/jobs',{message:'next',requestId:'next'})).status,409);
  restore.resolve();assert.equal((await restoration).status,200);
  assert.equal((await request('/api/jobs',{message:'next',requestId:'next'})).status,202);
  await waitFor(async()=>{const list=await(await request('/api/jobs')).json();return list.every(j=>j.status==='succeeded');});
});

test('HTTP 历史自报产物返回无主机证据的原因，仍然不可读取',async t=>{
  const {cwd,request}=await fixture(t,{createAgent:()=>({handle:async()=>{}})});
  const dir=path.join(cwd,'runs','old','tasks');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(cwd,'out.txt'),'unobserved');
  fs.writeFileSync(path.join(dir,'..','meta.json'),JSON.stringify({runId:'old',cwd,goal:'old'}));
  fs.writeFileSync(path.join(dir,'t1.task.json'),JSON.stringify({id:'t1',cwd,allowedPaths:['out.txt']}));
  fs.writeFileSync(path.join(dir,'t1.result.json'),JSON.stringify({evidence:{changedFiles:['out.txt']}}));
  const info=await(await request('/api/run/old/artifact-status')).json();
  assert.equal(info.status,'unobserved');assert.match(info.reason,/缺少主机变更证据/);
  assert.deepEqual(await(await request('/api/run/old/artifacts')).json(),[]);
  assert.equal((await request('/api/run/old/artifact?path=out.txt')).status,404);
});
