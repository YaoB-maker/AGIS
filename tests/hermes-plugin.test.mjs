import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runManaged} from '../src/process.mjs';
import {startServer} from '../src/web/server.mjs';
import {createNativeToolBindings} from '../src/native-tool-bindings.mjs';
import {clientFetch} from '../src/web/client-fetch.mjs';
import {createDispatchService} from '../src/dispatch.mjs';

test('real Python native plugin passes its standalone protocol tests',async()=>{
  const result=await runManaged('python',['-B','-I','tests/hermes-plugin-fixture.py'],{agentCall:false,timeoutMs:15000});
  assert.equal(result.ok,true,result.error+' '+result.raw?.stderr);
});

test('Gateway question generation protocol passes without importing Hermes or starting a session',async()=>{
  const result=await runManaged('python',['-B','-I','tests/test_hermes_gateway_protocol.py'],{agentCall:false,timeoutMs:15000});
  assert.equal(result.ok,true,result.error+' '+result.raw?.stderr);
});

test('native recovery and inspect protocol passes against fake Gateway authority without importing Hermes',async()=>{
  const result=await runManaged('python',['-B','-I','tests/test_native_recovery_protocol.py'],{agentCall:false,timeoutMs:15000});
  assert.equal(result.ok,true,result.error+' '+result.raw?.stderr);
});

test('real Python plugin calls local authenticated HTTP and returns each result to the invoking handler',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-plugin-http-'));
  const context={controllerWorkId:'work1',sessionId:'native1',admissionId:'admit1',workspaceRoot:cwd,authorization:{id:'approval1',allowedAdapters:['codex']}};
  const proof={sessionId:'native1',taskId:'hosttask1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default',admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:1,executionGeneration:1,status:'started'};
  const bindings=createNativeToolBindings({verifyCurrent:async()=>proof}),token=bindings.bind(context,proof),calls=[];
  const service={submit:(_args,ctx)=>{assert.equal(ctx.controllerWorkId,'work1');calls.push('dispatch');return {accepted:true,batchId:'batch1'};},wait:async()=>{calls.push('wait');return {status:'running',cursor:3};},get:()=>{calls.push('status');return {status:'running',cursor:3};},cancel:()=>{calls.push('cancel');return {status:'stopping'};}};
  const runtime=await startServer({cwd,port:0,createAgent:()=>({handle:async()=>{}}),dispatchOptions:{service,nativeBindings:bindings}});
  t.after(async()=>{bindings.close();runtime.server.closeAllConnections();await new Promise(r=>runtime.server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});
  const result=await runManaged('python',['-B','-I','tests/hermes-plugin-fixture.py','--integration','http://127.0.0.1:'+runtime.port,cwd,'no-model'],{agentCall:false,input:JSON.stringify({token}),timeoutMs:15000});
  assert.equal(result.ok,true,result.error+' '+result.raw?.stderr);
  const values=JSON.parse(result.text);assert.deepEqual(calls,['dispatch','wait','status','cancel']);
  assert.equal(values[1].accepted,true);assert.equal(values[2].status,'running');assert.equal(values[4].status,'stopping');
  assert.doesNotMatch(result.text,new RegExp(token));
  const source={sessionId:'native1',taskId:'hosttask1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default'};
  const endpoint='http://127.0.0.1:'+runtime.port+'/api/native-tools';
  let response=await clientFetch(endpoint,{method:'POST',body:JSON.stringify({operation:'status',arguments:{batchId:'batch1'},source})});
  assert.equal(response.status,403);
  response=await clientFetch(endpoint,{method:'POST',headers:{'X-AGIS-Tool-Token':token},body:JSON.stringify({operation:'dispatch',arguments:{},source:{...source,sessionId:'forged'}})});
  assert.equal((await response.json()).code,'context_mismatch');
  proof.gatewayEpoch++;
  response=await clientFetch(endpoint,{method:'POST',headers:{'X-AGIS-Tool-Token':token},body:JSON.stringify({operation:'dispatch',arguments:{},source})});
  assert.equal((await response.json()).code,'stale_native_binding');
  assert.deepEqual(calls,['dispatch','wait','status','cancel']);
});

test('Python tool rereads partial failure through the real dispatch service without replaying worker calls',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-tool-results-'));fs.mkdirSync(path.join(cwd,'src'));
  const context={controllerWorkId:'work1',sessionId:'native1',admissionId:'admit1',workspaceRoot:cwd,authorization:{id:'approval1',revision:1,policyHash:'policy1',allowedAdapters:['fixture'],allowedPaths:['src'],acceptance:['original check'],maxTaskMs:10000,maxCalls:4,maxActiveMs:30000},callsUsed:0,activeMs:0,reservedMs:0};
  const proof={sessionId:'native1',taskId:'hosttask1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default',admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:1,executionGeneration:1,status:'started'};
  const bindings=createNativeToolBindings({verifyCurrent:async()=>proof}),token=bindings.bind(context,proof),calls=[];
  const service=createDispatchService({cwd,adapters:[{id:'fixture',roleCapabilities:['execute']}],executeTask:async({task,onState})=>{calls.push(task.id);if(task.id==='t1')for(let i=0;i<205;i++)onState({status:'running',message:'进度'.repeat(5000)});return {status:task.id==='t1'?'ok':'failed',summary:task.id==='t1'?'fixture complete':'fixture failed',failure:task.id==='t1'?null:{category:'verification',retryable:false},evidence:{commands:Array(100).fill('证据'.repeat(5000))}};}});
  const runtime=await startServer({cwd,port:0,createAgent:()=>({handle:async()=>{}}),dispatchOptions:{service,nativeBindings:bindings}});
  t.after(async()=>{bindings.close();await service.close();runtime.server.closeAllConnections();await new Promise(r=>runtime.server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});
  const input={protocolVersion:1,requestId:'same-request',authorizationId:'approval1',tasks:['t1','t2'].map(id=>({id,role:'execute',goal:'Execute the explicitly approved fixture task',adapterId:'fixture',allowedPaths:['src/'+id],acceptance:['fixture check'],dependsOn:[],budgetMs:5000}))};
  const result=await runManaged('python',['-B','-I','tests/hermes-plugin-fixture.py','--results','http://127.0.0.1:'+runtime.port,cwd,'no-model'],{agentCall:false,input:JSON.stringify({token,input}),timeoutMs:15000});
  assert.equal(result.ok,true,result.error+' '+result.raw?.stderr);
  const [receipt,...reads]=JSON.parse(result.text);assert.equal(receipt.accepted,true);
  assert.deepEqual(calls,['t1','t2']);assert.equal(reads[0].status,'failed');
  assert.deepEqual(reads[0].tasks.map(task=>task.status),['succeeded','failed']);
  assert.equal(reads[0].replayGap,true);assert.ok(reads[0].tasks.every(task=>task.resultTruncated===true&&task.resultRef.kind==='dispatch_state_result'));
  const stored=JSON.parse(fs.readFileSync(path.join(cwd,'.agis','dispatch','state.json'),'utf8'));
  assert.equal(stored.batches[receipt.batchId].tasks[0].result.evidence.commands.length,100);
  assert.ok(reads.every(value=>value.resultVersion===1&&value.resultId===reads[0].resultId));
  assert.equal(service.usage(context).callsUsed,2);assert.doesNotMatch(result.text,new RegExp(token));
});
