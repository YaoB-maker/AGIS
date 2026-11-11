import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createJobs} from '../src/jobs.mjs';
import {createMainAgent} from '../src/main-agent.mjs';

const gate=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function until(fn){const end=Date.now()+2000;while(!fn()){assert.ok(Date.now()<end,'state transition timed out');await new Promise(r=>setTimeout(r,5));}}
function workspace(t){const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-delivery-'));t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));return cwd;}
const spec={id:'t1',title:'生成说明',goal:'只在明确授权的范围生成一份可验证的说明文件',allowedPaths:['out.txt'],acceptance:['实际文件正确'],adapterId:'mock'};

test('简单的一次通过任务立即交付，不调用复盘模型',async t=>{
  const cwd=workspace(t),calls=[],events=[];
  const agent=createMainAgent({cwd,allowedAdapters:['mock'],buildContext:()=>({}),runMain:async({purpose})=>{calls.push(purpose);return {ok:true,text:JSON.stringify({action:'dispatch',goal:'生成并独立验收项目说明文件',tasks:[spec]})};},run:async()=>({runCtx:{id:'r',dir:path.join(cwd,'runs/r')},tasks:[{...spec,status:'ok'}],results:new Map(),verdicts:new Map([['t1',{verdict:'pass'}]]),summary:'业务验收通过'})});
  await agent.handle('生成说明',e=>events.push(e));
  assert.deepEqual(calls,['decide']);
  assert.ok(events.some(e=>e.type==='done'&&e.success===true));
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd,'runs/r/learning.json'))).status,'skipped');
});

test('业务完成释放输入，后台复盘不改变业务成功；新工作等待取消清理',async t=>{
  const cwd=workspace(t),started=gate(),cleaned=gate();let nextStarted=false;
  const jobs=createJobs({cwd,createAgent:()=>({handle:async(message,emit)=>{
    if(message==='next'){nextStarted=true;return;}
    emit({type:'done',runId:'r',success:true,text:'已验收交付'});
    return {learning:{run:async({signal})=>{started.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));await cleaned.promise;return {status:'cancelled',saved:false};}}};
  }})});
  t.after(()=>jobs.close());
  const first=jobs.submit({message:'first',requestId:'first'});
  await until(()=>first.status==='succeeded');
  await until(()=>first.learning?.status==='running');await started.promise;
  assert.equal(jobs.active(),null);
  const second=jobs.submit({message:'next',requestId:'next'});
  await new Promise(r=>setTimeout(r,15));assert.equal(nextStarted,false);
  assert.equal(second.status,'running');
  cleaned.resolve();await until(()=>second.status==='succeeded');
  assert.equal(first.status,'succeeded');assert.equal(first.learning.status,'cancelled');
  assert.equal(nextStarted,true);
});

test('后台复盘失败保留已验收交付状态，服务关闭等待后台清理才释放项目锁',async t=>{
  const cwd=workspace(t),release=gate();let signal;
  const jobs=createJobs({cwd,createAgent:()=>({handle:async(m,emit)=>{emit({type:'done',runId:'r',success:true,text:'交付'});return {learning:{run:async options=>{signal=options.signal;await release.promise;throw Error('复盘超时');}}};}})});
  const j=jobs.submit({message:'work',requestId:'work'});
  await until(()=>j.learning?.status==='running');
  jobs.close();assert.equal(signal.aborted,true);
  assert.throws(()=>createJobs({cwd}),/已有.*运行/);
  release.resolve();await until(()=>!jobs.backgroundBusy());
  assert.equal(j.status,'succeeded');assert.equal(j.learning.status,'cancelled');
  const reopened=createJobs({cwd});reopened.close();
});

test('重启不重新运行后台复盘，终态交付保持不变',t=>{
  const cwd=workspace(t),dir=path.join(cwd,'.agis/jobs');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'old.json'),JSON.stringify({id:'old',status:'succeeded',phase:'succeeded',runId:'r',finishedAt:'2026-11-10',events:[],learning:{status:'running',saved:false}}));
  const jobs=createJobs({cwd,createAgent:()=>{throw Error('不得自动运行');}});t.after(()=>jobs.close());
  assert.equal(jobs.get('old').status,'succeeded');assert.equal(jobs.get('old').learning.status,'interrupted');
});

test('停止后台复盘只取消复盘，保持原交付与独立验收结果',async t=>{
  const cwd=workspace(t);
  const jobs=createJobs({cwd,createAgent:()=>({handle:async(m,emit)=>{emit({type:'done',runId:'r',success:true,text:'交付'});return {learning:{run:async({signal})=>{await new Promise(r=>signal.addEventListener('abort',r,{once:true}));return {status:'succeeded',saved:true};}}};}})});t.after(()=>jobs.close());
  const j=jobs.submit({message:'work',requestId:'stop-background'});await until(()=>j.learning?.status==='running');
  await jobs.stop(j.id);assert.equal(j.status,'succeeded');assert.equal(j.learning.status,'cancelled');assert.equal(j.learning.saved,false);assert.equal(j.events.find(e=>e.type==='done').success,true);
});

test('只有使用统计变化的复盘不标为学到了新方法',async t=>{
  const {meaningfulLearningChanges}=await import('../src/reflection.mjs');
  assert.deepEqual(meaningfulLearningChanges(['skills/.usage.json','skills/.curator_state']),[]);
  assert.deepEqual(meaningfulLearningChanges(['skills/coding/SKILL.md','memories/project.md']),['skills/coding/SKILL.md','memories/project.md']);
});

test('后台预算用尽结束复盘，但不改变交付终态',async t=>{
  const {createLearningQueue}=await import('../src/background-learning.mjs');const cwd=workspace(t);
  const j={id:'j',runId:'r',status:'succeeded',deadline:new Date(Date.now()+5000).toISOString(),policy:{limits:{reflectionBudgetMs:20}}};
  const queue=createLearningQueue({cwd,event:(job,{type,...state})=>job.learning=state});
  // Production requires at least a 1-second remaining budget; use the frozen
  // budget value to verify it is not silently enlarged to a new default.
  queue.start(j,{run:async()=>{throw Error('Budget too short must not dispatch');}});
  assert.equal(j.learning.status,'skipped');assert.equal(j.status,'succeeded');
});

test('规划报告真实等待进度，结束后不继续产生进度事件',async t=>{
  const cwd=workspace(t),release=gate(),events=[];let request;
  const agent=createMainAgent({cwd,planningHeartbeatMs:5,buildContext:()=>({projectRules:'项目原规则'}),runMain:async options=>{request=options;await release.promise;return {ok:true,text:'{"action":"reply","text":"已答复"}'};}});
  const work=agent.handle('当前请求不得重复出现',e=>events.push(e));
  await until(()=>events.some(e=>e.type==='progress'&&e.elapsedMs>0));
  assert.equal((request.prompt.match(/当前请求不得重复出现/g)||[]).length,1);
  release.resolve();await work;const count=events.length;await new Promise(r=>setTimeout(r,20));
  assert.equal(events.length,count);assert.ok(events.some(e=>e.type==='progress'&&e.stage==='planned'));
});

test('无法保存复盘记录时不启动模型，不丢已交付状态',async t=>{
  const {createLearningQueue}=await import('../src/background-learning.mjs');const cwd=workspace(t);
  fs.mkdirSync(path.join(cwd,'runs'),{recursive:true});fs.writeFileSync(path.join(cwd,'runs','r'),'not a directory');
  let calls=0;const j={id:'j',runId:'r',status:'succeeded',deadline:new Date(Date.now()+5000).toISOString()};
  const queue=createLearningQueue({cwd,event:(job,{type,...state})=>job.learning=state});
  queue.start(j,{run:async()=>{calls++;return {status:'succeeded'};}});
  await until(()=>!queue.busy());
  assert.equal(calls,0);assert.equal(j.status,'succeeded');assert.equal(j.learning.status,'failed');
});

test('后台模型错误只标记复盘失败，不改变交付状态',async t=>{
  const cwd=workspace(t);
  const jobs=createJobs({cwd,createAgent:()=>({handle:async(m,emit)=>{emit({type:'done',success:true,text:'交付通过'});return {learning:{run:async()=>{throw Error('模型连接失败');}}};}})});t.after(()=>jobs.close());
  const j=jobs.submit({message:'work',requestId:'failed-reflection'});await until(()=>j.learning?.status==='failed');
  assert.equal(j.status,'succeeded');assert.equal(j.error,undefined);assert.equal(j.events.some(e=>e.type==='error'),false);
});

test('后台实际超时中止并保留清理后证据，不延长原预算',async t=>{
  const {createLearningQueue}=await import('../src/background-learning.mjs');const cwd=workspace(t);
  const j={id:'j',runId:'r',status:'succeeded',deadline:new Date(Date.now()+5000).toISOString(),policy:{limits:{reflectionBudgetMs:1000}}};
  const queue=createLearningQueue({cwd,event:(job,{type,...state})=>job.learning=state});let budget;
  queue.start(j,{run:async({signal,timeoutMs})=>{budget=timeoutMs;await new Promise(r=>signal.addEventListener('abort',r,{once:true}));return {status:'failed',versionId:'audit-version',changedFiles:['skills/.usage.json']};}});
  await until(()=>!queue.busy());assert.equal(budget,1000);assert.equal(j.status,'succeeded');
  assert.equal(j.learning.status,'failed');assert.equal(j.learning.reason,'learning_budget_exceeded');
  assert.equal(j.learning.versionId,'audit-version');
});

test('复盘事件持久化抛错不能留下队列条目或启动模型',async t=>{
  const {createLearningQueue}=await import('../src/background-learning.mjs');const cwd=workspace(t);let calls=0,idle=0;
  const j={id:'j',runId:'r',status:'succeeded',deadline:new Date(Date.now()+5000).toISOString()};
  const queue=createLearningQueue({cwd,event:()=>{throw Object.assign(Error('write denied'),{code:'EACCES'});},onIdle:()=>idle++});
  queue.start(j,{run:async()=>{calls++;return {status:'succeeded'};}});
  await queue.cancelAll();assert.equal(queue.busy(),false);assert.equal(calls,0);assert.ok(idle>0);assert.equal(j.status,'succeeded');
});

test('可选 learning.json 写入失败不吞掉业务交付成功',async t=>{
  const cwd=workspace(t),runDir=path.join(cwd,'runs/r');fs.mkdirSync(path.join(runDir,'learning.json'),{recursive:true});const events=[];
  const agent=createMainAgent({cwd,allowedAdapters:['mock'],buildContext:()=>({}),runMain:async()=>({ok:true,text:JSON.stringify({action:'dispatch',goal:'生成并独立验收项目说明文件',tasks:[spec]})}),run:async()=>({runCtx:{id:'r',dir:runDir},tasks:[{...spec,status:'ok'}],results:new Map(),verdicts:new Map([['t1',{verdict:'pass'}]]),summary:'交付通过'})});
  await agent.handle('执行',e=>events.push(e));
  assert.ok(events.some(e=>e.type==='done'&&e.success===true));assert.equal(events.some(e=>e.type==='error'),false);
  assert.ok(events.some(e=>e.type==='learning'&&e.status==='failed'));
});

test('待发纠正占用写入互斥，恢复不能绕过它；服务关闭期间维护锁保持',async t=>{
  const cwd=workspace(t),cleanup=gate();let aborted=false;
  const jobs=createJobs({cwd,createAgent:()=>({handle:async(m,emit)=>{emit({type:'done',runId:'r',success:true,text:'交付'});if(m==='first')return {learning:{run:async({signal})=>{await new Promise(r=>signal.addEventListener('abort',()=>{aborted=true;r();},{once:true}));await cleanup.promise;return {status:'cancelled'};}}};}})});
  const first=jobs.submit({message:'first',requestId:'first'});await until(()=>first.learning?.status==='running');
  t.after(()=>{cleanup.resolve();return jobs.close();});
  const amended=jobs.amend(first.id,{message:'纠正要求',requestId:'amend'});await until(()=>aborted);
  await assert.rejects(jobs.withMaintenance(async()=>{}),/当前.*工作|纠正|恢复/);
  cleanup.resolve();const next=await amended;await until(()=>next.status==='succeeded');
  const gateRestore=gate();const maintenance=jobs.withMaintenance(async()=>{await gateRestore.promise;});
  assert.throws(()=>jobs.submit({message:'new',requestId:'new'}),/恢复|维护/);
  jobs.close();assert.throws(()=>createJobs({cwd}),/已有.*运行/);
  gateRestore.resolve();await maintenance;const reopened=createJobs({cwd});reopened.close();
});
