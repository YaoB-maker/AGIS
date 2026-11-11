import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function fixture(t,extra={}) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-discovery-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const jobs=[],submissions=[];let busy=false;
  const put=(p,value)=>{const file=path.join(cwd,p);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
  const makeRun=(id='r1',status='rejected')=>{
    const task={id:'t1',cwd,title:'实现一个说明文件',goal:'在明确的工作范围实现说明文件并按原标准独立验收',allowedPaths:['out.txt'],acceptance:['out.txt 内容正确'],adapterId:'claude',status,attempt:1};
    put(`runs/${id}/meta.json`,{runId:id,cwd,goal:task.goal,finishedAt:'2026-11-10T08:00:00Z',status:status==='ok'?'ok':'failed'});
    put(`runs/${id}/tasks/t1.task.json`,task);put(`runs/${id}/tasks/t1.verify.json`,{verdict:status==='ok'?'pass':'fail',reason:'内容不符合原标准'});
    put(`runs/${id}/tasks/t1.result.json`,{status,summary:'实际结果',failure:{blockedAt:'内容不完整'}});
    put(`runs/${id}/mandate.json`,{tasks:[task]});return task;
  };
  const {createDiscovery}=await import('../src/discovery.mjs');
  const options={cwd,listJobs:()=>jobs,getJob:id=>jobs.find(j=>j.id===id),isBusy:()=>busy,submitJob:input=>{submissions.push(input);const j={...input,id:'new-'+submissions.length,status:'running'};jobs.push(j);return j;},...extra};
  const create=()=>createDiscovery(options);const d=create();t.after(()=>d.close());
  return {cwd,d,create,put,makeRun,jobs,submissions,setBusy:v=>busy=v};
}

test('接力验收通过后巡检不把原失败尝试重新列为待办',async t=>{
  const f=await fixture(t),original=f.makeRun();
  f.put('runs/r1/tasks/t1-relay1.task.json',{...original,id:'t1-relay1',status:'ok'});
  f.put('runs/r1/tasks/t1-relay1.verify.json',{verdict:'pass'});
  assert.equal(f.d.scan().candidates.filter(c=>c.kind==='unfinished_run').length,0);
});

test('只读巡检生成有来源和验收的候选，不创建任何业务工作',async t=>{
  const f=await fixture(t);f.makeRun();const state=f.d.scan();
  assert.equal(f.submissions.length,0);assert.equal(state.scan.status,'completed');
  const c=state.candidates.find(c=>c.kind==='unfinished_run');assert.ok(c);
  assert.equal(c.status,'proposed');assert.equal(c.action,'retry');assert.equal(c.source.runId,'r1');
  assert.ok(c.evidence.length);assert.deepEqual(c.suggestedPaths,['out.txt']);assert.ok(c.acceptance.length);
  const second=f.d.scan();assert.equal(second.candidates.length,state.candidates.length);
});

test('忽略跨重启保持，源证据改变重新建议，已通过的源不再建议',async t=>{
  const f=await fixture(t);f.makeRun();const c=f.d.scan().candidates[0];f.d.dismiss(c.id,c.revision);
  const reopened=f.create();t.after(()=>reopened.close());
  assert.equal(reopened.scan().candidates[0].status,'dismissed');
  f.put('runs/r1/tasks/t1.verify.json',{verdict:'fail',reason:'新的验收证据'});
  assert.equal(reopened.scan().candidates[0].status,'proposed');
  f.makeRun('r1','ok');assert.equal(reopened.scan().candidates[0].status,'resolved');
});

test('预览不执行，明确确认沿用原契约，重复确认只提交一次',async t=>{
  const f=await fixture(t);f.makeRun();const c=f.d.scan().candidates[0],p=f.d.preview(c.id);
  assert.equal(f.submissions.length,0);assert.deepEqual(p.tasks[0].allowedPaths,['out.txt']);
  assert.deepEqual(p.tasks[0].acceptance,['out.txt 内容正确']);
  const first=f.d.submit(c.id,p.reviewToken),again=f.d.submit(c.id,p.reviewToken);
  assert.equal(first.job.id,again.job.id);assert.equal(f.submissions.length,1);
  assert.equal(f.submissions[0].retryRunId,'r1');
});

test('证据或规则变动后旧预览不能提交，忙碌时扫描推迟',async t=>{
  const f=await fixture(t);f.makeRun();const c=f.d.scan().candidates[0],p=f.d.preview(c.id);
  f.put('runs/r1/tasks/t1.verify.json',{verdict:'fail',reason:'已经变化'});
  assert.throws(()=>f.d.submit(c.id,p.reviewToken),/变化|重新|过期/);assert.equal(f.submissions.length,0);
  f.setBusy(true);const scan=f.d.scan();assert.equal(scan.scan.status,'deferred');assert.equal(f.submissions.length,0);
});

test('用户取消不重新找活，认证失败和复盘失败只给聊天草稿',async t=>{
  const f=await fixture(t);f.makeRun();f.put('runs/r1/meta.json',{runId:'r1',cwd:f.cwd,status:'cancelled',finishedAt:'now'});
  f.jobs.push({id:'j1',status:'failed',reason:'auth',message:'请检查项目',error:'HTTP 401'});
  f.makeRun('r2','ok');f.put('runs/r2/learning.json',{status:'failed',saved:false,error:'复盘超时'});
  const candidates=f.d.scan().candidates.filter(c=>c.status==='proposed');assert.equal(candidates.length,2);
  assert.ok(candidates.every(c=>c.action==='draft'));
  const p=f.d.preview(candidates[0].id);assert.ok(p.draftMessage);assert.throws(()=>f.d.submit(p.id,p.reviewToken),/聊天|直接|草稿/);
  assert.equal(f.submissions.length,0);
});

test('坏记录不自动解决旧候选，链接不读，凭证不进入候选与预览',async t=>{
  const secret='sk-discovery-private-123456';process.env.AGIS_DISCOVERY_TEST_KEY=secret;t.after(()=>delete process.env.AGIS_DISCOVERY_TEST_KEY);
  const f=await fixture(t);f.makeRun();f.put('runs/r1/tasks/t1.verify.json',{verdict:'fail',reason:'错误 '+secret});
  const c=f.d.scan().candidates[0];assert.doesNotMatch(JSON.stringify(f.d.view()),/sk-discovery-private-123456/);
  assert.doesNotMatch(JSON.stringify(f.d.preview(c.id)),/sk-discovery-private-123456/);
  fs.writeFileSync(path.join(f.cwd,'runs/r1/tasks/t1.task.json'),'{bad');
  const partial=f.d.scan();assert.equal(partial.scan.status,'partial');assert.notEqual(partial.candidates[0].status,'resolved');
});

test('巡检开关与间隔保持，关闭后计时器清理，候选库损坏不覆盖',async t=>{
  const timers=new Set();const setTimer=fn=>{const timer={fn,unref(){}};timers.add(timer);return timer;};const clearTimer=t=>timers.delete(t);
  const f=await fixture(t,{setTimer,clearTimer});f.d.start();assert.equal(timers.size,0);
  f.d.configure({enabled:true,intervalMinutes:10});assert.equal(timers.size,1);f.d.close();assert.equal(timers.size,0);
  const other=f.create();t.after(()=>other.close());assert.equal(other.view().config.enabled,true);
  f.put('.agis/discovery/state.json',{broken:'unsupported'});const before=fs.readFileSync(path.join(f.cwd,'.agis/discovery/state.json'),'utf8');
  const bad=f.create();t.after(()=>bad.close());assert.equal(bad.view().scan.status,'failed');assert.throws(()=>bad.scan(),/损坏|候选/);
  assert.equal(fs.readFileSync(path.join(f.cwd,'.agis/discovery/state.json'),'utf8'),before);
});

test('计时器只生成候选，不执行；规则改变使确认失效',async t=>{
  const {policySnapshot}=await import('../src/policy.mjs');let version='first';
  const timers=new Set(),setTimer=fn=>{const timer={fn,unref(){}};timers.add(timer);return timer;};
  const f=await fixture(t,{setTimer,clearTimer:t=>timers.delete(t),policy:()=>({...policySnapshot(),version})});
  f.makeRun();f.d.start();f.d.configure({enabled:true});
  const timer=[...timers][0];timers.delete(timer);timer.fn();
  const c=f.d.view().candidates[0];assert.ok(c);assert.equal(f.submissions.length,0);
  const p=f.d.preview(c.id);version='changed';
  assert.throws(()=>f.d.submit(c.id,p.reviewToken),/变化|重新|过期/);assert.equal(f.submissions.length,0);
  f.d.configure({enabled:false});assert.equal(timers.size,0);
});

test('链接来源和模拟运行不生成可执行建议',async t=>{
  const f=await fixture(t);f.makeRun('simulated');
  f.put('runs/simulated/meta.json',{runId:'simulated',cwd:f.cwd,status:'failed',finishedAt:'now',simulated:true});
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'agis-discovery-outside-'));
  t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  fs.mkdirSync(path.join(f.cwd,'runs'),{recursive:true});
  fs.symlinkSync(outside,path.join(f.cwd,'runs','linked'),'junction');
  assert.equal(f.d.scan().candidates.length,0);assert.equal(f.submissions.length,0);
});

test('未启动的计划项也会建议，认证或额度失败运行仅提供草稿',async t=>{
  const f=await fixture(t),task=f.makeRun();
  fs.rmSync(path.join(f.cwd,'runs/r1/tasks'),{recursive:true});
  f.put('runs/r1/plan.json',[{...task,status:'pending'}]);
  const c=f.d.scan().candidates[0];assert.ok(c);assert.equal(c.action,'retry');
  f.jobs.push({id:'auth-job',runId:'r1',status:'failed',reason:'auth'});
  const next=f.d.scan().candidates[0];assert.equal(next.action,'draft');
  const p=f.d.preview(next.id);assert.equal(p.action,'draft');assert.equal(f.submissions.length,0);
});

test('项目规则文件变化撤销旧确认，缺少原授权快照只能提供草稿',async t=>{
  const f=await fixture(t);f.makeRun();fs.writeFileSync(path.join(f.cwd,'AGENTS.md'),'规则一');
  const c=f.d.scan().candidates[0],p=f.d.preview(c.id);
  fs.writeFileSync(path.join(f.cwd,'AGENTS.md'),'规则二：改变原范围要求');
  assert.throws(()=>f.d.submit(c.id,p.reviewToken),/变化|重新|过期/);assert.equal(f.submissions.length,0);
  fs.rmSync(path.join(f.cwd,'runs/r1/mandate.json'));
  assert.equal(f.d.scan().candidates[0].action,'draft');
});

test('候选达到容量上限明确报告，不能丢弃已忽略的证据',async t=>{
  const f=await fixture(t);f.makeRun();const c=f.d.scan().candidates[0];f.d.dismiss(c.id,c.revision);
  for(let i=0;i<200;i++)f.jobs.push({id:'failed-'+i,status:'failed',message:'未完成',reason:'auth'});
  const full=f.d.scan();assert.equal(full.scan.status,'partial');assert.match(full.scan.reason,/容量/);
  assert.equal(full.candidates.find(x=>x.id===c.id).status,'dismissed');
  f.jobs.length=0;const again=f.d.scan();assert.equal(again.candidates.find(x=>x.id===c.id).status,'dismissed');
});

test('计划或复盘证据丢失不能把旧建议标为已解决',async t=>{
  const f=await fixture(t),task=f.makeRun();
  fs.rmSync(path.join(f.cwd,'runs/r1/tasks'),{recursive:true});f.put('runs/r1/plan.json',[task]);
  const c=f.d.scan().candidates[0];assert.equal(c.status,'proposed');
  fs.rmSync(path.join(f.cwd,'runs/r1/plan.json'));
  const missing=f.d.scan();assert.equal(missing.scan.status,'partial');assert.equal(missing.candidates.find(x=>x.id===c.id).status,'proposed');
  f.makeRun('r2','ok');f.put('runs/r2/learning.json',{status:'failed',error:'失败'});
  const learning=f.d.scan().candidates.find(x=>x.kind==='learning_failure');assert.ok(learning);
  fs.rmSync(path.join(f.cwd,'runs/r2/learning.json'));
  const withoutLearning=f.d.scan();assert.equal(withoutLearning.scan.status,'partial');assert.equal(withoutLearning.candidates.find(x=>x.id===learning.id).status,'proposed');
});

test('无原授权快照的计划草稿也保留缺失来源，不误标已解决',async t=>{
  const f=await fixture(t),task=f.makeRun();fs.rmSync(path.join(f.cwd,'runs/r1/mandate.json'));fs.rmSync(path.join(f.cwd,'runs/r1/tasks'),{recursive:true});
  f.put('runs/r1/plan.json',[task,{...task,id:'t2',allowedPaths:['other.txt']}]);
  const c=f.d.scan().candidates[0];assert.equal(c.action,'draft');
  f.put('runs/r1/plan.json',[{...task,status:'ok'}]);
  const subset=f.d.scan();assert.equal(subset.scan.status,'partial');assert.equal(subset.candidates[0].status,'proposed');
  fs.rmSync(path.join(f.cwd,'runs/r1/plan.json'));
  const missing=f.d.scan();assert.equal(missing.scan.status,'partial');assert.equal(missing.candidates[0].status,'proposed');
});
