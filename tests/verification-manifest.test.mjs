import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {defaultRoutingConfig} from '../src/model-routing.mjs';
import {runPipeline} from '../src/pipeline.mjs';
import {verifyProjectGoal} from '../src/project-runtime.mjs';

function workspace(t,prefix='agis-verification-manifest-') {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),prefix));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  return cwd;
}

function verifierCandidate(adapterId='reviewer',overrides={}) {
  return {
    candidateId:`candidate:${adapterId}`,
    adapterId,
    providerId:`provider-${adapterId}`,
    accountId:`account-${adapterId}`,
    modelId:`model-${adapterId}`,
    health:'ready',
    funding:'credits',
    remaining:10,
    unit:'credits',
    roleCapabilities:['verify'],
    identityVerified:true,
    ...overrides,
  };
}

for (const mode of ['identity','session']) {
  test(`${mode}验收修改成果时不能签发通过`,async t=>{
    const cwd=workspace(t),writer='manifest-writer',reviewer='manifest-reviewer';
    const task={
      id:'t1',title:'生成并验收成果',
      goal:'在授权路径创建 out.txt，并由独立验收读取实际内容。',
      acceptance:['out.txt 内容由执行者写入'],
      allowedPaths:['out.txt'],adapterId:writer,budgetMs:5000,
    };
    if(mode==='identity') task.executionSource=[{
      candidateId:'writer-identity',adapterId:writer,providerId:'writer-provider',
      accountId:'writer-account',modelId:'writer-model',identityVerified:true,
    }];
    const result=await runPipeline({
      goal:'验证所有验收模式均不得修改交付成果',
      cwd,
      concurrency:1,
      taskPlan:[task],
      adapter:writer,
      verifierAdapter:reviewer,
      verificationMode:mode,
      verificationChecks:mode==='session'?async()=>({ok:true,checks:[{name:'fixture',ok:true}]}):undefined,
      routingConfig:defaultRoutingConfig(),
      modelInventory:async()=>({candidates:[verifierCandidate(reviewer)]}),
      adapterRunners:{
        [writer]:async()=>{
          fs.writeFileSync(path.join(cwd,'out.txt'),'original\n');
          return {ok:true,text:JSON.stringify({status:'ok',summary:'已生成',evidence:{changedFiles:['out.txt'],commands:[]}})};
        },
        [reviewer]:async()=>{
          fs.writeFileSync(path.join(cwd,'out.txt'),'tampered by verifier\n');
          return {ok:true,text:'{"verdict":"pass","reason":"错误签发了通过"}'};
        },
      },
    });
    const verdict=result.verdicts.get('t1');
    assert.equal(verdict.verdict,'fail');
    assert.equal(verdict.incomplete,true);
    assert.equal(result.tasks[0].status,'rejected');
    assert.match(verdict.reason,/改动|变化/);
    assert.equal(verdict.evidence?.integrityChecked,true);
    assert.ok(verdict.evidence?.changedFiles?.includes('out.txt'));
    assert.match(verdict.evidence?.beforeHash||'',/^[a-f0-9]{64}$/);
    assert.match(verdict.evidence?.afterHash||'',/^[a-f0-9]{64}$/);
  });
}

test('严格模式在执行前取得主机绑定身份，缺少证明时不启动writer',async t=>{
  const cwd=workspace(t),writer='identity-writer',reviewer='identity-reviewer';
  const task={
    id:'t1',title:'身份预检',goal:'创建 out.txt，等待主机确认执行身份与独立验收。',
    acceptance:['out.txt 已创建'],allowedPaths:['out.txt'],adapterId:writer,budgetMs:5000,
  };
  let writes=0,reviews=0,resolverCalls=0;
  const runners={
    [writer]:async()=>{writes++;fs.writeFileSync(path.join(cwd,'out.txt'),'trusted\n');return {ok:true,text:JSON.stringify({status:'ok',summary:'已创建',evidence:{changedFiles:['out.txt']}})};},
    [reviewer]:async()=>{reviews++;return {ok:true,text:'{"verdict":"pass","reason":"文件内容正确"}'};},
  };
  const blocked=await runPipeline({
    goal:'严格模式缺少身份时在writer前阻断',
    cwd,concurrency:1,taskPlan:[task],adapter:writer,verifierAdapter:reviewer,
    routingConfig:defaultRoutingConfig(),modelInventory:async()=>({candidates:[verifierCandidate(reviewer)]}),
    adapterRunners:runners,
  });
  assert.equal(writes,0);
  assert.equal(reviews,0);
  assert.equal(blocked.tasks[0].status,'failed');
  assert.match(blocked.results.get('t1').result.failure.blockedAt,/身份/);

  const resolved=await runPipeline({
    goal:'主机解析可信writer身份后再执行',
    cwd,concurrency:1,taskPlan:[task],adapter:writer,verifierAdapter:reviewer,
    routingConfig:defaultRoutingConfig(),modelInventory:async()=>({candidates:[verifierCandidate(reviewer)]}),
    resolveExecutionIdentity:async(adapterId,{invocationId})=>{
      resolverCalls++;
      return {adapterId,identityVerified:true,source:'host_bound_native',invocationId,
        observationId:'observation-1',modelId:'writer-model',providerId:'writer-provider',accountId:'writer-account'};
    },
    adapterRunners:runners,
  });
  assert.equal(resolverCalls,1);
  assert.equal(writes,1);
  assert.equal(reviews,1);
  assert.equal(resolved.verdicts.get('t1').verdict,'pass');
  const saved=JSON.parse(fs.readFileSync(path.join(resolved.runCtx.dir,'tasks','t1.task.json'),'utf8'));
  assert.equal(saved.executionSource[0].identityVerified,true);
  assert.equal(saved.executionSource[0].modelId,'writer-model');
});

test('最终与恢复验收修改工作区时保留未通过和取证缺口',async t=>{
  const cwd=workspace(t,'agis-final-integrity-');
  fs.writeFileSync(path.join(cwd,'out.txt'),'before\n');
  let calls=0;
  const verdict=await verifyProjectGoal({
    project:{configurationRoot:cwd},
    goal:{
      workspace:{root:cwd},
      goal:'检查最终成果未被验收器修改',
      acceptance:['out.txt 保持执行完成时的内容'],
      allowedPaths:['out.txt'],
      adapters:['reviewer'],
      verifierAdapter:'reviewer',
      routingConfig:defaultRoutingConfig(),
      stageStates:{},
      permissions:{},
    },
    collectInventory:async()=>({candidates:[verifierCandidate()]}),
    runVerify:async()=>{
      calls++;
      fs.writeFileSync(path.join(cwd,'out.txt'),'changed by final verifier\n');
      return {verdict:'pass',reason:'错误签发最终通过'};
    },
  });
  assert.equal(calls,1);
  assert.equal(verdict.verdict,'fail');
  assert.equal(verdict.incomplete,true);
  assert.match(verdict.reason,/改动|变化/);
  assert.ok(verdict.evidence.changedFiles.includes('out.txt'));
});
