import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startServer} from '../src/web/server.mjs';

async function fixture(t){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-discovery-http-')),calls=[];
  const put=(file,value)=>{const p=path.join(cwd,file);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(value));};
  const task={id:'t1',cwd,title:'说明文件',goal:'仅在原范围完善说明文件并通过原验收',allowedPaths:['out.txt'],acceptance:['out.txt 内容正确'],adapterId:'claude',status:'rejected',attempt:1};
  put('runs/old/meta.json',{runId:'old',cwd,goal:task.goal,status:'failed',finishedAt:'2026-11-10T00:00:00Z'});
  put('runs/old/mandate.json',{tasks:[task]});put('runs/old/tasks/t1.task.json',task);put('runs/old/tasks/t1.verify.json',{verdict:'fail',reason:'缺少说明'});
  const {server}=await startServer({cwd,port:0,createAgent:()=>({handle:async(message,emit,options)=>{calls.push({message,options});emit({type:'done',success:true,text:'mock 已交付'});}})});
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const req=(route,method='GET',body)=>fetch(base+route,{method,...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const scan=async()=>{const response=await req('/api/discovery/scan','POST');assert.equal(response.status,200);return (await response.json()).candidates[0];};
  return {req,scan,calls,put};
}

test('HTTP 读取、巡检、预览均不执行；确认仅提交原契约且幂等',async t=>{
  const f=await fixture(t);assert.equal((await(await f.req('/api/discovery')).json()).config.enabled,false);
  const c=await f.scan(),route='/api/discovery/'+c.id;
  const p=await(await f.req(route+'/preview')).json();
  assert.deepEqual(p.tasks[0].allowedPaths,['out.txt']);assert.equal(f.calls.length,0);
  assert.deepEqual(await(await f.req('/api/jobs')).json(),[]);
  const first=await f.req(route+'/submit','POST',{reviewToken:p.reviewToken,message:'扩展权限',allowedPaths:['.']});assert.equal(first.status,202);
  const job=(await first.json()).job,again=await f.req(route+'/submit','POST',{reviewToken:p.reviewToken});
  assert.equal((await again.json()).job.id,job.id);assert.equal(job.retryRunId,'old');assert.equal(job.message,'按原标准继续未完成任务');
  assert.equal((await(await f.req('/api/jobs')).json()).length,1);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.retryRunId,'old');
});

test('HTTP 过期确认、暂停接单及错误方法不会创建工作',async t=>{
  const f=await fixture(t),c=await f.scan(),route='/api/discovery/'+c.id;
  const p=await(await f.req(route+'/preview')).json();
  assert.equal((await f.req('/api/control','PATCH',{paused:true})).status,200);
  const paused=await f.req(route+'/submit','POST',{reviewToken:p.reviewToken});assert.equal(paused.status,409);assert.match((await paused.json()).error,/暂停/);
  f.put('runs/old/tasks/t1.verify.json',{verdict:'fail',reason:'证据已改变'});
  assert.equal((await f.req(route+'/submit','POST',{reviewToken:p.reviewToken})).status,409);
  assert.equal((await f.req('/api/discovery/scan')).status,405);
  assert.equal((await f.req('/api/discovery/config','PATCH',{enabled:true,intervalMinutes:0})).status,400);
  assert.equal((await f.req('/api/discovery/config','PATCH',{enabled:true,intervalMinutes:10,execute:true})).status,400);
  assert.equal(f.calls.length,0);assert.deepEqual(await(await f.req('/api/jobs')).json(),[]);
});

test('HTTP 巡检开关持久化、忽略建议，页面静态资源可用',async t=>{
  const f=await fixture(t),c=await f.scan();
  const configured=await f.req('/api/discovery/config','PATCH',{enabled:true,intervalMinutes:10});assert.equal(configured.status,200);
  assert.equal((await configured.json()).config.enabled,true);
  const dismissed=await f.req('/api/discovery/'+c.id+'/dismiss','POST',{revision:c.revision});assert.equal(dismissed.status,200);
  assert.equal((await dismissed.json()).candidates[0].status,'dismissed');
  assert.equal((await f.req('/discovery.js')).status,200);assert.equal(f.calls.length,0);
});
