import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {verifyProjectGoal,verifyInterruptedStage} from '../src/project-runtime.mjs';
import {defaultRoutingConfig} from '../src/model-routing.mjs';

for(const marker of ['executionUnknown','stopUnconfirmed'])test(`project final and recovery preserve ${marker} from verifier`,async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'agis-project-runtime-unknown-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const dir=path.join(root,'runs','stage-run','tasks');fs.mkdirSync(dir,{recursive:true});
 const writer={candidateId:'writer',adapterId:'claude',providerId:'p',modelId:'writer',accountId:'writer',identityVerified:true,health:'ready',funding:'credits',remaining:100,roleCapabilities:['verify']};
 fs.writeFileSync(path.join(dir,'t1.task.json'),JSON.stringify({executionSource:[writer]}));fs.writeFileSync(path.join(dir,'t1.result.json'),JSON.stringify({evidence:{observedChanges:['out.txt']}}));
 const goal={workspace:{root},goal:'fixture approved goal',allowedPaths:['out.txt'],acceptance:['fixture'],adapters:['claude'],verifierAdapter:'claude',routingConfig:defaultRoutingConfig(),stageStates:{s1:{runId:'stage-run'}}};
 const error=Object.assign(Error('fixture exit unknown'),{[marker]:true});
 const options={project:{root},goal,collectInventory:async()=>({candidates:[{...writer,candidateId:'reviewer',modelId:'reviewer',accountId:'reviewer'}]}),runVerify:async()=>{throw error;}};
 await assert.rejects(verifyProjectGoal(options),e=>e===error);
 await assert.rejects(verifyInterruptedStage({...options,stage:{id:'s1',goal:'fixture stage',allowedPaths:['out.txt'],acceptance:['fixture'],adapterId:'claude'}}),e=>e===error);
 options.runVerify=async()=>({verdict:'fail',[marker]:true});
 await assert.rejects(verifyProjectGoal(options),e=>e.executionUnknown===true);
});
