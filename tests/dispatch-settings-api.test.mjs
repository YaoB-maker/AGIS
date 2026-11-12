import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startServer} from '../src/web/server.mjs';
import {clientFetch} from '../src/web/client-fetch.mjs';

async function fixture(t,{legacyPolicy,dispatchOptions={}}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agis-dispatch-settings-'));
  const [cwd,a,b]=['workbench','项目甲','项目乙'].map(name=>{
    const folder=path.join(dir,name);
    fs.mkdirSync(folder);
    return fs.realpathSync.native(folder);
  });
  const connectionFile=path.join(dir,'plugin','connection.json');
  if(legacyPolicy){
    fs.mkdirSync(path.join(cwd,'.agis'));
    fs.writeFileSync(path.join(cwd,'.agis','native-dispatch-authorization.json'),JSON.stringify(legacyPolicy));
  }
  let observeTurn;
  const app=await startServer({
    cwd,port:0,
    createAgent:()=>({handle:async(_message,_emit,options)=>{
      observeTurn(options);
      await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
    }}),
    dispatchOptions:{enabled:true,connectionFile,env:{},verifyCurrent:async proof=>proof,...dispatchOptions},
  });
  t.after(async()=>{await app.close();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+app.port;
  const request=(route,method='GET',body,headers)=>clientFetch(base+route,{
    method,body:JSON.stringify(body),headers,
  });
  const select=async folder=>assert.equal((await request('/api/chat-workspace','POST',{path:folder})).status,200);
  const get=()=>request('/api/dispatch-settings');
  const put=body=>request('/api/dispatch-settings','PUT',body);
  async function startTurn(id){
    const ready=new Promise(resolve=>{observeTurn=resolve;});
    const submitted=await request('/api/jobs','POST',{requestId:id,message:'检查已授权的分发范围'});
    assert.equal(submitted.status,202);
    return {job:await submitted.json(),options:await ready};
  }
  function bind(options,root){
    const source={sessionId:'session1',taskId:'task1',sessionKey:'gui:session1',profile:'default'};
    options.onNativeSession({...source,cwd:root});
    const observed={...source,workspaceRoot:root};
    options.onNativeAdmission({...observed,admissionId:'admission1',gatewayInstanceId:'gateway1',gatewayEpoch:1,executionGeneration:1,status:'started'});
    const {toolToken}=JSON.parse(fs.readFileSync(connectionFile,'utf8'));
    return (operation,args={})=>request('/api/native-tools','POST',{operation,arguments:args,source:observed},{'X-AGIS-Tool-Token':toolToken});
  }
  return {a,b,base,select,get,put,startTurn,bind,stop:job=>request('/api/jobs/'+job.id+'/stop','POST',{})};
}

const form=(state,changes={})=>({
  workspace:state.workspace,revision:state.revision,allowedAdapters:['codex'],allowedPaths:['src'],maxCalls:1,...changes,
});

test('settings API checks the app session, selected workspace and saved revision',async t=>{
  const f=await fixture(t);
  assert.equal((await f.get()).status,409);
  await f.select(f.a);
  const state=await (await f.get()).json();
  assert.equal(state.workspace,f.a);
  assert.equal(state.readOnly,false);
  assert.ok(state.availableAdapters.includes('codex'));
  assert.equal((await fetch(f.base+'/api/dispatch-settings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(form(state))})).status,403);
  const saved=await f.put(form(state));
  assert.equal(saved.status,200);
  assert.deepEqual((await saved.json()).allowedPaths,['src']);
  assert.equal((await f.put(form(state))).status,409);
  await f.select(f.b);
  assert.deepEqual((await (await f.get()).json()).allowedAdapters,[]);
  assert.equal((await f.put(form(state))).status,409);
  const b=await (await f.get()).json();
  assert.equal((await f.put(form(b,{allowedPaths:['../outside']}))).status,400);
  await f.select(f.a);
  assert.deepEqual((await (await f.get()).json()).allowedAdapters,['codex']);
});

test('native admission uses submission-time scope, rejects scope expansion, and ignores unselected workspace settings',async t=>{
  const f=await fixture(t);
  await f.select(f.a);
  const first=await f.put(form(await (await f.get()).json()));
  assert.equal(first.status,200);
  const saved=await first.json();
  const {options,job}=await f.startTurn('frozen');
  assert.equal((await f.put(form(saved,{allowedPaths:['docs'],maxCalls:2}))).status,200);
  assert.throws(()=>options.onNativeSession({sessionId:'session1',cwd:f.b}),/冻结目录/);
  const tool=f.bind(options,f.a);
  const caps=await (await tool('capabilities')).json();
  assert.deepEqual(caps.adapters.map(adapter=>adapter.id),['codex']);
  assert.deepEqual(caps.authorization.allowedPaths,['src']);
  assert.equal(caps.authorization.maxCalls,1);
  const rejected=await tool('dispatch',{protocolVersion:1,requestId:'outside',authorizationId:caps.authorization.id,tasks:[
    {id:'t1',role:'execute',goal:'检查指定目录中的文件',adapterId:'codex',allowedPaths:['docs'],acceptance:['检查指定文件'],dependsOn:[],budgetMs:100},
  ]});
  assert.equal(rejected.status,409);
  assert.equal((await rejected.json()).code,'invalid_scope');
  await f.stop(job);
  const next=await f.startTurn('updated');
  const current=await (await f.bind(next.options,f.a)('capabilities')).json();
  assert.deepEqual(current.authorization.allowedPaths,['docs']);
  assert.equal(current.authorization.maxCalls,2);
  await f.stop(next.job);
  await f.select(null);
  const implicit=await f.startTurn('gateway_workdir');
  const unselected=await (await f.bind(implicit.options,f.a)('capabilities')).json();
  assert.deepEqual(unselected.adapters,[]);
});

test('legacy host authorization is displayed read-only and cannot be expanded from the settings API',async t=>{
  const legacyPolicy={version:1,id:'legacy',revision:3,allowedAdapters:['claude'],allowedPaths:['legacy'],acceptance:['检查'],maxTaskMs:1000,maxCalls:2,maxActiveMs:2000,verificationPolicy:'session'};
  const f=await fixture(t,{legacyPolicy});
  await f.select(f.a);
  const result=await f.get();
  assert.equal(result.status,200);
  const view=await result.json();
  assert.deepEqual([view.readOnly,view.revision,view.allowedAdapters,view.allowedPaths,view.maxCalls],[true,3,['claude'],['legacy'],2]);
  assert.equal((await f.put(form(view))).status,403);
});
