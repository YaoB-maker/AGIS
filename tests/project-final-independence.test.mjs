import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {verifyProjectGoal,verifyInterruptedStage} from '../src/project-runtime.mjs';
import {defaultRoutingConfig} from '../src/model-routing.mjs';
import {getAdapter} from '../src/adapters/registry.mjs';

test('整体目标验收不能绕过阶段执行来源独立性',async t=>{
 t.mock.method(getAdapter('claude'),'run',async()=>({ok:true,text:'{"verdict":"pass","reason":"stub"}'}));
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'agis-final-identity-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const tasks=path.join(root,'runs','stage-run','tasks');fs.mkdirSync(tasks,{recursive:true});
 const identity={candidateId:'writer',adapterId:'claude',providerId:'p',modelId:'same',accountId:'same',identityVerified:true,health:'ready',funding:'credits',remaining:100,roleCapabilities:['verify']};
 fs.writeFileSync(path.join(tasks,'t1.task.json'),JSON.stringify({id:'t1',executionSource:[identity]}));
 fs.writeFileSync(path.join(tasks,'t1.result.json'),JSON.stringify({evidence:{observedChanges:['out.txt']}}));
 let calls=0;const goal={workspace:{root},goal:'完成目标',allowedPaths:['out.txt'],acceptance:['正确'],adapters:['claude'],verifierAdapter:'claude',routingConfig:defaultRoutingConfig(),stageStates:{s1:{runId:'stage-run'}}};
 const options={project:{root},goal,collectInventory:async()=>({candidates:[identity]}),runVerify:async()=>{calls++;return {verdict:'pass',reason:'通过'};}};
 const denied=await verifyProjectGoal(options);assert.equal(denied.verdict,'fail');assert.equal(calls,0);
 const recovery=await verifyInterruptedStage({...options,stage:{id:'s1',title:'中断阶段',goal:'检查中断阶段的当前结果',allowedPaths:['out.txt'],acceptance:['正确'],adapterId:'claude'}});
 assert.equal(recovery.verdict,'fail');assert.equal(calls,0);
 options.collectInventory=async()=>({candidates:[{...identity,candidateId:'reviewer',modelId:'reviewer',accountId:'reviewer'}]});
 const accepted=await verifyProjectGoal(options);assert.equal(accepted.verdict,'pass');assert.equal(calls,1);assert.ok(accepted.independenceBasis);
});
