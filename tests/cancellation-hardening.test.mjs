import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS } from '../src/adapters/registry.mjs';
import { executeAll, extractResult } from '../src/orchestrator.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { verify } from '../src/verifier.mjs';
import { makeTask } from '../src/contract.mjs';

const spec = { id:'t1', title:'取消测试', goal:'创建可验证文件并保留取消时的所有现场证据', acceptance:['文件存在'], allowedPaths:['done.txt'] };
const output = {ok:true,text:JSON.stringify({status:'ok',summary:'完成',evidence:{changedFiles:['done.txt'],commands:[]}})};
const resolveExecutionIdentity=async(adapterId,{invocationId})=>({
  adapterId,identityVerified:true,source:'host_bound_native',invocationId,
  observationId:`local:${invocationId}`,modelId:'local-test-model',
  providerId:'local-test-provider',accountId:'local-test-account',
});
function fixture(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-cancel-'));
  const ids=[];
  t.after(()=>{for(const id of ids){const i=ADAPTERS.findIndex(a=>a.id===id);if(i>=0)ADAPTERS.splice(i,1);}fs.rmSync(cwd,{recursive:true,force:true});});
  return {cwd,add(id,run){ids.push(id);ADAPTERS.push({id,run});return id;}};
}
test('nonzero execution cannot claim success but preserves output evidence',()=>{
  const r=extractResult({...output,ok:false,error:'退出码 7'});
  assert.equal(r.status,'failed');
  assert.deepEqual(r.evidence.changedFiles,['done.txt']);
});
test('verifier rejects pass text from an unsuccessful adapter',async t=>{
  const f=fixture(t);const adapter=f.add('cancel-review',async()=>({ok:false,text:'{"verdict":"pass","reason":"fake"}',error:'退出码 7'}));
  const r=await verify({task:makeTask({...spec,cwd:f.cwd}),result:{status:'ok',summary:'完成',evidence:{changedFiles:[],commands:[]}},adapter});
  assert.equal(r.verdict,'fail');
});
test('abort stops dispatch and cancels pending tasks',async t=>{
  const f=fixture(t);const c=new AbortController();let starts=0;
  const adapter=f.add('cancel-worker',async({signal})=>{starts++;assert.equal(signal,c.signal);c.abort();return {...output,cancelled:true,ok:false};});
  const tasks=['t1','t2'].map(id=>makeTask({...spec,id,cwd:f.cwd}));
  const results=await executeAll({tasks,adapter,concurrency:1,signal:c.signal});
  assert.equal(starts,1);assert.equal(results.size,2);
  assert.deepEqual(tasks.map(t=>t.status),['cancelled','cancelled']);
});
test('pipeline persists every planned task before dispatch and finalizes cancellation without review or retry',async t=>{
  const f=fixture(t);const c=new AbortController();let calls=0;let reviews=0;
  const adapter=f.add('cancel-pipeline',async({signal})=>{
    calls++;assert.equal(signal,c.signal);
    const dir=path.join(f.cwd,'runs',fs.readdirSync(path.join(f.cwd,'runs'))[0]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'tasks','t2.task.json'))).status,'pending');
    fs.writeFileSync(path.join(f.cwd,'done.txt'),'partial');c.abort();return {...output,ok:false,cancelled:true};
  });
  const reviewer=f.add('cancel-pipeline-review',async()=>{reviews++;return {ok:true,text:'{"verdict":"pass"}'};});
  await assert.rejects(runPipeline({goal:spec.goal,cwd:f.cwd,adapter,verifierAdapter:reviewer,signal:c.signal,concurrency:1,resolveExecutionIdentity,taskPlan:['t1','t2'].map(id=>({...spec,id,allowedPaths:[id === 't1' ? 'done.txt' : 'other.txt'],adapterId:adapter}))}),{name:'AbortError'});
  assert.equal(calls,1);assert.equal(reviews,0);
  assert.equal(fs.readFileSync(path.join(f.cwd,'done.txt'),'utf8'),'partial');
  const dir=path.join(f.cwd,'runs',fs.readdirSync(path.join(f.cwd,'runs'))[0]);
  const meta=JSON.parse(fs.readFileSync(path.join(dir,'meta.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'tasks','t2.task.json'))).status,'cancelled');
  assert.equal(meta.status,'cancelled');assert.ok(meta.finishedAt);assert.ok(meta.error);
});
test('boundary snapshot failure never becomes success',async t=>{
  const f=fixture(t);const adapter=f.add('cancel-boundary',async()=>output);
  const task=makeTask({...spec,cwd:path.join(f.cwd,'missing')});
  const r=await executeAll({tasks:[task],adapter,concurrency:1});
  assert.equal(r.get(task.id).result.status,'failed');
});

test('cancellation during verification preserves execution evidence and skips all retries',async t=>{
  const f=fixture(t),c=new AbortController();let writes=0,reviews=0;
  const adapter=f.add('cancel-verify-worker',async()=>{writes++;return output;});
  const reviewer=f.add('cancel-in-review',async({signal})=>{reviews++;assert.equal(signal,c.signal);c.abort();return {ok:true,text:'{"verdict":"pass"}'};});
  await assert.rejects(runPipeline({goal:spec.goal,cwd:f.cwd,adapter,signal:c.signal,verifierAdapter:reviewer,resolveExecutionIdentity,taskPlan:[{...spec,adapterId:adapter}]}),{name:'AbortError'});
  const dir=path.join(f.cwd,'runs',fs.readdirSync(path.join(f.cwd,'runs'))[0]);
  const result=JSON.parse(fs.readFileSync(path.join(dir,'tasks','t1.result.json')));
  assert.equal(writes,1);assert.equal(reviews,1);assert.equal(result.status,'cancelled');
  assert.deepEqual(result.evidence.changedFiles,['done.txt']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'tasks','t1.verify.json'))).verdict,'fail');
});

test('unexpected orchestration failure finalizes metadata and interrupts undispatched tasks',async t=>{
  const f=fixture(t);const adapter=f.add('cancel-event-failure',async()=>{throw new Error('must not run');});
  await assert.rejects(runPipeline({goal:spec.goal,cwd:f.cwd,adapter,taskPlan:[{...spec,adapterId:adapter}],emit:ev=>{if(ev.type==='plan')throw new Error('event failed');}}),/event failed/);
  const dir=path.join(f.cwd,'runs',fs.readdirSync(path.join(f.cwd,'runs'))[0]);
  const meta=JSON.parse(fs.readFileSync(path.join(dir,'meta.json')));
  assert.ok(meta.finishedAt);assert.equal(meta.status,'interrupted');assert.match(meta.error,/event failed/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'tasks','t1.task.json'))).status,'interrupted');
});

test('all retry contracts exist before any retry starts',async t=>{
  const f=fixture(t);let retries=0;
  const adapter=f.add('cancel-retry-plan',async({prompt})=>{
    if(prompt.includes('任务 ID：t1-r1')) {
      retries++;
      const dir=path.join(f.cwd,'runs',fs.readdirSync(path.join(f.cwd,'runs'))[0]);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'tasks','t2-r1.task.json'))).status,'pending');
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'plan.json'))).length,4);
    }
    return {...output,text:'{"status":"failed","summary":"失败"}'};
  });
  const r=await runPipeline({goal:spec.goal,cwd:f.cwd,adapter,concurrency:1,resolveExecutionIdentity,taskPlan:['t1','t2'].map(id=>({...spec,id,allowedPaths:[id+'.txt'],adapterId:adapter}))});
  assert.equal(retries,1);assert.equal(r.tasks.length,4);
});

test('boundary violations cannot be rescued by pass verification',async t=>{
  const f=fixture(t);let reviewed=0;
  const adapter=f.add('cancel-outside-writer',async()=>{fs.writeFileSync(path.join(f.cwd,'outside.txt'),'outside');return output;});
  const reviewer=f.add('cancel-outside-review',async()=>{reviewed++;return {ok:true,text:'{"verdict":"pass"}'};});
  const r=await runPipeline({goal:spec.goal,cwd:f.cwd,adapter,verifierAdapter:reviewer,resolveExecutionIdentity,taskPlan:[{...spec,adapterId:adapter}]});
  assert.equal(r.tasks[0].status,'failed');assert.equal(r.verdicts.get('t1').verdict,'fail');
  assert.ok(r.results.get('t1').result.boundaryViolation.includes('outside.txt'));
});

test('interrupted verifier never reports pass or loses interruption reason',async t=>{
  const f=fixture(t);const adapter=f.add('cancel-interrupted-review',async()=>({ok:false,cancelled:true,interrupted:true,text:'{"verdict":"pass"}',error:'停止进程树失败'}));
  const r=await verify({task:makeTask({...spec,cwd:f.cwd}),result:{status:'ok',evidence:{changedFiles:[],commands:[]}},adapter});
  assert.equal(r.verdict,'fail');assert.equal(r.interrupted,true);assert.match(r.reason,/停止进程树失败/);
});

test('already aborted pipeline consistently throws AbortError even with a string reason',async t=>{
  const f=fixture(t);
  await assert.rejects(runPipeline({goal:spec.goal,cwd:f.cwd,adapter:'mock',taskPlan:[spec],signal:AbortSignal.abort('stop')}),{name:'AbortError'});
});

test('concurrent cancellation waits for every active worker and never starts queued work',async t=>{
  const f=fixture(t),c=new AbortController();let started=0,finished=0;
  const adapter=f.add('cancel-concurrent-worker',async({signal})=>{
    started++;
    if(started===2)queueMicrotask(()=>c.abort());
    await new Promise(resolve=>signal.addEventListener('abort',()=>setTimeout(resolve,30),{once:true}));
    finished++;return {...output,ok:false,cancelled:true};
  });
  const tasks=['t1','t2','t3'].map(id=>makeTask({...spec,id,cwd:f.cwd}));
  await executeAll({tasks,adapter,concurrency:2,signal:c.signal});
  assert.equal(started,2);assert.equal(finished,2);assert.ok(tasks.every(t=>t.status==='cancelled'));
});

test('cancelled execution saves full raw stdout and stderr without rolling back files',async t=>{
  const f=fixture(t),c=new AbortController(),text='partial evidence '.repeat(1000);
  const adapter=f.add('cancel-evidence-worker',async()=>{c.abort();return {ok:false,cancelled:true,text,raw:{stderr:'partial diagnostics'},error:'已取消'};});
  await assert.rejects(runPipeline({goal:spec.goal,cwd:f.cwd,adapter,signal:c.signal,resolveExecutionIdentity,taskPlan:[{...spec,adapterId:adapter}]}),{name:'AbortError'});
  const dir=path.join(f.cwd,'runs',fs.readdirSync(path.join(f.cwd,'runs'))[0]);
  assert.equal(fs.readFileSync(path.join(dir,'t1.raw.txt'),'utf8'),text);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'tasks','t1.result.json'))).execution.raw.stderr,'partial diagnostics');
});

test('successful verified retry closes metadata as ok while keeping original failure',async t=>{
  const f=fixture(t);
  const adapter=f.add('cancel-retry-success',async({prompt})=>prompt.includes('任务 ID：t1-r1') ? output : {...output,text:'{"status":"failed","summary":"失败"}'});
  const reviewer=f.add('cancel-retry-success-review',async()=>({ok:true,text:'{"verdict":"pass","reason":"核查通过"}'}));
  const r=await runPipeline({goal:spec.goal,cwd:f.cwd,adapter,verifierAdapter:reviewer,resolveExecutionIdentity,taskPlan:[{...spec,adapterId:adapter}]});
  assert.equal(r.tasks[0].status,'failed');assert.equal(r.tasks[1].status,'ok');
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.runCtx.dir,'meta.json'))).status,'ok');
});
