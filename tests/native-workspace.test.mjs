import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {workspaceState,selectWorkspace} from '../src/chat-workspace.mjs';
import {startServer} from '../src/web/server.mjs';

test('普通中文目录无需Git即可选择，选择持久化，最近目录去重，不向项目写记录',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agis-ws-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const host=path.join(home,'host'),a=path.join(home,'中文 项目'),b=path.join(home,'另一个项目');
  for(const p of [host,a,b])fs.mkdirSync(p);
  assert.equal(workspaceState(host).selectedPath,null);
  selectWorkspace(host,a);selectWorkspace(host,b);selectWorkspace(host,a);
  assert.deepEqual(workspaceState(host).recent,[fs.realpathSync.native(a),fs.realpathSync.native(b)]);
  assert.deepEqual(fs.readdirSync(a),[]);assert.deepEqual(fs.readdirSync(b),[]);
  assert.throws(()=>selectWorkspace(host,'relative'),/完整/);
  assert.throws(()=>selectWorkspace(host,path.join(home,'missing')));
  assert.equal(workspaceState(host).selectedPath,fs.realpathSync.native(a));
  selectWorkspace(host,null);assert.equal(workspaceState(host).selectedPath,null);
});

test('HTTP文件夹选择取消保持原工作区，活动任务禁止切换，重启读取同一选择',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agis-ws-http-'));const target=path.join(home,'中文项目');fs.mkdirSync(target);
  let choice=target,calls=0;
  const {server,port}=await startServer({cwd:home,port:0,workspacePicker:async()=>{calls++;return choice;},createAgent:()=>({handle:async(_m,_emit,{signal})=>new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))})});
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(home,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${port}`;
  const post=(url,body={})=>fetch(base+url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  let result=await(await post('/api/chat-workspace/pick')).json();assert.equal(result.selectedPath,fs.realpathSync.native(target));
  choice=null;result=await(await post('/api/chat-workspace/pick')).json();assert.equal(result.cancelled,true);assert.equal(result.selectedPath,fs.realpathSync.native(target));
  const job=await(await post('/api/jobs',{message:'等待',requestId:'waiting'})).json();await new Promise(r=>setTimeout(r,10));
  assert.equal((await post('/api/chat-workspace',{path:null})).status,409);
  assert.equal((await post('/api/chat-workspace/pick')).status,409);assert.equal(calls,2);
  await post('/api/jobs/'+job.id+'/stop');
  assert.equal(workspaceState(home).selectedPath,fs.realpathSync.native(target));
  assert.deepEqual(fs.readdirSync(target),[]);
});
