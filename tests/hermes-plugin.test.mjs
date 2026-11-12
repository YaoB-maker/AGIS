import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runManaged} from '../src/process.mjs';
import {startServer} from '../src/web/server.mjs';
import {createNativeToolBindings} from '../src/native-tool-bindings.mjs';
import {clientFetch} from '../src/web/client-fetch.mjs';

test('real Python native plugin passes its standalone protocol tests',async()=>{
  const result=await runManaged('python',['-B','-I','tests/hermes-plugin-fixture.py'],{agentCall:false,timeoutMs:15000});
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
