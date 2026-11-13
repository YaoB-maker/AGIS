import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createNativeToolRuntime} from '../src/native-tool-runtime.mjs';

test('native runtime binds only the admitted turn, freezes host grants and removes its connection on completion',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-runtime-'));
  const job={id:'parent',requestId:'request',deadline:null,policy:{limits:{maxTasks:2,jobBudgetMs:1000}}};
  const grant={id:'grant',connectionIds:['one'],allowedPaths:['src'],acceptance:['checked'],maxCalls:2,maxTaskMs:1000,maxActiveMs:2000};
  const runtime=createNativeToolRuntime({cwd,endpoint:'http://127.0.0.1:12345',getJob:()=>job,
    options:{authorizationForJob:()=>grant,registry:{},dispatcher:{},verifyCurrent:async proof=>proof}});
  t.after(async()=>{await runtime.close();fs.rmSync(cwd,{recursive:true,force:true});});
  let count=0;
  const agent={async handle(message,emit,controls){
    count++;
    assert.equal(controls.nativeBindingHandshake,true);
    assert.equal(controls.onNativeSession({sessionId:'s',taskId:'s',sessionKey:'route',cwd,profile:'default'}).admissionHandshake,true);
    const connection=JSON.parse(fs.readFileSync(runtime.connectionFile));
    assert.match(connection.toolToken,/^[a-f0-9]{64}$/);
    controls.onNativeAdmission({sessionId:'s',taskId:'s',sessionKey:'route',workspaceRoot:cwd,profile:'default',
      admissionId:'a',gatewayInstanceId:'g',gatewayEpoch:1,executionGeneration:1,status:'started'});
    return 'original turn';
  }};
  assert.equal(await runtime.handle(agent,'request',()=>{},{jobId:'parent',signal:new AbortController().signal}),'original turn');
  assert.equal(count,1);
  assert.equal(fs.existsSync(runtime.connectionFile),false);
});

test('failed child cancellation cannot leave a native connection credential behind',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-cleanup-'));
  const job={id:'parent',requestId:'request',deadline:null};
  const runtime=createNativeToolRuntime({cwd,endpoint:'http://127.0.0.1:12345',getJob:()=>job,
    options:{registry:{},dispatcher:{async stop(){throw new Error('lease busy');}},verifyCurrent:async proof=>proof}});
  t.after(async()=>{await runtime.close();fs.rmSync(cwd,{recursive:true,force:true});});
  await assert.rejects(runtime.handle({async handle(_message,_emit,controls){
    controls.onNativeSession({sessionId:'s',taskId:'s',sessionKey:'route',cwd,profile:'default'});
  }},'request',()=>{},{jobId:'parent'}),/lease busy/);
  assert.equal(fs.existsSync(runtime.connectionFile),false);
});
