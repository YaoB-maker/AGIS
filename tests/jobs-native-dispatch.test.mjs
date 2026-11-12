import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createJobs} from '../src/jobs.mjs';

const until=async check=>{
  for(let attempt=0;attempt<200;attempt++){
    if(check())return;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  throw Error('fixture timeout');
};

test('native jobs freeze the complete host session, provision admission and revoke on terminal',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-jobs-native-dispatch-'));
  const calls=[];
  const source={sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',cwd,profile:'default',gateway:'http://127.0.0.1:7777',model:'private model'};
  const authority={sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default',admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:2,executionGeneration:3,status:'started'};
  const nativeDispatchHost={
    prepare(value){
      calls.push('prepare');
      assert.equal(value.job.id,value.parentLease.workId);
      assert.ok(value.parentSignal instanceof AbortSignal);
      assert.deepEqual(value.nativeSession,{
        sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default',
      });
      return {admissionHandshake:true};
    },
    authorize(value){calls.push('authorize');assert.match(value.jobId,/^[a-f0-9-]+$/);assert.deepEqual(value.proof,authority);},
    revokeController(id){calls.push('revoke');assert.equal(typeof id,'string');},
  };
  const jobs=createJobs({
    cwd,budgetMs:null,nativeDispatchHost,
    createAgent:()=>({handle:async(_message,_emit,options)=>{
      assert.equal(options.nativeBindingHandshake,true);
      assert.equal(options.onNativeSession(source).admissionHandshake,true);
      options.onNativeAdmission(authority);
      return {learning:null};
    }}),
  });
  t.after(async()=>{await jobs.close();fs.rmSync(cwd,{recursive:true,force:true});});

  const job=jobs.submit({message:'原生会话绑定测试',requestId:'request1'});
  await until(()=>job.finishedAt);

  assert.deepEqual(calls,['prepare','authorize','revoke']);
  const context=JSON.parse(fs.readFileSync(path.join(cwd,'.agis','native-hermes','contexts',job.id+'.json'),'utf8'));
  assert.deepEqual(context.nativeSession,{
    sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default',
  });
  assert.equal(jobs.nativeContext(job.id).nativeSession.sessionKey,'gui:session1');
});
