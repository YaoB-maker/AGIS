import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  const deadline = Date.now() + 1500;
  while (!predicate()) { assert.ok(Date.now() < deadline, 'job did not settle'); await delay(5); }
}
async function fixture(t, handle, budgetMs = 1000) {
  const { createJobs } = await import('../src/jobs.mjs');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-policy-'));
  const jobs = createJobs({cwd, budgetMs, createAgent:() => ({handle})});
  t.after(async () => {
    if (jobs.active()) await jobs.stop(jobs.active());
    jobs.close();
    fs.rmSync(cwd, {recursive:true,force:true});
  });
  const disk = id => JSON.parse(fs.readFileSync(path.join(cwd,'.agis','jobs',id+'.json')));
  return {jobs,cwd,disk,createJobs};
}

test('job persists its policy and deadline before dispatch and forwards them to handle', async t => {
  let received;
  const f = await fixture(t, async (message, emit, options) => { received = options; });
  const job = f.jobs.submit({message:'check',requestId:'snapshot'});
  assert.equal(f.disk(job.id).policy.limits.jobBudgetMs, 900000);
  assert.equal(Date.parse(job.deadline)-Date.parse(job.startedAt), 1000);
  await until(() => job.finishedAt);
  assert.deepEqual(received.policy, f.disk(job.id).policy);
  assert.equal(received.deadline, job.deadline);
  assert.equal(job.status, 'succeeded');
});

test('whole-job budget keeps active work locked until signal cleanup settles, then persists failure', async t => {
  let signal, finish, late;
  const f = await fixture(t, (message, emit, options) => {
    signal=options.signal; late=emit;
    return new Promise(resolve => {finish=resolve;});
  }, 30);
  const job=f.jobs.submit({message:'hung',requestId:'budget'});
  await until(() => signal?.aborted);
  try {
    await delay(20);
    assert.equal(job.status,'running');
    assert.equal(job.phase,'stopping');
    assert.equal(job.finishedAt,undefined);
    assert.equal(f.jobs.active(),job.id);
    assert.throws(()=>f.jobs.submit({message:'overlap',requestId:'overlap'}),/工作/);
    f.jobs.close();
    assert.throws(()=>f.createJobs({cwd:f.cwd}),/已有.*运行/);
  } finally {finish();await f.jobs.stop(job.id);}
  assert.equal(signal.aborted,true);
  assert.equal(job.status,'failed');
  assert.equal(job.reason,'budget_exceeded');
  assert.equal(f.disk(job.id).reason,'budget_exceeded');
  assert.equal(f.jobs.active(),null);
  const saved=JSON.stringify(f.disk(job.id));
  late({type:'done',success:true,text:'late success'}); finish();
  await delay(10);
  assert.equal(JSON.stringify(f.disk(job.id)),saved);
  assert.equal(job.events.filter(e=>e.type==='job_end').length,1);
});

test('stop signals locally and waits for real cleanup before cancellation and slot release', async t => {
  let signal, reject;
  const f=await fixture(t,(m,e,options)=>{signal=options.signal;return new Promise((r,j)=>{reject=j;});},2000);
  const job=f.jobs.submit({message:'stop me',requestId:'stop'});
  await until(()=>signal);
  let settled=false;
  const stopped=f.jobs.stop(job.id).then(()=>{settled=true;});
  try {
    await delay(20);
    assert.equal(settled,false);
    assert.equal(job.status,'running');
    assert.equal(job.phase,'stopping');
    assert.equal(f.jobs.active(),job.id);
    assert.equal(f.jobs.control().paused,false);
    assert.throws(()=>f.jobs.submit({message:'overlap',requestId:'overlap'}),/工作/);
  } finally {reject(new Error('signal cleanup completed'));await stopped;}
  assert.equal(signal.aborted,true);
  assert.equal(job.status,'cancelled');
  assert.equal(job.reason,'user_cancelled');
  await delay(220);
  assert.equal(job.status,'cancelled');
  assert.equal(job.events.filter(e=>e.type==='job_end').length,1);
});

test('failure phases request user action only for balance or authentication, and retain classification', async t => {
  for (const [text,category,needsUser] of [
    ['HTTP 402 Insufficient Balance','balance',true],
    ['HTTP 401 invalid key','auth',true],
    ['HTTP 429 rate limit','rate_limit',false],
    ['ECONNRESET','network',false],
    ['ordinary failure','unknown',false],
  ]) {
    const f=await fixture(t,async()=>{throw new Error(text);});
    const job=f.jobs.submit({message:'failure',requestId:category});
    await until(()=>job.finishedAt);
    assert.equal(job.status,'failed');
    assert.equal(job.reason,category);
    assert.equal(job.needsUser,needsUser);
    assert.equal(job.failure.category,category);
    const phase=job.events.filter(e=>e.type==='phase').at(-1);
    assert.equal(phase.reason,category);
    assert.equal(phase.needsUser,needsUser);
  }
});

test('pause persists, keeps current work alive, and deduplicates before rejecting new submissions', async t => {
  let signal,finish;
  const f=await fixture(t,(m,e,options)=>{signal=options.signal;return new Promise(r=>{finish=r;});});
  assert.deepEqual(f.jobs.control(),{paused:false});
  const input={message:'current',requestId:'same'};
  const job=f.jobs.submit(input);
  await until(()=>signal);
  assert.deepEqual(f.jobs.setPaused(true),{paused:true});
  assert.equal(signal.aborted,false);
  assert.equal(f.jobs.submit(input).id,job.id);
  assert.throws(()=>f.jobs.submit({...input,message:'changed'}),/请求标识/);
  assert.throws(()=>f.jobs.submit({message:'new',requestId:'new'}),/暂停/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.cwd,'.agis','control.json'))).paused,true);
  const copy=f.jobs.control();copy.paused=false;
  assert.equal(f.jobs.control().paused,true);
  finish();await until(()=>job.finishedAt);f.jobs.close();
  const restored=f.createJobs({cwd:f.cwd,createAgent:()=>({handle:async()=>{}})});
  try {
    assert.equal(restored.control().paused,true);
    assert.equal(restored.submit(input).id,job.id);
    assert.throws(()=>restored.submit({message:'new',requestId:'new'}),/暂停/);
    restored.setPaused(false);
    const next=restored.submit({message:'new',requestId:'new'});
    await until(()=>next.finishedAt);
    assert.equal(next.status,'succeeded');
  } finally {restored.close();}
});

test('structured phases drive state while localized status and plan text do not guess phases', async t => {
  const f=await fixture(t,async(m,emit)=>{
    emit({type:'status',text:'经验、验收只是引用文字'});
    assert.equal(f.jobs.get(job.id).phase,'planning');
    emit({type:'plan',tasks:[]});
    assert.equal(job.phase,'planning');
    for(const phase of ['executing','verifying','reflecting']) {
      emit({type:'phase',phase,needsUser:false,reason:null});
      assert.equal(job.phase,phase);
    }
  });
  const job=f.jobs.submit({message:'phases',requestId:'phases'});
  await until(()=>job.finishedAt);
  assert.equal(job.status,'succeeded');
  for(const e of job.events.filter(e=>e.type==='phase')) {
    assert.equal(e.needsUser,false);assert.equal(e.reason,null);
  }
});

test('invalid budgets are rejected and a synchronous stop never starts the agent', async t => {
  const f=await fixture(t,()=>{throw new Error('must not start');});
  for(const budgetMs of [0,-1,NaN,Infinity,900001]) {
    assert.throws(()=>f.createJobs({cwd:path.join(f.cwd,String(budgetMs)),budgetMs}),/budgetMs/);
  }
  const job=f.jobs.submit({message:'cancel before dispatch',requestId:'early'});
  await f.jobs.stop(job.id);
  assert.equal(job.status,'cancelled');
  assert.equal(job.error,undefined);
});

test('原生无时限任务等待回答超过15分钟仍运行，手动停止仍有效',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let signal;
  const f=await fixture(t,async(_message,emit,options)=>{
    signal=options.signal;emit({type:'phase',phase:'waiting_user',needsUser:true,reason:'等待回答'});
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  },null);
  const job=f.jobs.submit({message:'等待用户回答',requestId:'no-limit'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(job.deadline,null);assert.equal(job.policy.limits.jobBudgetMs,null);
  assert.doesNotMatch(job.policy.rulesText,/最多 15 分钟/);
  t.mock.timers.tick(30*60*1000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(signal.aborted,false);assert.equal(job.status,'running');assert.equal(job.phase,'waiting_user');
  await f.jobs.stop(job.id);assert.equal(job.status,'cancelled');assert.equal(job.reason,'user_cancelled');
});

test('原生无时限任务超过原15分钟后可正常完成',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});let finish;
  const f=await fixture(t,()=>new Promise(resolve=>{finish=resolve;}),null);
  const job=f.jobs.submit({message:'较长任务',requestId:'long-success'});await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(16*60*1000);finish();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(job.status,'succeeded');assert.equal(job.reason,null);
});

test('HTTP原生入口显式传递无时限，规则面板与实际工作一致',async t=>{
  const {startServer}=await import('../src/web/server.mjs');const {createJobs}=await import('../src/jobs.mjs');
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-limit-'));
  let passedBudget;
  const {server,port}=await startServer({cwd,port:0,createJobManager:options=>{
    passedBudget=options.budgetMs;return createJobs({...options,createAgent:()=>({handle:async(_m,_e,{signal})=>new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))})});
  }});
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${port}`;
  assert.equal(passedBudget,null);
  const rules=await(await fetch(base+'/api/policy')).json();assert.equal(rules.limits.jobBudgetMs,null);
  const job=await(await fetch(base+'/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'等待测试',requestId:'native-http'})})).json();
  assert.equal(job.deadline,null);assert.equal(job.policy.hash,rules.hash);
  await new Promise(resolve=>setImmediate(resolve));
  const stopped=await(await fetch(base+'/api/jobs/'+job.id+'/stop',{method:'POST'})).json();assert.equal(stopped.status,'cancelled');
});
