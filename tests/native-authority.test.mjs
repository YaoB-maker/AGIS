import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createNativeAuthorityVerifier} from '../src/native-authority.mjs';

test('native authority verification re-inspects the original Gateway admission on every tool call',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-authority-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const nativeSession={sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default'};
  const job={id:'job1',requestId:'request1',deadline:null,workspaceRoot:cwd,status:'running'};
  const context={version:1,jobId:'job1',requestId:'request1',selectedWorkspaceRoot:null,workspaceRoot:cwd,parentGeneration:1,nativeSession};
  let inspections=0;
  const verify=createNativeAuthorityVerifier({
    cwd,getJob:id=>id==='job1'?job:null,getNativeContext:id=>id==='job1'?context:null,
    inspectNative:async({job:inspected})=>{
      inspections++;
      assert.equal(inspected.id,'job1');
      assert.equal(inspected.nativeSession.taskId,'task1');
      return {ok:true,status:'started',sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default',admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:2,executionGeneration:3};
    },
  });
  const frozen={...nativeSession,admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:2,executionGeneration:3,status:'started',controllerWorkId:'job1'};

  assert.deepEqual(await verify(frozen),frozen);
  assert.deepEqual(await verify(frozen),frozen);
  assert.equal(inspections,2);
});

test('native authority verification rejects finished jobs and source drift from the current inspection',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-authority-drift-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const nativeSession={sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default'};
  const context={version:1,jobId:'job1',requestId:'request1',selectedWorkspaceRoot:null,workspaceRoot:cwd,parentGeneration:1,nativeSession};
  let job={id:'job1',requestId:'request1',deadline:null,workspaceRoot:cwd,status:'running'};
  let inspectedProfile='default';
  const verify=createNativeAuthorityVerifier({
    cwd,getJob:()=>job,getNativeContext:()=>context,
    inspectNative:async()=>({ok:true,status:'started',sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:inspectedProfile,admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:2,executionGeneration:3}),
  });
  const frozen={...nativeSession,admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:2,executionGeneration:3,status:'started',controllerWorkId:'job1'};

  inspectedProfile='other';
  assert.equal(await verify(frozen),null);
  inspectedProfile='default';
  job={...job,status:'succeeded',finishedAt:'2026-11-12T00:00:00.000Z'};
  assert.equal(await verify(frozen),null);
});
