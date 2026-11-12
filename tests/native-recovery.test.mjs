import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {inspectNativeExecution,stopNativeExecution} from '../src/native-recovery.mjs';

function fixture(t){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-inspect-'));t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const job={id:'job1',requestId:'request1',deadline:null,selectedWorkspaceRoot:cwd,workspaceRoot:cwd,nativeSession:{sessionId:'native1',taskId:'native1',sessionKey:'gui:native1',workspaceRoot:cwd,profile:'default'}};
  const home=path.join(cwd,'.agis','native-hermes'),stateFile=path.join(home,crypto.createHash('sha256').update(job.requestId).digest('hex')+'.json');
  fs.mkdirSync(path.join(home,'bindings'),{recursive:true});
  const key=crypto.createHash('sha256').update(process.platform==='win32'?cwd.toLowerCase():cwd).digest('hex'),bindingFile=path.join(home,'bindings',key+'.json');
  fs.writeFileSync(stateFile,JSON.stringify({session_id:'native1',admission_id:'admit1',gateway_instance_id:'gateway1',authority_epoch:1,execution_generation:1}));fs.writeFileSync(bindingFile,JSON.stringify({session_id:'native1',session_key:'gui:native1',profile:'default',cwd}));
  const proof={type:'inspection',ok:true,status:'terminal',outcome:'completed',sessionId:'native1',admissionId:'admit1',workspaceRoot:cwd,gatewayInstanceId:'gateway1',gatewayEpoch:1,executionGeneration:1};
  return {cwd,job,stateFile,bindingFile,proof};
}
test('recovery inspection passes only immutable host file references and validates the original authority',async t=>{
  const f=fixture(t);let calls=0;
  const proof=await inspectNativeExecution({cwd:f.cwd,job:f.job,invocation:()=>({python:'fixture-python',script:'fixture.py'}),run:async(bin,args,options)=>{calls++;assert.equal(bin,'fixture-python');assert.equal(options.agentCall,false);const request=JSON.parse(options.input);assert.equal(request.mode,'inspect');assert.equal(request.state_file,f.stateFile);assert.equal(request.binding_file,f.bindingFile);assert.ok(!('message' in request));return {ok:true,text:JSON.stringify(f.proof)};}});
  assert.equal(calls,1);assert.equal(proof.source,'native_gateway_inspection');assert.equal(proof.status,'terminal');assert.equal(proof.controllerWorkId,'job1');
  assert.equal(proof.taskId,'native1');assert.equal(proof.sessionKey,'gui:native1');assert.equal(proof.profile,'default');
});
test('changed cwd, session, admission or Gateway instance cannot release an unknown execution',async t=>{
  const f=fixture(t);
  for(const [key,value] of [['workspaceRoot',os.tmpdir()],['sessionId','other'],['admissionId','other'],['gatewayInstanceId','other'],['gatewayEpoch',2],['executionGeneration',2]]){
    const result=await inspectNativeExecution({cwd:f.cwd,job:f.job,invocation:()=>({python:'fake',script:'fake'}),run:async()=>({ok:true,text:JSON.stringify({...f.proof,[key]:value})})});
    assert.equal(result.status,'unknown');assert.equal(result.ok,false);
  }
  const taskMismatch=await inspectNativeExecution({
    cwd:f.cwd,
    job:{...f.job,nativeSession:{...f.job.nativeSession,taskId:'other'}},
    run:async()=>assert.fail('mismatched task id must not spawn'),
  });
  assert.equal(taskMismatch.status,'unknown');assert.equal(taskMismatch.ok,false);
});
test('inspection never infers a terminal receipt when files change during the probe or frozen context is missing',async t=>{
  const f=fixture(t);
  let result=await inspectNativeExecution({cwd:f.cwd,job:{...f.job,selectedWorkspaceRoot:undefined},run:async()=>assert.fail('missing context must not spawn')});assert.equal(result.status,'unknown');
  result=await inspectNativeExecution({cwd:f.cwd,job:f.job,invocation:()=>({python:'fake',script:'fake'}),run:async()=>{fs.writeFileSync(f.stateFile,'{}');return {ok:true,text:JSON.stringify(f.proof)};}});
  assert.equal(result.status,'unknown');assert.equal(result.ok,false);
});

test('explicit stop uses a separate original-admission control mode and still requires a terminal proof',async t=>{
  const f=fixture(t);
  const result=await stopNativeExecution({cwd:f.cwd,job:f.job,invocation:()=>({python:'fake',script:'fake'}),run:async(_bin,_args,options)=>{
    assert.equal(JSON.parse(options.input).mode,'stop_existing');assert.equal(options.agentCall,false);
    return {ok:true,text:JSON.stringify({...f.proof,outcome:'interrupted'})};
  }});
  assert.equal(result.status,'terminal');assert.equal(result.outcome,'interrupted');
});
