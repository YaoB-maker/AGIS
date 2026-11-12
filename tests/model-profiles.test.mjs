import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as settings from '../src/settings.mjs';
import { startServer } from '../src/web/server.mjs';

function workspace(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-profiles-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  return cwd;
}

test('保存配置历史，切换时恢复该服务自己的密钥，读取与切换不调用模型', t=>{
  const cwd=workspace(t);
  settings.saveSettings(cwd,{baseUrl:'https://first.invalid/v1',model:'first',apiKey:'first-private'});
  const second=settings.saveSettings(cwd,{baseUrl:'https://second.invalid/v1',model:'second',apiKey:'second-private'});
  assert.ok(Array.isArray(second.profiles),'settings should expose saved profiles');
  assert.doesNotMatch(JSON.stringify(second),/first-private|second-private/);
  const first=second.profiles.find(p=>p.model==='first');
  const selected=settings.selectModelProfile(cwd,first.id);
  assert.equal(selected.model,'first');
  assert.equal(selected.baseUrl,'https://first.invalid/v1');
  assert.equal(settings.settingsEnv(cwd).AGIS_HERMES_API_KEY,'first-private');
  assert.doesNotMatch(JSON.stringify(selected),/first-private|second-private/);
  assert.equal(fs.existsSync(path.join(cwd,'.agis/model-health.json')),false);
  assert.ok(settings.getSettings(cwd).profiles.some(p=>p.model==='second'));
});

test('相同地址和模型更新原配置；无效保存或未知选择不破坏文件，历史有上限', t=>{
  const cwd=workspace(t);
  const config={baseUrl:'https://same.invalid/v1',model:'same',apiKey:'old'};
  settings.saveSettings(cwd,config);
  const updated=settings.saveSettings(cwd,{apiKey:'new'});
  assert.ok(Array.isArray(updated.profiles),'settings should expose saved profiles');
  const matches=updated.profiles.filter(p=>p.model==='same');
  assert.equal(matches.length,1);
  const file=path.join(cwd,'.agis/settings.json'), before=fs.readFileSync(file,'utf8');
  assert.throws(()=>settings.saveSettings(cwd,{model:''}));
  assert.throws(()=>settings.selectModelProfile(cwd,'unknown'));
  assert.equal(fs.readFileSync(file,'utf8'),before);
  for(let i=0;i<15;i++)settings.saveSettings(cwd,{model:'model-'+i});
  assert.equal(settings.getSettings(cwd).profiles.length,12);
  assert.equal(settings.getSettings(cwd).profiles.at(0).model,'model-14');
});

test('HTTP 显式选择配置，活动工作期间拒绝保存和切换且不改配置',async t=>{
  const cwd=workspace(t);
  const first=settings.saveSettings(cwd,{baseUrl:'https://one.invalid/v1',model:'one',apiKey:'one-private'});
  const second=settings.saveSettings(cwd,{baseUrl:'https://two.invalid/v1',model:'two',apiKey:'two-private'});
  assert.ok(Array.isArray(second.profiles),'settings should expose saved profiles');
  const id=second.profiles.find(p=>p.model==='one').id;
  const {server}=await startServer({cwd,port:0,createAgent:()=>({handle:async(m,emit,{signal})=>new Promise(r=>signal.addEventListener('abort',r,{once:true}))})});
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
  const base='http://127.0.0.1:'+server.address().port;
  const send=(route,body,method='POST')=>fetch(base+route,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await send('/api/settings/select',{id});
  assert.equal(result.status,200);
  assert.equal((await result.json()).model,'one');
  const job=await (await send('/api/jobs',{message:'hold work',requestId:'hold'})).json();
  try {
    assert.equal((await send('/api/settings/select',{id})).status,409);
    assert.equal((await send('/api/settings',{model:'wrong'},'PATCH')).status,409);
    assert.equal(settings.getSettings(cwd).model,'one');
  } finally { await send('/api/jobs/'+job.id+'/stop',{}); }
  assert.equal((await send('/api/settings/select',{id:'missing'})).status,400);
});

test('无效旧环境地址不阻断用户保存完整有效的修正',t=>{
  const cwd=workspace(t),before=process.env.AGIS_HERMES_BASE_URL;
  process.env.AGIS_HERMES_BASE_URL='invalid-url';
  t.after(()=>{if(before===undefined)delete process.env.AGIS_HERMES_BASE_URL;else process.env.AGIS_HERMES_BASE_URL=before;});
  const corrected=settings.saveSettings(cwd,{baseUrl:'https://fixed.invalid/v1',model:'fixed',apiKey:''});
  assert.equal(corrected.baseUrl,'https://fixed.invalid/v1');
  assert.equal(corrected.profiles.length,1);
  assert.equal(corrected.profiles[0].model,'fixed');
});
