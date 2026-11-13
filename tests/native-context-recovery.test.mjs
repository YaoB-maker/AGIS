import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import * as native from '../src/native-tool-runtime.mjs';
import {createJobs} from '../src/jobs.mjs';
import {createExecutionLeases} from '../src/execution-leases.mjs';
const fixture=t=>{const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-recovery-'));t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));return cwd;};
async function saveContext(t){
 const cwd=fixture(t),job={id:'parent',requestId:'request',deadline:null,policy:{limits:{maxTasks:2,jobBudgetMs:1000}}};
 const source={sessionId:'s',taskId:'s',sessionKey:'route',cwd,profile:'default'};
 const proof={sessionId:'s',taskId:'s',sessionKey:'route',workspaceRoot:cwd,profile:'default',admissionId:'a',gatewayInstanceId:'g',gatewayEpoch:1,executionGeneration:2,status:'started'};
 const runtime=native.createNativeToolRuntime({cwd,endpoint:'http://127.0.0.1:12345',getJob:()=>job,options:{registry:{},dispatcher:{},verifyCurrent:async p=>p}});
 await runtime.handle({async handle(_m,_e,c){c.onNativeSession(source);c.onNativeAdmission(proof);}},'x',()=>{},{jobId:job.id});await runtime.close();
 return {cwd,job,proof};
}
test('native context is durable before dispatch and recovery only inspects its frozen admission',async t=>{
 const {cwd,job,proof}=await saveContext(t);assert.equal(typeof native.reconcileNativeWork,'function');
 let count=0;
 const result=await native.reconcileNativeWork({cwd,jobId:job.id,inspectNative:async input=>{count++;assert.equal(input.job.requestId,'request');assert.equal(input.job.selectedWorkspaceRoot,null);assert.equal(input.job.nativeSession.sessionId,'s');return {...proof,ok:true,status:'terminal',outcome:'completed'};}});
 assert.equal(count,1);assert.equal(result.status,'terminal');assert.equal(result.processReleased,true);
 assert.equal(fs.existsSync(path.join(cwd,'.agis/hermes-tools/connection.json')),false);
 const home=path.join(cwd,'.agis/native-hermes/contexts');
 assert.ok(fs.readdirSync(home).some(name=>name.includes('.backup.')),'retain pre-update metadata');
 const records=fs.readdirSync(home).filter(n=>!n.includes('.backup.')).map(n=>fs.readFileSync(path.join(home,n),'utf8'));
 assert.ok(records.some(s=>s.includes('selectedWorkspaceRoot')&&s.includes('authorization')&&s.includes('ownerPid')));
 assert.ok(records.every(s=>!s.includes('toolToken')));
});
for(const changed of ['gatewayInstanceId','gatewayEpoch','executionGeneration','workspaceRoot','admissionId'])test('changed native '+changed+' stays unknown without restoring tool credentials',async t=>{
 const {cwd,job,proof}=await saveContext(t);assert.equal(typeof native.reconcileNativeWork,'function');
 const result=await native.reconcileNativeWork({cwd,jobId:job.id,inspectNative:async()=>({...proof,ok:true,status:'terminal',outcome:'completed',[changed]:typeof proof[changed]==='number'?99:'different'})});
 assert.equal(result.status,'unknown');assert.equal(result.processReleased,false);
});
test('corrupt native context is preserved and never inspected',async t=>{
 const {cwd,job}=await saveContext(t);assert.equal(typeof native.reconcileNativeWork,'function');
 const home=path.join(cwd,'.agis/native-hermes/contexts'),file=path.join(home,fs.readdirSync(home).find(n=>!n.includes('.backup.')));fs.writeFileSync(file,'{broken');
 const result=await native.reconcileNativeWork({cwd,jobId:job.id,inspectNative:async()=>{assert.fail('corrupt context must not invoke transport');}});
 assert.equal(result.status,'unknown');assert.equal(fs.readFileSync(file,'utf8'),'{broken');
});
for(const intent of ['stopping','pausing'])test('jobs restart retains '+intent+' intention and an unknown writer',async t=>{
 const cwd=fixture(t),leases=createExecutionLeases({cwd});leases.acquire({leaseId:'job:old',controllerId:'old',projectId:cwd,mode:'write',allowedPaths:['.']});
 const dir=path.join(cwd,'.agis/jobs');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'old.json'),JSON.stringify({id:'old',requestId:'old-request',status:'running',phase:intent,events:[],deadline:null}));
 const jobs=createJobs({cwd,leases,createAgent:()=>({async handle(){assert.fail('recovery must not submit');}}),budgetMs:null});t.after(()=>jobs.close());
 const job=jobs.get('old');assert.equal(job.recovery.status,'unknown');assert.equal(job.recovery.originalPhase,intent);assert.equal(job.recovery.processReleased,false);assert.equal(leases.state('job:old').status,'unknown');
});

import {EventEmitter} from 'node:events';import {PassThrough} from 'node:stream';
import {createNativeHermesAgent,respondNative} from '../src/native-hermes.mjs';
import {selectWorkspace} from '../src/chat-workspace.mjs';
import {createProjectManager} from '../src/projects.mjs';
test('frozen directory drift is rejected before spawning the native bridge',async t=>{
 const cwd=fixture(t),a=path.join(cwd,'a'),b=path.join(cwd,'b');fs.mkdirSync(a);fs.mkdirSync(b);selectWorkspace(cwd,a);const frozen={selectedPath:a};selectWorkspace(cwd,b);let spawns=0;
 const agent=createNativeHermesAgent({cwd,invocation:()=>({python:'fake',script:'fake'}),spawnProcess:()=>{spawns++;throw new Error('unexpected spawn');}});
 await assert.rejects(agent.handle('work',()=>{},{jobId:'drift',workspaceBinding:frozen}),/workspace.*changed/i);assert.equal(spawns,0);
});
test('an old settled generation cannot dismiss the current native prompt',async t=>{
 const cwd=fixture(t);let child;const commands=[];
 const agent=createNativeHermesAgent({cwd,invocation:()=>({python:'fake',script:'fake'}),spawnProcess:()=>{
  child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>child.emit('close',1);
  child.stdin.on('data',raw=>{for(const line of String(raw).trim().split('\n')){const c=JSON.parse(line);commands.push(c);if(c.type==='respond')queueMicrotask(()=>child.stdout.write(JSON.stringify({type:'response_ack',requestId:c.request_id,ok:true})+'\n'));}});return child;
 }});
 const work=agent.handle('work',()=>{},{jobId:'generation'});const send=e=>child.stdout.write(JSON.stringify(e)+'\n');
 send({type:'native_request',promptId:'p',kind:'clarify',executionGeneration:2,admissionId:'a',choices:[]});
 send({type:'native_settled',promptId:'p',executionGeneration:1,admissionId:'a'});
 try{await respondNative('generation','p','answer');assert.equal(commands.find(c=>c.type==='respond').execution_generation,2);}finally{send({type:'result',ok:true,text:'done',outcome:'completed'});child.emit('close',0);await work;}
});
for(const processStillExists of [true,false])for(const intent of ['stop','pause'])test('project restart preserves '+intent+' when the original writer is unconfirmed (pidExists='+processStillExists+')',async t=>{
 const cwd=fixture(t),leases=createExecutionLeases({cwd});leases.acquire({leaseId:'project:goal',controllerId:'project:goal',projectId:cwd,mode:'write',allowedPaths:['.']});
 const home=path.join(cwd,'.agis/projects');fs.mkdirSync(path.join(home,'default/goals'),{recursive:true});fs.writeFileSync(path.join(home,'registry.json'),JSON.stringify({version:1,paused:false,projects:[{id:'default',root:cwd}],requests:{}}));
 fs.writeFileSync(path.join(home,'default/goals/goal.json'),JSON.stringify({id:'goal',projectId:'default',revision:1,requests:{},ledger:{callsUsed:0,activeMs:0,reservedMs:0},stages:[],stageStates:{},status:intent==='stop'?'stopping':'pausing',requestedStop:intent,processes:[{pid:process.pid,closed:false}]}));
 const m=createProjectManager({cwd,executionLeases:leases,processAlive:()=>processStillExists});t.after(()=>m.close());
 const g=m.getGoal('default','goal');assert.equal(g.reason,'process_unverified');assert.equal(g.requestedStop,intent);assert.equal(g.recovery.processReleased,false);assert.equal(leases.state('project:goal').status,'unknown');
});

test('a rejected replacement admission cannot overwrite the frozen recovery proof',async t=>{
 const cwd=fixture(t),job={id:'parent',requestId:'request',deadline:null},source={sessionId:'s',taskId:'s',sessionKey:'route',cwd,profile:'default'};
 const proof={sessionId:'s',taskId:'s',sessionKey:'route',workspaceRoot:cwd,profile:'default',admissionId:'a',gatewayInstanceId:'g',gatewayEpoch:1,executionGeneration:2,status:'started'};
 const runtime=native.createNativeToolRuntime({cwd,endpoint:'http://127.0.0.1:12345',getJob:()=>job,options:{registry:{},dispatcher:{},verifyCurrent:async p=>p}});t.after(()=>runtime.close());
 await runtime.handle({async handle(_m,_e,c){c.onNativeSession(source);c.onNativeAdmission(proof);assert.throws(()=>c.onNativeAdmission({...proof,executionGeneration:99}));}},'x',()=>{},{jobId:'parent'});
 const result=await runtime.reconcileNativeWork('parent',{inspectNative:async()=>({...proof,ok:true,status:'terminal',outcome:'completed'})});assert.equal(result.processReleased,true);
});
import {startServer} from '../src/web/server.mjs';import {createHash} from 'node:crypto';
test('normal server reconciles a frozen native job only from the trusted UI and unlocks only a proven terminal',async t=>{
 const {cwd,job,proof}=await saveContext(t),dir=path.join(cwd,'.agis/jobs');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,job.id+'.json'),JSON.stringify({...job,status:'running',phase:'stopping',events:[]}));
 const leases=createExecutionLeases({cwd});leases.acquire({leaseId:'job:'+job.id,controllerId:job.id,projectId:cwd,mode:'write',allowedPaths:['.']});let inspections=0,terminal=false;
 const app=await startServer({cwd,port:0,createAgent:()=>({async handle(){assert.fail('recovery never submits');}}),nativeDispatchOptions:{inspectNative:async()=>{inspections++;return {...proof,ok:true,status:'terminal',outcome:'completed',gatewayInstanceId:terminal?proof.gatewayInstanceId:'unconfirmed'};}}});t.after(()=>new Promise(resolve=>app.server.close(resolve)));
 const base='http://127.0.0.1:'+app.port,route=base+'/api/jobs/'+job.id+'/reconcile';
 assert.equal((await fetch(route,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,403);assert.equal(inspections,0);
 const session=await fetch(base+'/api/dispatch/ui-session',{headers:{'sec-fetch-site':'same-origin'}}),{token}=await session.json();
 const headers={'content-type':'application/json','x-agis-ui-token':token};
 assert.equal((await fetch(route,{method:'POST',headers,body:JSON.stringify({proof})})).status,400);assert.equal(inspections,0);
 const unknown=await fetch(route,{method:'POST',headers,body:'{}'});assert.equal((await unknown.json()).status,'unknown');assert.equal(leases.state('job:'+job.id).status,'unknown');
 assert.throws(()=>app.chat.accept('New work',{requestId:'new-work'}),/尚未核实/);
 terminal=true;
 const response=await fetch(route,{method:'POST',headers,body:'{}'});assert.equal(response.status,200);
 const result=await response.json();assert.equal(result.status,'terminal');assert.equal(result.processReleased,true);assert.equal(inspections,2);assert.equal(leases.state('job:'+job.id).status,'released');
 assert.equal(fs.existsSync(path.join(cwd,'.agis/hermes-tools/connection.json')),false);
});

test('native recovery identifiers remain case sensitive on Windows',async t=>{
 const {cwd,job,proof}=await saveContext(t);const result=await native.reconcileNativeWork({cwd,jobId:job.id,inspectNative:async()=>({...proof,ok:true,status:'terminal',outcome:'completed',gatewayInstanceId:'G'})});assert.equal(result.status,'unknown');
});
test('native gap and rejected old-settled receipts are retained in the frozen context',async t=>{
 const cwd=fixture(t),job={id:'evidence',requestId:'request',deadline:null};const runtime=native.createNativeToolRuntime({cwd,endpoint:'http://127.0.0.1:12345',getJob:()=>job,options:{registry:{},dispatcher:{},verifyCurrent:async p=>p}});t.after(()=>runtime.close());
 await runtime.handle({async handle(_m,emit){emit({type:'native_gap',admissionId:'a',executionGeneration:2});emit({type:'native_prompt_evidence',accepted:false,event:{type:'native_settled',promptId:'p',executionGeneration:1}});emit({type:'native_gap_reconciled',admissionId:'a',executionGeneration:2});}},'x',()=>{},{jobId:job.id});
 const file=path.join(cwd,'.agis/native-hermes/contexts',createHash('sha256').update(job.id).digest('hex')+'.json'),saved=JSON.parse(fs.readFileSync(file));assert.equal(saved.promptEvidence.length,3);assert.equal(saved.promptEvidence[1].accepted,false);assert.equal(saved.promptEvidence[1].event.executionGeneration,1);
});

test('reconciliation cannot overwrite metadata changed while inspection was in flight',async t=>{
 const {cwd,job,proof}=await saveContext(t);const file=path.join(cwd,'.agis/native-hermes/contexts',createHash('sha256').update(job.id).digest('hex')+'.json');
 const result=await native.reconcileNativeWork({cwd,jobId:job.id,inspectNative:async()=>{const current=JSON.parse(fs.readFileSync(file));current.authorization.id='later-user-version';fs.writeFileSync(file,JSON.stringify(current));return {...proof,ok:true,status:'terminal',outcome:'completed'};}});
 assert.equal(result.status,'unknown');assert.equal(JSON.parse(fs.readFileSync(file)).authorization.id,'later-user-version');
});

for(const scenario of ['lost','stop-unknown'])test('native '+scenario+' keeps its jobs writer and requires original-call reconciliation',async t=>{
 const cwd=fixture(t),leases=createExecutionLeases({cwd});let started=false;
 const nativeAgent=createNativeHermesAgent({cwd,invocation:()=>({python:'fake',script:'fake'}),spawnProcess:()=>{
  const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>child.emit('close',1);
  child.stdin.on('data',raw=>{for(const line of String(raw).trim().split('\n')){const c=JSON.parse(line);queueMicrotask(()=>{
   if(c.message){started=true;child.stdout.write(JSON.stringify({type:'native_delta',text:'in progress'})+'\n');if(scenario==='lost')child.emit('close',1);}
   if(c.type==='stop'){child.stdout.write(JSON.stringify({type:'result',ok:false,outcome:'unknown'})+'\n');child.emit('close',0);}
  });}});return child;
 }});
 const jobs=createJobs({cwd,leases,createAgent:()=>nativeAgent,budgetMs:null});t.after(()=>jobs.close());const job=jobs.submit({message:'Do approved work',requestId:scenario});
 for(let n=0;n<100&&!started;n++)await new Promise(r=>setImmediate(r));
 if(scenario==='stop-unknown')await jobs.stop(job.id);
 for(let n=0;n<100&&!job.finishedAt;n++)await new Promise(r=>setImmediate(r));
 assert.ok(job.finishedAt);assert.equal(job.recovery?.processReleased,false);assert.equal(job.status,'interrupted');assert.equal(leases.state('job:'+job.id).status,'unknown');
 assert.throws(()=>jobs.submit({message:'Another writer',requestId:'next'}),{code:'recovery_required'});
});
