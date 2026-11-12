import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const delay=()=>new Promise(r=>setTimeout(r,5));
async function until(fn){const end=Date.now()+5000;while(!fn()){assert.ok(Date.now()<end,'transition timed out');await delay();}}
async function fixture(t,options={}){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'agis-projects-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const cwd=path.join(home,'control');fs.mkdirSync(cwd);
 const workspaceProvider={validateProjectRoot:r=>fs.realpathSync(r),createWorkspace:({sourceRoot,directory})=>{fs.mkdirSync(directory,{recursive:true});return {root:directory,baseline:{sourceRoot,head:'one',files:[]}};},inspectWorkspace:()=>({hash:'delivery-hash',changes:[],conflicts:[]}),adoptWorkspace:()=>({status:'adopted',changes:[]})};
 const {createProjectManager}=await import('../src/projects.mjs');
 const {invokeAgent}=await import('../src/agent-budget.mjs');
 const calls=[];
 const invoke=(purpose,signal,work)=>invokeAgent({adapterId:purpose==='plan'?'hermes':'claude',purpose,timeoutMs:50,signal},work);
 const runPlanner=async({signal,goal})=>invoke('plan',signal,async()=>({stages:[1,2].map(i=>({id:'s'+i,title:'阶段'+i,goal:goal.goal+'阶段'+i,allowedPaths:['out.txt'],acceptance:['内容正确'],adapterId:'claude',dependsOn:i===2?['s1']:[]})),preview:{entry:'app.mjs'}}));
 const runStage=async({stage,signal})=>invoke('execute',signal,async()=>{calls.push(stage.id);return {passed:true,runId:'run-'+stage.id};});
 const runFinal=async({signal})=>invoke('verify',signal,async()=>({verdict:'pass',reason:'独立核验完整目标',manifestHash:'f'.repeat(64)}));
 const config={cwd,workspaceHome:path.join(home,'workspaces'),workspaceProvider,runPlanner,runStage,runFinal,...options};
 const m=createProjectManager(config);t.after(()=>m.close());
 const project=()=>{const root=path.join(home,'p-'+Math.random().toString(36).slice(2));fs.mkdirSync(root);return m.register({root,name:'项目',requestId:root});};
 const goal=p=>m.createGoal(p.id,{goal:'完成一个可本机运行并通过测试的程序',allowedPaths:['out.txt'],acceptance:['内容正确'],adapters:['claude'],budget:{maxCalls:10,maxActiveMs:10000},requestId:'g-'+p.id});
 return {m,project,goal,calls,home,config,invoke,until};
}
test('目标冻结路由配置，后续设置修改不改已有目标',async t=>{
 const f=await fixture(t),p=f.project();const {saveRoutingConfig}=await import('../src/model-routing.mjs');
 saveRoutingConfig(f.config.cwd,{enabled:false});const g=f.goal(p);
 assert.equal(g.routingConfig.enabled,false);
 saveRoutingConfig(f.config.cwd,{enabled:true});assert.equal(f.m.getGoal(p.id,g.id).routingConfig.enabled,false);
});

test('创建与读取不调用模型；规划明确请求；未批准和过期批准不能启动',async t=>{
 const f=await fixture(t),p=f.project(),g=f.goal(p);assert.deepEqual(f.calls,[]);
 assert.throws(()=>f.m.start(p.id,g.id,{requestId:'start'}),/批准/);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});
 let planned=f.m.getGoal(p.id,g.id);assert.equal(planned.stages.length,2);assert.equal(planned.preparation.callsUsed,1);
 f.m.approve(p.id,g.id,{revision:planned.revision,requestId:'approve'});
 f.m.edit(p.id,g.id,{revision:planned.revision,goal:'修改后的目标完整目标',requestId:'edit'});
 assert.throws(()=>f.m.start(p.id,g.id,{requestId:'start2'}),/批准/);assert.deepEqual(f.calls,[]);
});
test('两个项目各两阶段自主推进，最终独立验收；重复启动只执行一次',async t=>{
 const f=await fixture(t);const pairs=[f.project(),f.project()].map(p=>[p,f.goal(p)]);
 for(const [p,g] of pairs){await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});const s=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:s.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});f.m.start(p.id,g.id,{requestId:'start'});}
 await f.until(()=>pairs.every(([p,g])=>f.m.getGoal(p.id,g.id).status==='delivered'));
 assert.equal(f.calls.length,4);for(const [p,g] of pairs){const x=f.m.getGoal(p.id,g.id);assert.equal(x.ledger.callsUsed,3);assert.equal(x.delivery.verdict.verdict,'pass');assert.equal(x.delivery.hash,'delivery-hash');}
});
test('预算到限暂停，续批追加且不重置调用数',async t=>{
 const f=await fixture(t),p=f.project(),g=f.goal(p);f.m.edit(p.id,g.id,{revision:g.revision,budget:{maxCalls:1,maxActiveMs:10000},requestId:'edit'});
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:f.m.getGoal(p.id,g.id).revision});let x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});
 await f.until(()=>f.m.getGoal(p.id,g.id).status==='paused');x=f.m.getGoal(p.id,g.id);assert.equal(x.reason,'budget_exhausted');assert.equal(x.ledger.callsUsed,1);
 f.m.extend(p.id,g.id,{revision:x.revision,maxCalls:10,maxActiveMs:20000,requestId:'extend'});f.m.resume(p.id,g.id,{requestId:'resume'});
 await f.until(()=>f.m.getGoal(p.id,g.id).status==='delivered');x=f.m.getGoal(p.id,g.id);assert.equal(x.ledger.callsUsed,3);assert.equal(x.extensions.length,1);
});
test('最终验收失败不能交付，源规则改变使授权失效',async t=>{
 const f=await fixture(t,{runFinal:async()=>({verdict:'fail',reason:'完整目标未通过'})}),p=f.project(),g=f.goal(p);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});let x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});
 fs.writeFileSync(path.join(p.root,'AGENTS.md'),'新规则');assert.throws(()=>f.m.start(p.id,g.id,{requestId:'start'}),/变化|批准/);
 f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve2'});f.m.start(p.id,g.id,{requestId:'start2'});await f.until(()=>f.m.getGoal(p.id,g.id).status==='paused');
 x=f.m.getGoal(p.id,g.id);assert.equal(x.reason,'final_verification_failed');assert.equal(x.delivery,null);
});

test('暂停当前阶段后恢复先核查已有结果，不重放已经完成的阶段',async t=>{
 let began=false,executed=0,recovered=0;
 const f=await fixture(t,{runStage:async({stage,signal,emit})=>{executed++;if(stage.id==='s1'){began=true;emit({type:'run',runId:'interrupted-run'});await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}return {passed:true,runId:'r2'};},runRecovery:async()=>{recovered++;return {verdict:'pass',reason:'文件已满足原阶段标准'};}});
 const p=f.project(),g=f.goal(p);await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});let x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});
 await f.until(()=>began);f.m.pause(p.id,g.id,{requestId:'pause'});await f.until(()=>f.m.getGoal(p.id,g.id).status==='paused'&&!f.m.projectBusy(p.id));
 f.m.resume(p.id,g.id,{requestId:'resume'});await f.until(()=>f.m.getGoal(p.id,g.id).status==='delivered');
 assert.equal(recovered,1);assert.equal(executed,2);
});

test('规划期间停止不变成可自动恢复的暂停',async t=>{
 let began=false;const f=await fixture(t,{runPlanner:async({signal})=>{began=true;await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}}),p=f.project(),g=f.goal(p);
 const planning=f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});await f.until(()=>began);f.m.stop(p.id,g.id,{requestId:'stop'});await planning;
 assert.equal(f.m.getGoal(p.id,g.id).status,'stopped');
});

test('拒绝原型保留阶段标识，不能跨项目污染阶段通过状态',async t=>{
 const f=await fixture(t,{runPlanner:async({goal})=>({stages:[{id:'__proto__',title:'恶意标识',goal:goal.goal,allowedPaths:['out.txt'],acceptance:['内容正确'],adapterId:'claude',dependsOn:[]}]})});
 const p=f.project(),g=f.goal(p);await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});
 assert.equal(f.m.getGoal(p.id,g.id).status,'paused');assert.equal(f.m.getGoal(p.id,g.id).reason,'invalid_plan');assert.equal(Object.prototype.status,undefined);
});

test('重放旧的恢复接单请求不能撤销后续的全局或项目暂停',async t=>{
 const f=await fixture(t),p=f.project();f.m.setControl({paused:false,requestId:'resume-a'});f.m.setControl({paused:true,requestId:'pause-b'});assert.equal(f.m.setControl({paused:false,requestId:'resume-a'}).paused,true);
 f.m.setProjectControl(p.id,{paused:false,requestId:'resume-a'});f.m.setProjectControl(p.id,{paused:true,requestId:'pause-b'});assert.equal(f.m.setProjectControl(p.id,{paused:false,requestId:'resume-a'}).paused,true);
 assert.throws(()=>f.m.setControl({paused:true,requestId:'resume-a'}),/冲突/);
});

test('编辑目标保存权限和执行器，旧计划及批准失效，历史契约保留',async t=>{
 const f=await fixture(t),p=f.project(),g=f.goal(p);await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});const old=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:old.revision,requestId:'approve'});
 const edited=f.m.edit(p.id,g.id,{revision:old.revision,adapters:['codex'],permissions:{install:true},requestId:'edit'});
 assert.deepEqual(edited.adapters,['codex']);assert.equal(edited.permissions.install,true);assert.deepEqual(edited.stages,[]);assert.equal(edited.approval,null);
 assert.equal(fs.existsSync(path.join(f.config.cwd,'.agis/projects',p.id,'versions',g.id+'-'+old.revision+'.json')),true);
});

test('读取修复前留下的保留阶段标识记录时只读隔离，不能沿用旧批准',async t=>{
 const f=await fixture(t),p=f.project(),g=f.goal(p);await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});const x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});await f.m.close();
 const file=path.join(f.config.cwd,'.agis/projects',p.id,'goals',g.id+'.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'));saved.stages[0].id='__proto__';fs.writeFileSync(file,JSON.stringify(saved));
 const {createProjectManager}=await import('../src/projects.mjs');const reopened=createProjectManager(f.config);t.after(()=>reopened.close());assert.equal(reopened.getGoal(p.id,g.id).status,'corrupt');assert.throws(()=>reopened.start(p.id,g.id,{requestId:'start'}),/损坏/);assert.equal(Object.prototype.status,undefined);
});

test('项目主控配置独立快照，原目录配置变化不自动换模型，显式更改后撤销批准',async t=>{
 const f=await fixture(t),p=f.project(),g=f.goal(p);const original=f.m.getProjectSettings(p.id);
 fs.mkdirSync(path.join(p.root,'.agis'),{recursive:true});fs.writeFileSync(path.join(p.root,'.agis/settings.json'),JSON.stringify({baseUrl:'http://localhost:9/v1',model:'external-change',apiKey:'do-not-copy-secret'}));
 assert.equal(f.m.getProjectSettings(p.id).model,original.model);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});const x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});
 const settings=f.m.setProjectSettings(p.id,{baseUrl:original.baseUrl,model:'explicit-choice',apiKey:'private-test-key-123',requestId:'settings'});assert.equal(settings.model,'explicit-choice');assert.ok(!JSON.stringify(settings).includes('private-test-key-123'));assert.equal(f.m.getGoal(p.id,g.id).approval.status,'revoked');assert.throws(()=>f.m.start(p.id,g.id,{requestId:'start'}),/配置|批准/);
});

test('交付绑定当前契约修订与最终manifest，过期采用确认被拒绝',async t=>{
 const f=await fixture(t),p=f.project(),g=f.goal(p);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});let x=f.m.getGoal(p.id,g.id);
 f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});
 await f.until(()=>f.m.getGoal(p.id,g.id).status==='delivered');x=f.m.getGoal(p.id,g.id);
 assert.equal(x.delivery.contractRevision,x.revision);assert.equal(x.delivery.manifestHash,'f'.repeat(64));assert.match(x.delivery.hash,/^delivery-hash$/);
 const valid={revision:x.revision,deliveryHash:x.delivery.hash,manifestHash:x.delivery.manifestHash,contractRevision:x.delivery.contractRevision};
 assert.throws(()=>f.m.adopt(p.id,g.id,{...valid,deliveryHash:'stale',requestId:'stale-delivery'}),error=>error.reason==='stale_delivery');
 assert.throws(()=>f.m.adopt(p.id,g.id,{...valid,manifestHash:'0'.repeat(64),requestId:'stale-manifest'}),error=>error.reason==='stale_manifest');
 assert.throws(()=>f.m.adopt(p.id,g.id,{...valid,contractRevision:x.revision-1,requestId:'stale-contract'}),error=>error.reason==='stale_contract');
 const adopted=f.m.adopt(p.id,g.id,{...valid,requestId:'adopt'});assert.equal(adopted.goal.status,'adopted');assert.equal(adopted.adoption.manifestHash,valid.manifestHash);
});

test('源写入后目标保存前中断，重启沿用原requestId对账且不覆盖后续用户修改',async t=>{
 let calls=[],workspaceRoot=null;
 const workspaceProvider={
  validateProjectRoot:r=>fs.realpathSync(r),
  createWorkspace:({sourceRoot,directory})=>{workspaceRoot=sourceRoot;fs.mkdirSync(directory,{recursive:true});return {root:directory,sourceRoot,baseline:{sourceRoot,head:'one',files:[]}};},
  inspectWorkspace:()=>({hash:'delivery-hash',changes:[],conflicts:[]}),
  adoptWorkspace({expectedHash,requestId}){
   calls.push({expectedHash,requestId});
   if(calls.length===1){fs.writeFileSync(path.join(workspaceRoot,'adopted.txt'),'delivery');throw Object.assign(new Error('simulated crash after durable source write'),{reason:'fixture_crash'});}
   assert.equal(fs.readFileSync(path.join(workspaceRoot,'adopted.txt'),'utf8'),'later user edit');
   return {status:'adopted',hash:expectedHash,requestId,changes:[]};
  },
 };
 const f=await fixture(t,{workspaceProvider}),p=f.project(),g=f.goal(p);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});let x=f.m.getGoal(p.id,g.id);
 f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});
 await f.until(()=>f.m.getGoal(p.id,g.id).status==='delivered');x=f.m.getGoal(p.id,g.id);
 const input={revision:x.revision,deliveryHash:x.delivery.hash,manifestHash:x.delivery.manifestHash,contractRevision:x.delivery.contractRevision,requestId:'adopt-recover'};
 assert.throws(()=>f.m.adopt(p.id,g.id,input),/simulated crash/);x=f.m.getGoal(p.id,g.id);
 assert.equal(x.status,'delivered');assert.equal(x.reason,'adoption_unknown');assert.equal(x.needsUser,true);assert.equal(x.adoptionIntent.status,'unknown');
 assert.throws(()=>f.m.edit(p.id,g.id,{revision:x.revision,goal:'试图在对账前改写原目标契约',requestId:'edit-during-adoption'}),error=>error.reason==='adoption_unknown');
 assert.equal(f.m.getGoal(p.id,g.id).adoptionIntent.requestId,input.requestId);
 fs.writeFileSync(path.join(workspaceRoot,'adopted.txt'),'later user edit');await f.m.close();
 const {createProjectManager}=await import('../src/projects.mjs');const restarted=createProjectManager(f.config);t.after(()=>restarted.close());
 await f.until(()=>restarted.getGoal(p.id,g.id).status==='adopted');x=restarted.getGoal(p.id,g.id);
 assert.deepEqual(calls.map(call=>call.requestId),['adopt-recover','adopt-recover']);assert.equal(fs.readFileSync(path.join(workspaceRoot,'adopted.txt'),'utf8'),'later user edit');
 assert.equal(x.adoption.manifestHash,input.manifestHash);assert.equal(x.adoption.contractRevision,input.contractRevision);
});

test('最终验收期间工作区checkpoint变化时不能签发交付',async t=>{
 let checkpoint='before-final';
 const workspaceProvider={validateProjectRoot:r=>fs.realpathSync(r),createWorkspace:({sourceRoot,directory})=>{fs.mkdirSync(directory,{recursive:true});return {root:directory,sourceRoot,baseline:{sourceRoot,head:'one',files:[]}};},inspectWorkspace:()=>({hash:checkpoint,changes:[],conflicts:[]}),adoptWorkspace:()=>({status:'adopted'})};
 const f=await fixture(t,{workspaceProvider,runFinal:async()=>{checkpoint='after-final';return {verdict:'pass',reason:'fixture最终验收',manifestHash:'f'.repeat(64)};}}),p=f.project(),g=f.goal(p);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});let x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});
 await f.until(()=>f.m.getGoal(p.id,g.id).status==='paused');x=f.m.getGoal(p.id,g.id);assert.equal(x.reason,'workspace_changed');assert.equal(x.delivery,null);
});

test('真实进程式崩溃留下的采用writer必须凭原请求与底层回执对账',async t=>{
 const calls=[];let workspaceRoot=null;
 const workspaceProvider={validateProjectRoot:r=>fs.realpathSync(r),createWorkspace:({sourceRoot,directory})=>{workspaceRoot=sourceRoot;fs.mkdirSync(directory,{recursive:true});return {root:directory,sourceRoot,baseline:{sourceRoot,head:'one',files:[]}};},inspectWorkspace:()=>({hash:'delivery-hash',changes:[],conflicts:[]}),adoptWorkspace({expectedHash,requestId}){calls.push({expectedHash,requestId});assert.equal(fs.readFileSync(path.join(workspaceRoot,'adopted.txt'),'utf8'),'later user edit');return {status:'adopted',hash:expectedHash,requestId,changes:[]};}};
 const f=await fixture(t,{workspaceProvider}),p=f.project(),g=f.goal(p);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});let x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});
 await f.until(()=>f.m.getGoal(p.id,g.id).status==='delivered');x=f.m.getGoal(p.id,g.id);
 const requestId='crash-adoption',intentId='11111111-1111-4111-8111-111111111111',leaseWorkId=`legacy-adopt:${g.id}:${intentId}`;
 const {getExecutionLeases}=await import('../src/execution-leases.mjs'),leases=getExecutionLeases(f.config.cwd),parent=leases.openParent({workId:leaseWorkId,workspaceRoot:p.root,kind:'legacy_adoption'});leases.tryAcquireWriter(parent,{workId:leaseWorkId+':write'});
 fs.writeFileSync(path.join(workspaceRoot,'adopted.txt'),'later user edit');
 const file=path.join(f.config.cwd,'.agis','projects',p.id,'goals',g.id+'.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'));
 saved.adoptionIntent={id:intentId,leaseWorkId,requestId,deliveryHash:x.delivery.hash,manifestHash:x.delivery.manifestHash,contractRevision:x.delivery.contractRevision,requestKey:`adopt:${requestId}`,fingerprint:'fixture',status:'applying',attempts:1,lastAttemptAt:new Date().toISOString()};
 saved.reason='adoption_pending';fs.writeFileSync(file,JSON.stringify(saved));await f.m.close();leases.close();
 const {createProjectManager}=await import('../src/projects.mjs');const restarted=createProjectManager(f.config);t.after(()=>restarted.close());await f.until(()=>restarted.getGoal(p.id,g.id).status==='adopted');
 const leaseView=restarted&&getExecutionLeases(f.config.cwd);try{const state=leaseView.snapshot();assert.equal(state.writer,null);assert.equal(state.parents[leaseWorkId].status,'completed');assert.equal(state.parents[leaseWorkId].reconciliation.requestId,requestId);}finally{leaseView.close();}
 assert.deepEqual(calls,[{expectedHash:x.delivery.hash,requestId}]);assert.equal(fs.readFileSync(path.join(workspaceRoot,'adopted.txt'),'utf8'),'later user edit');
});

test('目标已保存adopted但writer未释放时重启只清理原租约',async t=>{
 let calls=0;const workspaceProvider={validateProjectRoot:r=>fs.realpathSync(r),createWorkspace:({sourceRoot,directory})=>{fs.mkdirSync(directory,{recursive:true});return {root:directory,sourceRoot,baseline:{sourceRoot,head:'one',files:[]}};},inspectWorkspace:()=>({hash:'delivery-hash',changes:[],conflicts:[]}),adoptWorkspace({expectedHash,requestId}){calls++;return {status:'adopted',hash:expectedHash,requestId,changes:[]};}};
 const f=await fixture(t,{workspaceProvider}),p=f.project(),g=f.goal(p);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});let x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});
 await f.until(()=>f.m.getGoal(p.id,g.id).status==='delivered');x=f.m.getGoal(p.id,g.id);
 const input={revision:x.revision,deliveryHash:x.delivery.hash,manifestHash:x.delivery.manifestHash,contractRevision:x.delivery.contractRevision,requestId:'adopt-complete'};f.m.adopt(p.id,g.id,input);x=f.m.getGoal(p.id,g.id);
 const {getExecutionLeases}=await import('../src/execution-leases.mjs'),leases=getExecutionLeases(f.config.cwd),parent=leases.openParent({workId:x.adoptionIntent.leaseWorkId,workspaceRoot:p.root,kind:'legacy_adoption'});leases.tryAcquireWriter(parent,{workId:x.adoptionIntent.leaseWorkId+':write'});await f.m.close();leases.close();
 const {createProjectManager}=await import('../src/projects.mjs');const restarted=createProjectManager(f.config);t.after(()=>restarted.close());x=restarted.getGoal(p.id,g.id);
 assert.equal(x.status,'adopted');assert.equal(calls,1);assert.match(x.adoption.leaseReconciledAt,/^\d{4}-/);
 const leaseView=getExecutionLeases(f.config.cwd);try{assert.equal(leaseView.snapshot().writer,null);assert.equal(leaseView.snapshot().parents[x.adoptionIntent.leaseWorkId].status,'completed');}finally{leaseView.close();}
});

test('目标已保存adopted且writer已释放但父租约未关闭时重启补完对账',async t=>{
 let calls=0;const workspaceProvider={validateProjectRoot:r=>fs.realpathSync(r),createWorkspace:({sourceRoot,directory})=>{fs.mkdirSync(directory,{recursive:true});return {root:directory,sourceRoot,baseline:{sourceRoot,head:'one',files:[]}};},inspectWorkspace:()=>({hash:'delivery-hash',changes:[],conflicts:[]}),adoptWorkspace({expectedHash,requestId}){calls++;return {status:'adopted',hash:expectedHash,requestId,changes:[]};}};
 const f=await fixture(t,{workspaceProvider}),p=f.project(),g=f.goal(p);
 await f.m.plan(p.id,g.id,{requestId:'plan',revision:g.revision});let x=f.m.getGoal(p.id,g.id);f.m.approve(p.id,g.id,{revision:x.revision,requestId:'approve'});f.m.start(p.id,g.id,{requestId:'start'});
 await f.until(()=>f.m.getGoal(p.id,g.id).status==='delivered');x=f.m.getGoal(p.id,g.id);
 const input={revision:x.revision,deliveryHash:x.delivery.hash,manifestHash:x.delivery.manifestHash,contractRevision:x.delivery.contractRevision,requestId:'adopt-parent-window'};f.m.adopt(p.id,g.id,input);x=f.m.getGoal(p.id,g.id);
 const {getExecutionLeases}=await import('../src/execution-leases.mjs'),leases=getExecutionLeases(f.config.cwd),parent=leases.openParent({workId:x.adoptionIntent.leaseWorkId,workspaceRoot:p.root,kind:'legacy_adoption'}),writer=leases.tryAcquireWriter(parent,{workId:x.adoptionIntent.leaseWorkId+':write'});leases.settleWriter(writer,{confirmed:true});await f.m.close();leases.close();
 const {createProjectManager}=await import('../src/projects.mjs');const restarted=createProjectManager(f.config);t.after(()=>restarted.close());x=restarted.getGoal(p.id,g.id);
 assert.equal(x.status,'adopted');assert.equal(calls,1);assert.match(x.adoption.leaseReconciledAt,/^\d{4}-/);
 const leaseView=getExecutionLeases(f.config.cwd);try{assert.equal(leaseView.snapshot().writer,null);assert.equal(leaseView.snapshot().parents[x.adoptionIntent.leaseWorkId].status,'completed');}finally{leaseView.close();}
});
