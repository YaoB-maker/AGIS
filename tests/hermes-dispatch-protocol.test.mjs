import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createNativeToolBindings} from '../src/native-tool-bindings.mjs';
import {createDispatchApi} from '../src/web/dispatch-api.mjs';

async function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-hermes-tools-'));
  const source = {sessionId:'session', taskId:'session', sessionKey:'routing', workspaceRoot:cwd, profile:'default'};
  const proof = {...source, admissionId:'admission', gatewayInstanceId:'gateway', gatewayEpoch:1,
    executionGeneration:1, status:'started'};
  const context = {controllerWorkId:'parent', sessionId:'session', workspaceRoot:cwd,
    authorization:{id:'grant', connectionIds:['connection'], allowedPaths:['src'], acceptance:['verified'],
      maxCalls:2, maxTaskMs:5000, maxActiveMs:10000}};
  const bindings = createNativeToolBindings({verifyCurrent:async()=>proof});
  const token = bindings.bind(context, proof);
  const calls = [];
  const dispatcher = {
    submit(auth,input) { calls.push({operation:'dispatch',auth,input}); return {taskIds:['child'],status:'accepted'}; },
    get(auth,taskId) { calls.push({operation:'status',auth,taskId}); return {taskId,controllerWorkId:'parent',status:'succeeded'}; },
    async wait(auth,taskId,options) { calls.push({operation:'wait',auth,taskId,options}); return {taskId,status:'succeeded',cursor:1,events:[]}; },
    async stop(auth,id) { calls.push({operation:'cancel',auth,id}); return {requested:true}; },
    async respond(auth,input) { calls.push({operation:'respond',auth,input}); return {accepted:true}; },
    getResponse(auth,taskId,responseId) { return {taskId,responseId,status:'acknowledged'}; },
  };
  const registry = {listAgentCapabilities:()=>[{id:'connection'},{id:'forbidden'}]};
  const api = createDispatchApi({cwd,dispatcher,registry,nativeBindings:bindings,
    resolveUser:req=>req.headers['x-ui-test']==='yes'?{userId:'local-user'}:null});
  const server = http.createServer(async(req,res)=>{
    const url = new URL(req.url,'http://127.0.0.1');
    const json=(code,data)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(data));};
    const readBody=async()=>{let body='';for await(const part of req)body+=part;return body;};
    if(!await api.handle({req,url,json,readBody}))json(404,{});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const endpoint='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{bindings.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(cwd,{recursive:true,force:true});});
  async function call(operation,args={},overrides={}) {
    const response=await fetch(endpoint+'/api/native-tools',{method:'POST',
      headers:{'content-type':'application/json','x-agis-tool-token':token},
      body:JSON.stringify({operation,arguments:args,source,...overrides})});
    return {code:response.status,body:await response.json()};
  }
  return {cwd,source,proof,bindings,token,calls,dispatcher,api,endpoint,call};
}

test('native tools use the frozen host controller and expose only granted connections',async t=>{
  const f=await fixture(t);
  const capabilities=await f.call('capabilities');
  assert.equal(capabilities.code,200);
  assert.deepEqual(capabilities.body.connections.map(item=>item.id),['connection']);
  const sent=await f.call('dispatch',{requestId:'request',tasks:[{
    taskId:'work',role:'execute',connectionId:'connection',revision:1,goal:'Implement feature',
    allowedPaths:['src/feature'],acceptance:['verified'],dependsOn:[],budgetMs:1000}]});
  assert.equal(sent.code,202);
  assert.equal(f.calls[0].input.controllerWorkId,'parent');
  assert.equal(f.calls[0].input.workspaceRoot.toLowerCase(),f.cwd.toLowerCase());
  assert.equal(f.calls[0].auth.userId,'local-user');
});

test('forged source, stale generation and model supplied controller fail before submission',async t=>{
  const f=await fixture(t);
  assert.notEqual((await f.call('capabilities',{}, {source:{...f.source,sessionId:'forged'}})).code,200);
  f.proof.executionGeneration++;
  assert.notEqual((await f.call('capabilities')).code,200);
  assert.equal(f.calls.length,0);
});

test('tools cannot answer worker permissions, while trusted UI routes to the child dispatcher',async t=>{
  const f=await fixture(t);
  assert.equal((await f.call('respond',{answer:'allow'})).code,400);
  const response=await fetch(f.endpoint+'/api/dispatch/child/respond',{method:'POST',headers:{
    'content-type':'application/json','x-ui-test':'yes'},body:JSON.stringify({responseId:'response',answer:'allow'})});
  assert.equal(response.status,200);
  assert.equal(f.calls[0].operation,'respond');
  assert.equal(f.calls[0].input.taskId,'child');
});

test('untrusted user responses and caller scope expansion never reach the dispatcher',async t=>{
  const f=await fixture(t);
  const response=await fetch(f.endpoint+'/api/dispatch/child/respond',{method:'POST',headers:{
    'content-type':'application/json','x-agis-tool-token':f.token},body:'{}'});
  assert.equal(response.status,403);
  const result=await f.call('dispatch',{requestId:'bad',controllerWorkId:'forged',tasks:[]});
  assert.equal(result.code,400);
  assert.equal(f.calls.length,0);
});

test('wait returns the original tool result and cannot read another controller task',async t=>{
  const f=await fixture(t);
  assert.equal((await f.call('wait',{taskId:'child',cursor:0,timeoutMs:10})).body.status,'succeeded');
  f.dispatcher.get=()=>({controllerWorkId:'other'});
  const reply=await f.call('status',{taskId:'foreign'});
  assert.equal(reply.code,403);
});
