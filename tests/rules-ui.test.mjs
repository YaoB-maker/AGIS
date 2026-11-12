import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { startServer } from '../src/web/server.mjs';
import { buildHermesInvocation } from '../src/adapters/hermes.mjs';
import { PAGE } from '../src/web/ui.mjs';

async function fixture(t, overrides = {}) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-rules-http-'));
  let paused=false, active=null;
  const records=[];
  const manager={control:()=>({paused}),setPaused:value=>({paused:paused=value}),active:()=>active,
    list:()=>records,get:id=>records.find(j=>j.id===id),events:()=>[],close(){},
    submit(input){if(paused)throw Error('已暂停接单');if(active)throw Error('当前工作仍在执行');const j={...input,id:'work',status:'running',policy:{version:1},deadline:'soon',phase:'planning',needsUser:false,reason:null};records.push(j);active=j.id;return j;},
    async stop(id){const j=this.get(id);j.status='cancelled';j.finishedAt='now';active=null;return j;}};
  const calls=[];
  const options={cwd,port:0,createJobManager:()=>manager,
    policySnapshot:()=>({version:1,rules:['用户明确停止必须执行']}),
    listLearningVersions:dir=>{calls.push(['list',dir]);return [{id:'v1',status:'candidate',source:{runId:'source-run'}}];},
    restoreLearningVersion:async(...args)=>{calls.push(['restore',...args]);return {restored:true,id:args[1]};},...overrides};
  const {server}=await startServer(options);
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const request=(url,method='GET',body)=>fetch(base+url,{method,headers:{'Content-Type':'application/json'},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  return {cwd,request,manager,calls};
}

test('HTTP 策略、暂停与恢复接单；忙时可查看和停止',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('/api/policy')).status,200);
  assert.equal((await (await f.request('/api/control')).json()).paused,false);
  const job=await (await f.request('/api/jobs','POST',{message:'工作',requestId:'r'})).json();
  assert.equal(job.phase,'planning');assert.equal(job.needsUser,false);assert.ok(job.policy);assert.ok(job.deadline);
  assert.equal((await (await f.request('/api/control','PATCH',{paused:true})).json()).paused,true);
  assert.equal((await (await f.request('/api/jobs/work')).json()).status,'running');
  assert.equal((await f.request('/api/policy')).status,200);
  assert.equal((await f.request('/api/jobs','POST',{message:'新工作',requestId:'r2'})).status,409);
  assert.equal((await f.request('/api/chat','POST',{message:'新工作'})).status,409);
  assert.equal((await (await f.request('/api/jobs/work/stop','POST',{})).json()).status,'cancelled');
  assert.equal((await (await f.request('/api/control')).json()).paused,true);
  assert.equal((await (await f.request('/api/control','PATCH',{paused:false})).json()).paused,false);
  assert.equal((await f.request('/api/jobs','POST',{message:'恢复',requestId:'r3'})).status,202);
});

test('HTTP control 严格校验 boolean 与请求方法',async t=>{
  const f=await fixture(t);
  for(const body of [null,{},[],{paused:'false'},{paused:0}])assert.equal((await f.request('/api/control','PATCH',body)).status,400);
  assert.equal((await f.request('/api/control','POST',{paused:true})).status,405);
  assert.equal((await f.request('/api/policy','POST',{})).status,405);
  assert.equal((await (await f.request('/api/control')).json()).paused,false);
});

test('HTTP 经验列表、活动期间禁止恢复、正确 Hermes home',async t=>{
  const f=await fixture(t);
  const versions=await (await f.request('/api/learning/versions')).json();assert.equal(versions[0].id,'v1');
  await f.request('/api/jobs','POST',{message:'工作',requestId:'r'});
  assert.equal((await f.request('/api/learning/versions/v1/restore','POST',{})).status,409);
  assert.equal(f.calls.filter(c=>c[0]==='restore').length,0);
  await f.request('/api/jobs/work/stop','POST',{});
  assert.equal((await f.request('/api/learning/versions/v1/restore','GET')).status,405);
  assert.equal((await f.request('/api/learning/versions/v1/restore','POST',{})).status,200);
  assert.deepEqual(f.calls.find(c=>c[0]==='restore'),['restore',f.cwd,'v1',{home:buildHermesInvocation({cwd:f.cwd}).home}]);
});

test('HTTP 恢复过程阻止新工作并避免两次并行恢复',async t=>{
  let release,started;
  const ready=new Promise(r=>started=r), hold=new Promise(r=>release=r);
  const f=await fixture(t,{restoreLearningVersion:async()=>{started();await hold;return {restored:true};}});
  const restoring=f.request('/api/learning/versions/v1/restore','POST',{});
  await Promise.race([ready,new Promise((_,reject)=>setTimeout(()=>reject(Error('restore 未调用')),2000))]);
  try {
    assert.equal((await f.request('/api/jobs','POST',{message:'新工作',requestId:'new'})).status,409);
    assert.equal((await f.request('/api/learning/versions/v1/restore','POST',{})).status,409);
    assert.equal((await f.request('/api/control')).status,200);
  } finally {release();await restoring;}
});

function browser() {
  class Element {constructor(){this.innerHTML='';this.textContent='';this.value='';this.hidden=false;this.disabled=false;this.style={};this.dataset={};this.classList={toggle(){}};}querySelector(){return this.span ||= new Element();}querySelectorAll(){return [];}setAttribute(){}showModal(){this.open=true;}close(){this.open=false;}}
  const elements=new Map(),calls=[];let respond=()=>({});
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  const context=vm.createContext({document:{getElementById:get,querySelectorAll:()=>[],addEventListener(){},hidden:false},window:{addEventListener(){}},AbortSignal,Intl,Date,Map,Set,console,crypto:{randomUUID:()=> 'req'},sessionStorage:{getItem:()=>null},setTimeout:()=>1,clearTimeout(){},fetch:async(url,options={})=>{calls.push({url,options});return {ok:true,json:async()=>respond(url,options)};}});
  vm.runInContext(fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8'),context);
  return {get,calls,run:code=>vm.runInContext(code,context),respond:fn=>respond=fn};
}

test('UI 暂停按钮独立于工作忙碌，暂停拦截发送但停止仍可用',async()=>{
  const b=browser();b.respond((url,options)=>url==='/api/control'?{paused:options.method==='PATCH'?JSON.parse(options.body).paused:true}:[]);
  b.run('recovering=false');await b.run('loadControl()');
  assert.equal(b.get('send-btn').disabled,true);assert.equal(b.get('pause-btn').textContent,'恢复接单');
  b.get('chat-input').value='新工作';await b.run('send()');assert.equal(b.calls.some(c=>c.url==='/api/jobs'&&c.options.method==='POST'),false);
  b.run("mergeJob({id:'work',status:'running',phase:'executing',events:[]})");
  assert.equal(b.get('stop-btn').hidden,false);assert.equal(b.get('stop-btn').disabled,false);assert.equal(b.get('pause-btn').disabled,false);
  await b.run('togglePaused()');assert.equal(b.get('pause-btn').textContent,'暂停接单');assert.equal(b.get('send-btn').disabled,true);
  assert.equal(b.calls.some(c=>c.url==='/api/health/check'),false);
});

test('UI 经验来源转义、候选标签与恢复前确认；活动时只读可查看',async()=>{
  const b=browser();b.respond(url=>url==='/api/learning/versions'?[{id:'v1',status:'candidate',source:{runId:'<source>'},createdAt:'2026-11-09'}]:{restored:true});
  b.run('recovering=false');await b.run('openLearningVersions()');
  assert.match(b.get('versions-content').innerHTML,/候选/);assert.match(b.get('versions-content').innerHTML,/&lt;source&gt;/);
  await b.run("requestLearningRestore('v1')");assert.equal(b.calls.some(c=>c.options.method==='POST'),false);assert.equal(b.get('restore-dialog').open,true);
  await b.run('confirmLearningRestore()');assert.equal(b.calls.filter(c=>c.url==='/api/learning/versions/v1/restore'&&c.options.method==='POST').length,1);
  b.run("mergeJob({id:'work',status:'running',events:[]})");await b.run('openLearningVersions()');await b.run("requestLearningRestore('v1')");await b.run('confirmLearningRestore()');
  assert.equal(b.calls.filter(c=>c.options.method==='POST').length,1);
});

test('设置页包含 Agent 接力区域和固定额度顺序入口',()=>{
  assert.match(PAGE,/Agent 接力/);
  assert.match(PAGE,/id="relay-enabled"/);
  assert.match(PAGE,/id="relay-inventory"/);
});

test('宽松身份模式只显示 Provider 级独立，不冒充可信身份验收',()=>{
  const app=fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8');
  assert.match(app,/Provider 级独立验收通过/);
  assert.match(app,/账户身份未验证/);
});
