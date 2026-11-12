import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {startServer} from '../src/web/server.mjs';
import {invokeAgent} from '../src/agent-budget.mjs';

const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){const deadline=Date.now()+10000;while(!await fn()){assert.ok(Date.now()<deadline,'transition timed out');await wait(10);}}
async function fixture(t){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'agis-project-http-')),cwd=path.join(home,'control');fs.mkdirSync(cwd);let active=0,peak=0,calls=0;
 const source=name=>{const root=path.join(home,name);fs.mkdirSync(root);fs.writeFileSync(path.join(root,'README.md'),'baseline\n');const git=a=>execFileSync('git',a,{cwd:root,windowsHide:true,stdio:'pipe'});git(['init','--quiet']);git(['add','.']);git(['-c','user.name=Test','-c','user.email=test@localhost','-c','core.hooksPath=','commit','--quiet','-m','fixture']);return root;};
 const {server,projects}=await startServer({cwd,port:0,projectOptions:{workspaceHome:path.join(home,'workspaces'),runPlanner:async({signal,goal})=>invokeAgent({adapterId:'mock',purpose:'plan',timeoutMs:1000,signal},async()=>({stages:[{id:'s1',title:'基础程序',goal:goal.goal+'实现基础程序阶段',acceptance:['入口可运行'],allowedPaths:['app.mjs'],adapterId:'claude',dependsOn:[]},{id:'s2',title:'完成交付',goal:goal.goal+'完成交付和HTTP验证阶段',acceptance:['网页包含最终结果'],allowedPaths:['app.mjs'],adapterId:'claude',dependsOn:['s1']}],preview:{entry:'app.mjs',args:[]}})),runStage:async({goal,stage,signal})=>invokeAgent({adapterId:'mock',purpose:'execute',timeoutMs:1000,signal},async()=>{active++;peak=Math.max(peak,active);calls++;try{await wait(20);signal.throwIfAborted();fs.writeFileSync(path.join(goal.workspace.root,'app.mjs'),`import http from 'node:http'; http.createServer((q,s)=>s.end(${JSON.stringify(stage.id==='s2'?'final result':'first stage')})).listen(Number(process.env.PORT||0),'127.0.0.1');`);return {passed:true,runId:stage.id};}finally{active--;}}),runFinal:async({goal,signal})=>invokeAgent({adapterId:'mock',purpose:'verify',timeoutMs:1000,signal},async()=>({verdict:fs.readFileSync(path.join(goal.workspace.root,'app.mjs'),'utf8').includes('final result')?'pass':'fail',reason:'独立文件内容断言',manifestHash:'f'.repeat(64)}))}});
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));await projects.close();fs.rmSync(home,{recursive:true,force:true});});
 const base='http://127.0.0.1:'+server.address().port;
 const req=async(route,method='GET',body)=>{const r=await fetch(base+route,{method,...(body?{headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()};};
 const create=async name=>{const root=source(name),p=await req('/api/projects','POST',{root,name,requestId:'p-'+name});assert.equal(p.status,201);const pid=p.body.project.id,route='/api/projects/'+pid+'/goals';const created=await req(route,'POST',{goal:'完成一个独立可运行的本机网页程序',acceptance:['HTTP返回最终结果'],allowedPaths:['app.mjs'],budget:{maxCalls:10,maxActiveMs:10000},requestId:'g-'+name});assert.equal(created.status,201);return {root,pid,gid:created.body.goal.id,route:route+'/'+created.body.goal.id};};
 return {req,create,get peak(){return peak;},get calls(){return calls;}};
}
test('HTTP 两个Git项目两阶段串行、原目录不改，预览可运行，确认后增量采用且幂等',async t=>{
 const f=await fixture(t),pairs=[await f.create('a'),await f.create('b')];
 for(const p of pairs){const g=(await f.req(p.route)).body.goal;assert.equal((await f.req(p.route+'/start','POST',{requestId:'bad'})).status,409);const response=await f.req(p.route+'/plan','POST',{revision:g.revision,requestId:'plan'});assert.equal(response.body.goal.status,'planned');const planned=(await f.req(p.route)).body.goal;assert.equal(planned.status,'planned');const approved=await f.req(p.route+'/approve','POST',{revision:planned.revision,requestId:'approve'});assert.equal(approved.body.goal.status,'approved');}
 await Promise.all(pairs.map(p=>f.req(p.route+'/start','POST',{requestId:'start'})));
 await until(async()=>{const states=await Promise.all(pairs.map(p=>f.req(p.route)));return states.every(s=>s.body.goal.status==='delivered');});
 assert.equal(f.peak,1);assert.equal(f.calls,4);
 const urls=[];
 for(const p of pairs){assert.equal(fs.existsSync(path.join(p.root,'app.mjs')),false);const g=(await f.req(p.route)).body.goal;
  const preview=await f.req(p.route+'/preview','POST',{revision:g.revision,requestId:'preview'});assert.equal(preview.status,200,JSON.stringify(preview.body));urls.push(preview.body.preview.url);assert.equal(await(await fetch(preview.body.preview.url)).text(),'final result');
  assert.equal((await f.req(p.route+'/adopt','POST',{revision:g.revision,deliveryHash:'stale',requestId:'stale'})).status,409);
  const adopt={revision:g.revision,deliveryHash:g.delivery.hash,manifestHash:g.delivery.manifestHash,contractRevision:g.delivery.contractRevision,requestId:'adopt'};assert.equal((await f.req(p.route+'/adopt','POST',adopt)).body.goal.status,'adopted');fs.writeFileSync(path.join(p.root,'app.mjs'),'later source edit');assert.equal((await f.req(p.route+'/adopt','POST',adopt)).status,200);assert.equal(fs.readFileSync(path.join(p.root,'app.mjs'),'utf8'),'later source edit');
 }
 assert.notEqual(urls[0],urls[1]);
});
test('HTTP 编辑撤销批准，源冲突不可采用，读取和错误方法不调用模型',async t=>{
 const f=await fixture(t),p=await f.create('p'),g=(await f.req(p.route)).body.goal;assert.equal(f.calls,0);
 assert.equal((await f.req('/api/projects/control','POST',{paused:true,requestId:'pause'})).status,200);
 assert.equal((await f.req(p.route+'/plan','GET')).status,405);
 assert.equal((await f.req(p.route+'/approve','POST',{revision:g.revision,requestId:'approve'})).status,409);
 const edit=await f.req(p.route,'PATCH',{revision:g.revision,goal:'重新说明并完整验收可本机运行的程序',requestId:'edit'});assert.equal(edit.status,200);assert.equal(edit.body.goal.approval,null);
 assert.equal(f.calls,0);
});

test('项目管理索引损坏时只保留读取，不能回退到未受管的旧执行入口',async t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-project-failclosed-'));fs.mkdirSync(path.join(cwd,'.agis/projects'),{recursive:true});fs.writeFileSync(path.join(cwd,'.agis/projects/registry.json'),'{bad');let calls=0;
 const {server,chat}=await startServer({cwd,port:0,createAgent:()=>({handle:async()=>{calls++;}})});
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});const base='http://127.0.0.1:'+server.address().port;
 assert.equal((await fetch(base+'/api/projects')).status,503);assert.equal((await fetch(base+'/api/jobs')).status,200);
 const response=await fetch(base+'/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'执行工作',requestId:'work'})});assert.equal(response.status,409);assert.equal(calls,0);assert.throws(()=>chat.accept('执行工作'),/项目|核验/);
});
