import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const task={id:'t1',title:'写说明',goal:'在工作目录写一份清晰准确的项目使用说明。',acceptance:['README.md 存在'],allowedPaths:['README.md'],adapterId:'mock'};
function workspace(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agis-main-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}

test('主控的有效计划直接交给执行管线，结束后依据验收复盘', async t => {
  const { createMainAgent } = await import('../src/main-agent.mjs');
  const cwd=workspace(t);const calls=[];const events=[];
  const runCtx={id:'test-run',dir:path.join(cwd,'runs','test-run')};
  const agent=createMainAgent({cwd,allowedAdapters:['mock'],buildContext:()=>({}),
    runMain:async ({purpose,prompt})=>{
      calls.push(purpose);
      if(purpose==='reflect'){assert.match(prompt,/验收未通过/);return {ok:true,text:'{"summary":"保留失败原因"}',learningChanges:[]};}
      return {ok:true,text:JSON.stringify({action:'dispatch',say:'开始检查',goal:'编写项目使用说明文档',tasks:[task]})};
    },
    run:async options=>{
      calls.push('execute');assert.equal(options.taskPlan[0].adapterId,'mock');assert.equal(options.concurrency,1);
      const executed={...options.taskPlan[0],status:'rejected'};
      return {runCtx,tasks:[executed],results:new Map([['t1',{task:executed,result:{status:'rejected',summary:'声称写好',evidence:{changedFiles:['README.md'],commands:[]}}}]]),verdicts:new Map([['t1',{verdict:'fail',reason:'内容缺失'}]]),summary:'0 项完成，1 项验收未通过'};
    }});
  await agent.handle('帮我写一份说明文档',event=>events.push(event));
  assert.deepEqual(calls,['decide','execute','reflect']);
  assert.ok(events.some(e=>e.type==='done'&&e.text.includes('验收未通过')));
  const learning=JSON.parse(fs.readFileSync(path.join(runCtx.dir,'learning.json'),'utf8'));
  assert.equal(learning.saved,false);
});

test('主控输出非法计划时不派发任务，也不静默调用其他模型', async t => {
  const { createMainAgent } = await import('../src/main-agent.mjs');
  let executions=0;const events=[];
  const agent=createMainAgent({cwd:workspace(t),allowedAdapters:['mock'],buildContext:()=>({}),runMain:async()=>({ok:true,text:JSON.stringify({action:'dispatch',goal:'执行一项危险的越界任务',tasks:[{...task,allowedPaths:['../outside']}]})}),run:async()=>{executions++;}});
  await agent.handle('开始',event=>events.push(event));
  assert.equal(executions,0);
  assert.ok(events.some(e=>String(e.text).includes('路径')));
});

test('主控不可用明确报告，普通回答不调用执行或复盘', async t => {
  const { createMainAgent } = await import('../src/main-agent.mjs');
  const events=[];let count=0;
  const agent=createMainAgent({cwd:workspace(t),buildContext:()=>({}),runMain:async()=>{count++;return {ok:false,error:'Hermes unavailable'};},run:async()=>{throw new Error('不应执行');}});
  await agent.handle('你好',event=>events.push(event));
  assert.equal(count,1);
  assert.ok(events.some(e=>String(e.text).includes('Hermes unavailable')));
  assert.equal(agent.history[0].role,'user');
});

test('模型余额不足明确说明，不派发或静默切换',async t=>{
  const {createMainAgent}=await import('../src/main-agent.mjs');const events=[];
  const agent=createMainAgent({cwd:workspace(t),buildContext:()=>({}),runMain:async()=>({ok:false,error:'HTTP 402: DeepSeek: Insufficient Balance'}),run:async()=>{throw new Error('不应执行');}});
  await agent.handle('开始工作',event=>events.push(event));
  assert.ok(events.some(e=>String(e.text).includes('余额不足')));
  assert.equal(events.filter(e=>e.type==='plan').length,0);
});

test('明确重试沿用原任务的验收与范围，不采用模型提出的新范围', async t=>{
  const {createMainAgent}=await import('../src/main-agent.mjs');
  const cwd=workspace(t),oldDir=path.join(cwd,'runs','old-run','tasks');fs.mkdirSync(oldDir,{recursive:true});
  fs.writeFileSync(path.join(cwd,'runs','old-run','meta.json'),JSON.stringify({goal:'原始使用说明任务',finishedAt:'2026-11-09'}));
  fs.writeFileSync(path.join(oldDir,'t1.task.json'),JSON.stringify({...task,cwd,status:'failed'}));
  fs.writeFileSync(path.join(oldDir,'t1.result.json'),JSON.stringify({status:'failed',failure:{blockedAt:'缺少说明',changed:'未改',nextApproach:'补全说明'}}));
  let attempted=false;
  const agent=createMainAgent({cwd,allowedAdapters:['mock'],buildContext:()=>({}),runMain:async()=>({ok:true,text:'{"action":"retry","runId":"old-run","tasks":[{"allowedPaths":["."]}]}'}),run:async options=>{attempted=true;assert.deepEqual(options.taskPlan[0].allowedPaths,task.allowedPaths);assert.deepEqual(options.taskPlan[0].acceptance,task.acceptance);assert.match(options.taskPlan[0].goal,/缺少说明/);throw new Error('测试到此结束');}});
  await agent.handle('按原标准重试上次失败的任务',()=>{});
  assert.equal(attempted,true);
});

test('活动工作固定配置，设置变更仅作用下一项工作',async t=>{const {createMainAgent}=await import('../src/main-agent.mjs');const {saveSettings}=await import('../src/settings.mjs');const cwd=workspace(t);saveSettings(cwd,{model:'before'});const models=[];const agent=createMainAgent({cwd,allowedAdapters:['mock'],buildContext:()=>({}),runMain:async({purpose,env})=>{models.push(env.AGIS_HERMES_MODEL);return purpose==='decide'?{ok:true,text:JSON.stringify({action:'dispatch',goal:'验证配置在当前工作中保持不变',tasks:[task]})}:{ok:true,text:'已复盘',learningChanges:[]};},run:async()=>{saveSettings(cwd,{model:'after'});return {runCtx:{id:'snapshot',dir:path.join(cwd,'runs','snapshot')},tasks:[{...task,status:'ok'}],results:new Map(),verdicts:new Map([['t1',{verdict:'pass'}]]),summary:'完成'};}});await agent.handle('开始工作');assert.deepEqual(models,['before','before']);});
