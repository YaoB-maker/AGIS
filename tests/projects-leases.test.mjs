import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createProjectManager} from '../src/projects.mjs';
import {getExecutionLeases} from '../src/execution-leases.mjs';
import {invokeAgent,recordAgentProcess} from '../src/agent-budget.mjs';
import {runManaged} from '../src/process.mjs';

const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function fixture(t,options={}){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'agis-project-leases-')),cwd=path.join(home,'control');fs.mkdirSync(cwd);const leases=getExecutionLeases(cwd),managers=[];
 const stages=[{id:'s1',title:'fixture stage',goal:'Implement the approved fixture stage',allowedPaths:['out.txt'],acceptance:['fixture'],adapterId:'claude',dependsOn:[]}];
 const config={cwd,workspaceHome:path.join(cwd,'workspaces'),workspaceProvider:{validateProjectRoot:r=>fs.realpathSync(r),createWorkspace:({directory})=>{fs.mkdirSync(directory,{recursive:true});return {root:directory,baseline:{}};},inspectWorkspace:()=>({hash:'fixture',changes:[],conflicts:[]}),adoptWorkspace:()=>({status:'adopted'})},runPlanner:async()=>({stages}),runStage:async()=>({passed:true}),runFinal:async()=>({verdict:'pass',manifestHash:'f'.repeat(64)}),...options};
 const open=(options={})=>{const m=createProjectManager({...config,...options});managers.push(m);return m;};
 const goal=m=>{const root=path.join(home,'source-'+managers.length+'-'+Math.random());fs.mkdirSync(root);const p=m.register({root,name:'fixture',requestId:root});const g=m.createGoal(p.id,{goal:'Implement the explicitly approved fixture only',allowedPaths:['out.txt'],acceptance:['fixture'],adapters:['claude'],requestId:'goal',budget:{maxCalls:10,maxActiveMs:10000}});return {p,g};};
 t.after(async()=>{await Promise.all(managers.map(m=>m.close()));leases.close();fs.rmSync(home,{recursive:true,force:true});});
 return {cwd,leases,open,goal};
}

test('fixture planners in separate projects use one shared writer',async t=>{
 let active=0,peak=0;const release=deferred(),entered=deferred();
 const f=await fixture(t,{runPlanner:async()=>{active++;peak=Math.max(peak,active);entered.resolve();try{await release.promise;return {questions:['fixture question']};}finally{active--;}}});
 const m=f.open(),a=f.goal(m),b=f.goal(m);
 const first=m.plan(a.p.id,a.g.id,{revision:1,requestId:'plan'}),second=m.plan(b.p.id,b.g.id,{revision:1,requestId:'plan'});
 try{await entered.promise;await wait(35);assert.equal(peak,1);assert.ok(f.leases.snapshot().writer);}finally{release.resolve();await Promise.all([first,second]);}
 assert.equal(f.leases.snapshot().writer,null);
});

test('external writer blocks fixture planning without spending project budget',async t=>{
 let calls=0;const f=await fixture(t,{runPlanner:async()=>{calls++;return {questions:['fixture question']};}}),m=f.open(),{p,g}=f.goal(m);
 const parent=f.leases.openParent({workId:'external',workspaceRoot:f.cwd}),writer=await f.leases.acquireWriter(parent,{workId:'external-write'});
 const plan=m.plan(p.id,g.id,{revision:1,requestId:'plan'});
 try{await wait(35);assert.equal(calls,0);assert.equal(m.getGoal(p.id,g.id).preparation.callsUsed,0);}finally{f.leases.settleWriter(writer,{confirmed:true});f.leases.finishParent(parent);await plan;}
 assert.equal(calls,1);
});

test('unknown project planner retains shared gate after stop and manager restart',async t=>{
 const f=await fixture(t,{runPlanner:async()=>{throw Object.assign(Error('exit unknown'),{executionUnknown:true});}}),m=f.open(),{p,g}=f.goal(m);
 await m.plan(p.id,g.id,{revision:1,requestId:'plan'});
 assert.equal(m.getGoal(p.id,g.id).reason,'execution_unknown');
 m.stop(p.id,g.id,{requestId:'stop'});await m.close();const restarted=f.open();
 assert.equal(restarted.getGoal(p.id,g.id).reason,'execution_unknown');
 assert.throws(()=>f.leases.openParent({workId:'new-work',workspaceRoot:f.cwd}),e=>e.code==='execution_unknown');
});

for(const status of ['stopping','pausing','stopped','recovering'])test(`restart preserves an unsettled phase lease when the local goal says ${status}`,async t=>{
 const f=await fixture(t),m=f.open(),{p,g}=f.goal(m);
 await m.plan(p.id,g.id,{revision:1,requestId:'plan'});await m.close();
 const file=path.join(f.cwd,'.agis','projects',p.id,'goals',g.id+'.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'));
 const workId='legacy:'+g.id+':crash-window',parent=f.leases.openParent({workId,workspaceRoot:saved.workspace.root,kind:'legacy_project'});
 const writer=await f.leases.acquireWriter(parent,{workId:workId+':stage'});f.leases.markUnknown(parent);
 saved.status=status;saved.requestedStop=status==='pausing'?'pause':'stop';saved.executionLeaseWorkId=workId;
 saved.processes=[{pid:2147483647,closed:false,phase:'stage'}];
 fs.writeFileSync(file,JSON.stringify(saved));
 const restarted=f.open({processAlive:()=>false}),loaded=restarted.getGoal(p.id,g.id);
 assert.equal(loaded.executionUnknown,true);assert.equal(loaded.reason,'execution_unknown');assert.equal(loaded.needsUser,true);
 assert.notEqual(loaded.status,'stopped');assert.equal(loaded.requestedStop,saved.requestedStop);
 restarted.stop(p.id,g.id,{requestId:'stop-unknown'});assert.equal(restarted.getGoal(p.id,g.id).reason,'execution_unknown');
 assert.equal(f.leases.snapshot().writer.generation,writer.generation);
 assert.throws(()=>f.leases.openParent({workId:'new-work',workspaceRoot:f.cwd}),e=>e.code==='execution_unknown');
 await restarted.close();const again=f.open();assert.equal(again.getGoal(p.id,g.id).executionUnknown,true);
});

test('a phase lease admitted before its goal binding was saved cannot be replayed after restart',async t=>{
 let calls=0;const f=await fixture(t,{runPlanner:async()=>{calls++;return {questions:['fixture question']};}}),m=f.open(),{p,g}=f.goal(m);
 await m.plan(p.id,g.id,{revision:1,requestId:'plan'});await m.close();
 const file=path.join(f.cwd,'.agis','projects',p.id,'goals',g.id+'.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'));
 const orphanId='legacy:'+g.id+':unsaved-phase';f.leases.openParent({workId:orphanId,workspaceRoot:saved.workspace.root,kind:'legacy_project'});
 saved.status='planning';fs.writeFileSync(file,JSON.stringify(saved));
 const restarted=f.open(),loaded=restarted.getGoal(p.id,g.id);
 assert.equal(loaded.executionUnknown,true);assert.equal(loaded.executionLeaseWorkId,orphanId);assert.equal(loaded.reason,'execution_unknown');
 assert.equal(calls,1);assert.throws(()=>f.leases.openParent({workId:'new-work',workspaceRoot:f.cwd}),e=>e.code==='execution_unknown');
});

test('stop still aborts an active controller after its execution becomes unknown',async t=>{
 let signal;const f=await fixture(t,{runPlanner:async input=>{signal=input.signal;throw Object.assign(Error('fixture unknown exit'),{executionUnknown:true});}}),m=f.open(),{p,g}=f.goal(m);
 const rename=fs.renameSync;let stopped=false;
 fs.renameSync=(from,to)=>{
  const unknown=String(to).endsWith(g.id+'.json')&&JSON.parse(fs.readFileSync(from,'utf8')).executionUnknown===true;
  const result=rename(from,to);
  if(unknown&&!stopped){stopped=true;m.stop(p.id,g.id,{requestId:'stop-unknown-controller'});}
  return result;
 };
 try{await m.plan(p.id,g.id,{revision:1,requestId:'plan'});}finally{fs.renameSync=rename;}
 assert.equal(stopped,true);assert.equal(signal.aborted,true);
 const loaded=m.getGoal(p.id,g.id);assert.equal(loaded.executionUnknown,true);assert.equal(loaded.reason,'execution_unknown');assert.equal(loaded.needsUser,true);
 assert.notEqual(loaded.status,'stopped');assert.equal(f.leases.snapshot().writer.state,'execution_unknown');
});

test('invocation accounting charges actual cleanup duration beyond timeout',async t=>{
 let clock=0;const f=await fixture(t,{now:()=>clock,runPlanner:async({signal})=>invokeAgent({adapterId:'claude',signal,timeoutMs:10},async()=>{clock+=75;return {questions:['fixture question']};})});
 const m=f.open(),{p,g}=f.goal(m);await m.plan(p.id,g.id,{revision:1,requestId:'plan'});
 assert.equal(m.getGoal(p.id,g.id).preparation.activeMs,75);
});

test('adoption refuses another active writer before touching the source',async t=>{
 const f=await fixture(t),m=f.open(),{p,g}=f.goal(m);
 await m.plan(p.id,g.id,{revision:1,requestId:'plan'});let current=m.getGoal(p.id,g.id);
 m.approve(p.id,g.id,{revision:current.revision,requestId:'approve'});m.start(p.id,g.id,{requestId:'start'});
 for(let i=0;i<100&&m.getGoal(p.id,g.id).status!=='delivered';i++)await wait(10);
 current=m.getGoal(p.id,g.id);assert.equal(current.status,'delivered');
 const parent=f.leases.openParent({workId:'external',workspaceRoot:f.cwd}),writer=await f.leases.acquireWriter(parent,{workId:'external-write'});
 const input={revision:current.revision,deliveryHash:current.delivery.hash,manifestHash:current.delivery.manifestHash,contractRevision:current.delivery.contractRevision,requestId:'adopt'};
 try{assert.throws(()=>m.adopt(p.id,g.id,input),e=>e.code==='lease_busy'||e.reason==='lease_busy');}finally{f.leases.settleWriter(writer,{confirmed:true});f.leases.finishParent(parent);}
 assert.equal(m.adopt(p.id,g.id,input).goal.status,'adopted');assert.equal(f.leases.busy(),false);
});

test('stopped fixture planner keeps writer through cleanup before releasing it',async t=>{
 const entered=deferred(),aborted=deferred(),release=deferred();
 const f=await fixture(t,{runPlanner:async({signal})=>{entered.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));aborted.resolve();await release.promise;signal.throwIfAborted();}}),m=f.open(),{p,g}=f.goal(m);
 const plan=m.plan(p.id,g.id,{revision:1,requestId:'plan'});
 try{await entered.promise;m.stop(p.id,g.id,{requestId:'stop'});await aborted.promise;assert.ok(f.leases.snapshot().writer);assert.equal(m.projectBusy(p.id),true);}finally{release.resolve();await plan;}
 assert.equal(f.leases.busy(),false);assert.equal(m.getGoal(p.id,g.id).status,'stopped');
});

test('parent process close alone after an exception cannot release a project writer',async t=>{
 const f=await fixture(t,{runPlanner:async()=>{recordAgentProcess({pid:123,startedAt:new Date().toISOString()});recordAgentProcess({pid:123,closed:true});throw Error('missing authoritative result');}}),m=f.open(),{p,g}=f.goal(m);
 await m.plan(p.id,g.id,{revision:1,requestId:'plan'});
 assert.equal(m.getGoal(p.id,g.id).reason,'execution_unknown');assert.equal(f.leases.snapshot().writer.state,'execution_unknown');
});

test('normal structured local CLI result may settle without claiming tree exit proof',async t=>{
 const f=await fixture(t,{runPlanner:async()=>{const result=await runManaged(process.execPath,['-e','console.log(JSON.stringify({questions:["fixture question"]}))']);return JSON.parse(result.text);}}),m=f.open(),{p,g}=f.goal(m);
 await m.plan(p.id,g.id,{revision:1,requestId:'plan'});
 const current=m.getGoal(p.id,g.id);assert.equal(current.status,'needs_input');assert.equal(current.processes[0].closed,true);assert.equal(current.processes[0].treeExitConfirmed,false);assert.equal(f.leases.busy(),false);
});

test('failed shared lease initialization releases only the project service lock',async t=>{
 const f=await fixture(t,{runPlanner:async()=>{throw Object.assign(Error('unknown'),{executionUnknown:true});}}),m=f.open(),{p,g}=f.goal(m);
 await m.plan(p.id,g.id,{revision:1,requestId:'plan'});await m.close();
 assert.throws(()=>f.open({executionLeases:{restoreUnknown(){throw Error('lease persistence unavailable');}}}),/lease persistence unavailable/);
 assert.equal(fs.existsSync(path.join(f.cwd,'.agis','projects','service.lock')),false);
 assert.equal(f.open().getGoal(p.id,g.id).reason,'execution_unknown');
});

for(const action of ['pause','stop'])test(`${action} persistence failure still aborts and holds writer through unknown cleanup`,async t=>{
 const entered=deferred(),release=deferred();let signal;
 const f=await fixture(t,{runPlanner:async input=>{signal=input.signal;entered.resolve();await release.promise;throw Object.assign(Error('fixture cleanup unknown'),{executionUnknown:true});}}),m=f.open(),{p,g}=f.goal(m);
 const plan=m.plan(p.id,g.id,{revision:1,requestId:'plan'});await entered.promise;
 const rename=fs.renameSync;let failed=false;
 fs.renameSync=(from,to)=>{if(!failed&&String(to).endsWith(g.id+'.json')){failed=true;throw Error('fixture persist failed');}return rename(from,to);};
 try{
  assert.throws(()=>m[action](p.id,g.id,{requestId:action}),/fixture persist failed/);
  assert.equal(signal.aborted,true);assert.ok(f.leases.snapshot().writer);assert.equal(m.projectBusy(p.id),true);
 }finally{fs.renameSync=rename;release.resolve();await plan;}
 assert.equal(m.getGoal(p.id,g.id).reason,'execution_unknown');assert.equal(f.leases.snapshot().writer.state,'execution_unknown');
});

test('failure saving phase lease binding finishes the unstarted parent',async t=>{
 let calls=0;const f=await fixture(t,{runPlanner:async()=>{calls++;return {questions:['fixture question']};}}),m=f.open(),{p,g}=f.goal(m);
 const rename=fs.renameSync;let failed=false;
 fs.renameSync=(from,to)=>{if(!failed&&String(to).endsWith(g.id+'.json')&&JSON.parse(fs.readFileSync(from,'utf8')).executionLeaseWorkId){failed=true;throw Error('fixture binding persist failed');}return rename(from,to);};
 try{await m.plan(p.id,g.id,{revision:1,requestId:'plan'});}finally{fs.renameSync=rename;}
 assert.equal(failed,true);assert.equal(calls,0);assert.equal(f.leases.busy(),false);
});

test('aborting writer admission finishes the queued project parent without releasing the active writer',async t=>{
 let calls=0;const f=await fixture(t,{runPlanner:async()=>{calls++;return {questions:['fixture question']};}}),m=f.open(),{p,g}=f.goal(m);
 const parent=f.leases.openParent({workId:'external',workspaceRoot:f.cwd}),writer=await f.leases.acquireWriter(parent,{workId:'external-write'});
 try{
  const plan=m.plan(p.id,g.id,{revision:1,requestId:'plan'});await wait(25);m.stop(p.id,g.id,{requestId:'stop'});await plan;
  assert.equal(calls,0);const state=f.leases.snapshot();assert.equal(state.writer.workId,'external-write');assert.equal(state.parents[m.getGoal(p.id,g.id).executionLeaseWorkId].status,'stopped');
 }finally{f.leases.settleWriter(writer,{confirmed:true});f.leases.finishParent(parent);}
 assert.equal(f.leases.busy(),false);
});
