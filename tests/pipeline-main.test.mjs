import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS } from '../src/adapters/registry.mjs';
import { runPipeline } from '../src/pipeline.mjs';
import { defaultRoutingConfig } from '../src/model-routing.mjs';

test('Hermes 计划直接执行，使用指定执行器并经过独立文件验收',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-plan-'));let runDir;let writes=0,checks=0;
  const ids=['test-main-writer','test-main-review'];
  t.after(()=>{for(const id of ids){const i=ADAPTERS.findIndex(a=>a.id===id);if(i>=0)ADAPTERS.splice(i,1);}fs.rmSync(cwd,{recursive:true,force:true});if(runDir)fs.rmSync(runDir,{recursive:true,force:true});});
  ADAPTERS.push({id:ids[0],run:async()=>{writes++;fs.writeFileSync(path.join(cwd,'done.txt'),'verified');return {ok:true,text:JSON.stringify({status:'ok',summary:'已写入',evidence:{changedFiles:['done.txt'],commands:[]}}),durationMs:1};}});
  ADAPTERS.push({id:ids[1],run:async()=>{checks++;assert.equal(fs.readFileSync(path.join(cwd,'done.txt'),'utf8'),'verified');return {ok:true,text:'{"verdict":"pass","reason":"已读取实际文件"}',durationMs:1};}});
  const result=await runPipeline({goal:'在隔离工作目录创建并验证一个文件',cwd,taskPlan:[{id:'t1',title:'写验证文件',goal:'创建 done.txt，内容必须是 verified，作为管线验证。',acceptance:['done.txt 内容为 verified'],allowedPaths:['done.txt'],adapterId:ids[0]}],plannerAdapter:'must-not-run',verifierAdapter:ids[1],routingConfig:{...defaultRoutingConfig(),allowUnverifiedIdentity:true}});
  runDir=result.runCtx.dir;
  assert.equal(path.dirname(runDir),path.join(cwd,'runs'));
  assert.equal(writes,1);assert.equal(checks,1);
  assert.equal(result.tasks[0].adapterId,ids[0]);
  assert.equal(result.verdicts.get('t1').verdict,'pass');
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir,'plan.json'),'utf8'))[0].adapterId,ids[0]);
});

test('每次运行保存冻结的接力配置初始证据',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-route-init-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const result=await runPipeline({
    goal:'确认运行开始时保存接力配置',
    cwd,
    concurrency:1,
    doVerify:false,
    taskPlan:[{id:'t1',title:'模拟执行',goal:'模拟一个不写文件的受控执行任务。',acceptance:['状态成功'],allowedPaths:['out.txt'],adapterId:'mock'}],
    routingConfig:defaultRoutingConfig(),
  });
  const initial=JSON.parse(fs.readFileSync(path.join(result.runCtx.dir,'routing','initial.json'),'utf8'));
  assert.equal(initial.config.enabled,true);
  assert.deepEqual(initial.sources,[{taskId:'t1',adapterId:'mock'}]);
});

test('未显式传验收器时在运行时解析 AGIS_VERIFIER 并执行独立性检查',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-runtime-verifier-'));
  const verifier='runtime-verifier';
  let checks=0;
  ADAPTERS.push({id:verifier,run:async()=>{checks++;return {ok:true,text:'{"verdict":"pass","reason":"独立验收"}'};}});
  const original=process.env.AGIS_VERIFIER;
  process.env.AGIS_VERIFIER=verifier;
  t.after(()=>{
    if(original===undefined)delete process.env.AGIS_VERIFIER;else process.env.AGIS_VERIFIER=original;
    const index=ADAPTERS.findIndex(adapter=>adapter.id===verifier);
    if(index>=0)ADAPTERS.splice(index,1);
    fs.rmSync(cwd,{recursive:true,force:true});
  });
  const {defaultRoutingConfig}=await import('../src/model-routing.mjs');
  const result=await runPipeline({
    goal:'验证未显式指定验收器时的运行时解析',
    cwd,
    concurrency:1,
    taskPlan:[{
      id:'t1',title:'验证验收器',goal:'创建一个可供独立验收读取的文件。',
      acceptance:['done.txt 存在'],allowedPaths:['done.txt'],adapterId:'mock',
      executionSource:[{
        candidateId:'writer',adapterId:'mock',providerId:'writer-provider',
        accountId:'writer-account',modelId:'writer-model',identityVerified:true,
      }],
    }],
    routingConfig:defaultRoutingConfig(),
    modelInventory:async()=>({
      candidates:[{
        candidateId:'verifier',adapterId:verifier,providerId:'verifier-provider',
        accountId:'verifier-account',modelId:'verifier-model',health:'ready',
        funding:'credits',remaining:1,unit:'credits',roleCapabilities:['verify'],
        identityVerified:true,
      }],
    }),
  });
  assert.equal(checks,1);
  assert.equal(result.verdicts.get('t1').by,verifier);
  assert.equal(result.verdicts.get('t1').verdict,'pass');
});
