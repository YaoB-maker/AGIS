import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import * as workspaces from './project-workspaces.mjs';
import {createPreviewManager} from './project-preview.mjs';
import {withAgentBudget,createInvocationLimiter} from './agent-budget.mjs';
import {policySnapshot} from './policy.mjs';
import {loadRoutingConfig} from './model-routing.mjs';
import {getSettings,saveSettings,settingsEnv} from './settings.mjs';
import {planProject,executeProjectStage,verifyProjectGoal,verifyInterruptedStage} from './project-runtime.mjs';
import {digest,fault,readRecord,saveRecord,unlinked,stringList,scopes,isWithin} from './project-store.mjs';
import {createRehearsalProjects} from './project-rehearsal.mjs';
import {getLoginStartup,setLoginStartup} from './project-startup.mjs';
import {getExecutionLeases} from './execution-leases.mjs';
import {withWorkRelayBudget} from './work-relay-budget.mjs';

const LIMITS={maxProjects:2,maxAgentCalls:2};
const terminals=new Set(['delivered','adopted','stopped','corrupt']);
const copy=v=>structuredClone(v);
const validId=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(v)&&v!=='prototype'&&!Object.prototype.hasOwnProperty.call(Object.prototype,v);
const permissionNames=['commit','push','deploy','paidServices','install'];
function limits(value={}){const b={maxActiveMs:value.maxActiveMs??3600000,maxCalls:value.maxCalls??20};if(!Number.isSafeInteger(b.maxCalls)||b.maxCalls<1||b.maxCalls>1000||!Number.isSafeInteger(b.maxActiveMs)||b.maxActiveMs<1||b.maxActiveMs>86400000)throw fault('预算须为正整数，最多24小时、1000次调用','invalid_budget',400);return b;}
const freshLedger=()=>({callsUsed:0,activeMs:0,reservedMs:0,reservations:[],cost:{kind:'unknown',actual:null,estimate:null,reason:'原生执行器费用尚未核验'}});
const alive=pid=>{try{process.kill(pid,0);return true;}catch(e){return e.code!=='ESRCH';}};

export function createProjectManager({cwd=process.cwd(),workspaceProvider=workspaces,runPlanner=planProject,
 runStage=executeProjectStage,runFinal=verifyProjectGoal,runRecovery=verifyInterruptedStage,previewManager=createPreviewManager(),now=()=>Date.now(),processAlive=alive,
 legacyBusy=()=>false,limiter=createInvocationLimiter({limit:2}),autoRecover=true,executionLeases,
 workspaceHome=path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'.agis'),'AGIS','workspaces',digest(path.resolve(cwd)).slice(0,16))}={}){
 cwd=path.resolve(cwd);const home=path.join(cwd,'.agis','projects'),registryFile=path.join(home,'registry.json');
 unlinked(home);fs.mkdirSync(home,{recursive:true});
 const lockFile=path.join(home,'service.lock'),owner=crypto.randomUUID();
 if(fs.existsSync(lockFile)){const old=readRecord(lockFile);if(!Number.isSafeInteger(old?.pid)||alive(old.pid))throw fault('已有项目管理服务或锁不可核验','service_locked');fs.unlinkSync(lockFile);}
 fs.writeFileSync(lockFile,JSON.stringify({pid:process.pid,owner}),{flag:'wx'});
 let closed=false,tickScheduled=false,closePromise=null;const controllers=new Map(),running=new Map(),preparing=new Map(),goals=new Map();
 const timestamp=()=>new Date(now()).toISOString();
 const persistRegistry=()=>saveRecord(registryFile,registry);
 let registry;
 try{
 registry=readRecord(registryFile,{version:1,paused:false,projects:[{id:'default',name:path.basename(cwd),root:cwd,defaultProject:true,paused:false}],requests:{}});
 if(registry.version!==1||!Array.isArray(registry.projects)||typeof registry.paused!=='boolean'||!registry.requests)throw fault('项目索引损坏','corrupt_state');
 for(const p of registry.projects){if(!validId(p.id)||typeof p.root!=='string')throw fault('项目索引无效','corrupt_state');const dir=path.join(home,p.id,'goals');if(fs.existsSync(dir))for(const entry of fs.readdirSync(dir,{withFileTypes:true})){if(!entry.isFile()||!entry.name.endsWith('.json'))continue;const id=entry.name.slice(0,-5);if(!validId(id))continue;try{const g=readRecord(path.join(dir,entry.name));if(g.id!==id||g.projectId!==p.id||!Number.isInteger(g.revision)||!g.requests||!g.ledger||!Array.isArray(g.stages)||g.stages.length>16||g.stages.some(s=>!s||!validId(s.id))||new Set(g.stages.map(s=>s.id)).size!==g.stages.length||!g.stageStates||Array.isArray(g.stageStates)||Object.keys(g.stageStates).some(id=>!validId(id))||!Number.isSafeInteger(g.ledger.callsUsed)||g.ledger.callsUsed<0||!Number.isFinite(g.ledger.activeMs)||g.ledger.activeMs<0||!Number.isFinite(g.ledger.reservedMs)||g.ledger.reservedMs<0)throw fault('目标记录无效');goals.set(id,g);}catch{goals.set(id,{id,projectId:p.id,revision:0,status:'corrupt',reason:'corrupt_state',needsUser:true,goal:'目标记录损坏，保留原文件',readOnly:true});}}}
 }catch(e){try{fs.unlinkSync(lockFile);}catch{}throw e;}
 let leases;
 try{leases=executionLeases||getExecutionLeases(cwd);for(const g of goals.values())if(g.executionUnknown)leases.restoreUnknown({workId:g.executionLeaseWorkId||'legacy:'+g.id,workspaceRoot:g.workspace?.root||cwd});}
 catch(error){if(!executionLeases)leases?.close();try{if(readRecord(lockFile)?.owner===owner)fs.unlinkSync(lockFile);}catch{}throw error;}
 function project(id){const p=registry.projects.find(p=>p.id===id);if(!p)throw fault('项目不存在','not_found',404);return p;}
 function goal(pid,id){project(pid);const g=goals.get(id);if(!g||g.projectId!==pid)throw fault('目标不存在','not_found',404);return g;}
 function save(g){if(g.readOnly)throw fault('损坏目标只读，保留原记录','corrupt_state');g.updatedAt=timestamp();saveRecord(path.join(home,g.projectId,'goals',g.id+'.json'),g);}
 function publicGoal(g){const value=copy(g);delete value.requests;delete value.context;if(g.approval)try{if(g.approval.hash!==approvalHash(project(g.projectId),g)){value.approval.status='revoked';value.approvalValid=false;}}catch{value.approval.status='revoked';value.approvalValid=false;}return value;}
 function revision(g,input){if(input.revision!==g.revision)throw fault('目标版本已变化，请刷新后重新确认','stale_revision');}
 function usable(g,{allowUnknown=false,allowAdoptionPending=false}={}){if(closed)throw fault('服务已关闭','service_closed');if(g.readOnly)throw fault('目标记录损坏，保留原文件','corrupt_state');if(g.executionUnknown&&!allowUnknown)throw fault('旧执行尚未确认停止','execution_unknown');if(g.adoptionIntent&&g.adoptionIntent.status!=='adopted'&&!allowAdoptionPending)throw fault('采用结果尚未完成对账，请先沿用原请求核查','adoption_unknown');}
 function memo(g,action,input){if(typeof input?.requestId!=='string'||!input.requestId.trim()||input.requestId.length>150)throw fault('需要有效请求标识','invalid_request',400);const key=action+':'+input.requestId,fp=digest({...input,requestId:undefined});const existing=g.requests[key];if(existing&&existing.fingerprint!==fp)throw fault('请求标识已用于不同操作参数','request_conflict');return {key,fp,existing};}
 function remember(g,m){g.requests[m.key]={fingerprint:m.fp,at:timestamp()};save(g);}
 function rules(p){let raw=null;try{const file=unlinked(path.join(p.root,'AGENTS.md'));if(fs.existsSync(file)){if(fs.statSync(file).size>262144)throw fault('项目规则超限','rules_unavailable');raw=fs.readFileSync(file,'utf8');}}catch{throw fault('项目规则无法核验','rules_unavailable');}return {policy:policySnapshot(),projectRulesHash:digest(raw),configurationHash:digest(settingsEnv(p.configurationRoot||p.root))};}
 function contract(g){return {routingConfig:g.routingConfig,goal:g.goal,acceptance:g.acceptance,allowedPaths:g.allowedPaths,adapters:g.adapters,verifierAdapter:g.verifierAdapter,budget:g.budget,permissions:g.permissions,stages:g.stages,preview:g.preview,baseline:{files:g.workspace.baseline,sourceRoot:g.workspace.sourceRoot,head:g.workspace.head,hash:g.workspace.baselineHash},revision:g.revision};}
 function approvalHash(p,g){return digest({contract:contract(g),rules:rules(p)});}
 function authorized(p,g){if(!g.approval||g.approval.hash!==approvalHash(p,g))throw fault('原批准、项目规则或模型配置已变化，需要重新批准','approval_changed');}
 function stagePlan(g,result){
  if(Array.isArray(result.questions)&&result.questions.length){g.questions=stringList(result.questions,'关键问题');g.stages=[];g.status='needs_input';g.reason='requirements_unclear';g.needsUser=true;return;}
  if(!Array.isArray(result.stages)||!result.stages.length||result.stages.length>16)throw fault('阶段计划必须包含1–16项','invalid_plan');
  const seen=new Set();g.stages=result.stages.map(s=>{if(!validId(s.id)||seen.has(s.id)||typeof s.goal!=='string'||s.goal.trim().length<10||typeof s.title!=='string'||!s.title.trim())throw fault('阶段标识或目标不完整','invalid_plan');const allowed=scopes(s.allowedPaths);if(allowed.some(p=>!isWithin(p,g.allowedPaths)))throw fault('阶段范围超出用户授权','scope_expansion');if(!g.adapters.includes(s.adapterId))throw fault('阶段使用了未授权执行器','adapter_changed');const dependsOn=s.dependsOn??[];if(!Array.isArray(dependsOn)||dependsOn.some(id=>!seen.has(id)))throw fault('阶段依赖须引用前序阶段','invalid_plan');seen.add(s.id);return {id:s.id,title:s.title,goal:s.goal.trim(),allowedPaths:allowed,acceptance:stringList(s.acceptance,'阶段验收'),adapterId:s.adapterId,dependsOn};});
  if(result.preview){const entry=String(result.preview.entry||'').replace(/\\/g,'/');if(!entry||entry.startsWith('/')||entry.split('/').includes('..')||/[:\x00]/.test(entry)||!entry.endsWith('.mjs')&&!entry.endsWith('.js')||!isWithin(entry,g.allowedPaths))throw fault('运行入口须是授权内的Node.js文件','invalid_preview');if(result.preview.args&&(!Array.isArray(result.preview.args)||result.preview.args.some(v=>typeof v!=='string')))throw fault('运行参数必须是字符串数组','invalid_preview');g.preview={entry,args:result.preview.args||[]};}
  g.questions=[];g.status='planned';g.reason=null;g.needsUser=true;
 }
 function emit(g,event){if(event.runId&&g.currentStageId)g.stageStates[g.currentStageId].runId=event.runId;g.events.push({...event,projectId:g.projectId,goalId:g.id,eventId:(g.eventSequence||0)+1,time:timestamp()});g.eventSequence=(g.eventSequence||0)+1;g.events=g.events.slice(-200);save(g);}
 function remaining(g){return g.budget.maxActiveMs-g.ledger.activeMs-g.ledger.reservedMs;}
 async function context(g,phase,signal,work){
  const preparation=phase==='plan',ledger=preparation?g.preparation:g.ledger,p=project(g.projectId);
  const budget=preparation?{maxCalls:1,maxActiveMs:180000}:g.budget;
  const invoke=async(meta,execute)=>limiter.run({signal:meta.signal||signal},async()=>{
   if(!preparation)authorized(p,g);
   const available=budget.maxActiveMs-ledger.activeMs-ledger.reservedMs;
   if(ledger.callsUsed>=budget.maxCalls||available<1){g.pendingReason='budget_exhausted';save(g);throw fault('调用或累计活动时间预算已到上限','budget_exhausted');}
   const timeoutMs=Math.max(1,Math.min(meta.timeoutMs||180000,available,policySnapshot().limits.jobBudgetMs));
   const reservation={id:crypto.randomUUID(),purpose:meta.purpose||phase,adapterId:meta.adapterId||'native',startedAt:timestamp(),maxMs:timeoutMs,status:'reserved',ownerPid:process.pid};
   ledger.callsUsed++;ledger.reservedMs+=timeoutMs;ledger.reservations.push(reservation);save(g);
   const began=now();const timeout=AbortSignal.timeout(timeoutMs),combined=AbortSignal.any([signal,...(meta.signal?[meta.signal]:[]),timeout]);
   try{return await execute({signal:combined,timeoutMs});}
   finally{const used=Math.max(0,now()-began);reservation.status='settled';reservation.usedMs=used;reservation.finishedAt=timestamp();ledger.reservedMs-=timeoutMs;ledger.activeMs+=used;save(g);}
  });
  const parent=leases.openParent({workId:'legacy:'+g.id+':'+crypto.randomUUID(),workspaceRoot:g.workspace.root,signal,kind:'legacy_project'});
  let writer,confirmed=true;const phaseProcesses=[];
  const unknown=value=>value?.executionUnknown===true||value?.stopUnconfirmed===true||value?.interrupted===true||value?.status==='execution_unknown'||value?.status==='interrupted'||value?.execution?.interrupted===true;
  const holdUnknown=()=>{confirmed=false;g.executionUnknown=true;leases.markUnknown(parent);save(g);};
  try{
   g.executionLeaseWorkId=parent.workId;save(g);
   writer=await leases.acquireWriter(parent,{workId:parent.workId+':'+phase,signal});
   signal.throwIfAborted();
   const result=await withWorkRelayBudget({ledger:g.ledger,persist:()=>save(g)},()=>withAgentBudget({invoke,onProcess:info=>{g.processes||=[];if(info.closed){const record=[...g.processes].reverse().find(p=>p.pid===info.pid&&!p.closed);if(record)Object.assign(record,info);}else{const record={...info,phase};g.processes.push(record);phaseProcesses.push(record);}save(g);}},work));
   if(unknown(result)||phaseProcesses.some(p=>p.closed!==true||((signal.aborted||p.stopRequested)&&p.treeExitConfirmed!==true))){holdUnknown();throw fault('执行停止状态未知','execution_unknown');}
   return result;
  }catch(error){
   if((unknown(error)||phaseProcesses.some(p=>p.treeExitConfirmed!==true))&&confirmed)holdUnknown();
   if(!confirmed)throw Object.assign(fault('执行停止状态未知','execution_unknown'),{executionUnknown:true});
   throw error;
  }finally{
   if(writer)leases.settleWriter(writer,{confirmed});
   leases.finishParent(parent);
  }
 }
 function changedWorkspace(g){return workspaceProvider.inspectWorkspace(g.workspace);}
 function safeCheckpoint(g){const state=changedWorkspace(g);return state.hash;}
 function deliveryBinding(g){
  const d=g.delivery;
  if(!d||d.status!=='verified'||typeof d.hash!=='string'||!d.hash)throw fault('交付缺少可采用的成果哈希','unbound_delivery');
  if(!Number.isSafeInteger(d.contractRevision)||d.contractRevision!==g.revision)throw fault('交付未绑定当前契约修订','unbound_delivery');
  if(typeof d.manifestHash!=='string'||!/^[a-f0-9]{64}$/.test(d.manifestHash))throw fault('交付未绑定独立验收manifest','unbound_delivery');
  return {deliveryHash:d.hash,manifestHash:d.manifestHash,contractRevision:d.contractRevision};
 }
 function adoptionInput(g,input,m){
  const binding=deliveryBinding(g);
  if(input.deliveryHash!==binding.deliveryHash)throw fault('确认的交付版本已过期','stale_delivery');
  if(input.manifestHash!==binding.manifestHash)throw fault('确认的验收manifest已过期','stale_manifest');
  if(input.contractRevision!==binding.contractRevision)throw fault('确认的契约修订已过期','stale_contract');
  let intent=g.adoptionIntent;
  if(intent&&intent.status!=='adopted'){
   if(intent.requestId!==input.requestId)throw fault('上一采用请求尚未对账，请沿用原requestId重试','adoption_unknown');
   if(intent.deliveryHash!==binding.deliveryHash||intent.manifestHash!==binding.manifestHash||intent.contractRevision!==binding.contractRevision)throw fault('原采用请求绑定的交付、manifest或契约修订不一致','request_conflict');
   return {binding,intent,reused:true};
  }
  const id=crypto.randomUUID();
  return {binding,intent:{id,leaseWorkId:'legacy-adopt:'+g.id+':'+id,requestId:input.requestId,deliveryHash:binding.deliveryHash,manifestHash:binding.manifestHash,contractRevision:binding.contractRevision,requestKey:m.key,fingerprint:m.fp,status:'prepared',attempts:0,createdAt:timestamp()},reused:false};
 }
 function completeAdoption(g,intent,result){
  if(result?.status!=='adopted')throw fault('底层采用未返回已采用终态','adoption_unknown');
  if(result.requestId&&result.requestId!==intent.requestId)throw fault('底层采用的requestId与持久意图不一致','adoption_unknown');
  if(result.hash&&result.hash!==intent.deliveryHash)throw fault('底层采用的成果哈希与交付不一致','adoption_unknown');
  const finishedAt=timestamp();
  const adoption={...copy(result),status:'adopted',requestId:intent.requestId,deliveryHash:intent.deliveryHash,manifestHash:intent.manifestHash,contractRevision:intent.contractRevision};
  g.adoption=adoption;g.adoptionIntent={...intent,status:'adopted',finishedAt,lastError:null};g.status='adopted';g.reason=null;g.needsUser=false;
  g.requests[intent.requestKey]={fingerprint:intent.fingerprint,at:finishedAt};save(g);return adoption;
 }
 function unknownAdoption(g,intent,error){
  const checkedAt=timestamp(),message=String(error?.message||error||'采用结果无法确认').slice(0,2000);
  g.adoption={status:'unknown',reason:'adoption_unknown',requestId:intent.requestId,deliveryHash:intent.deliveryHash,manifestHash:intent.manifestHash,contractRevision:intent.contractRevision,message};
  g.adoptionIntent={...intent,status:'unknown',checkedAt,lastError:message};g.status='delivered';g.reason='adoption_unknown';g.needsUser=true;save(g);
 }
 function executeAdoption(g,intent){
  const p=project(g.projectId),leaseWorkId=intent.leaseWorkId||'legacy-adopt:'+g.id+':'+intent.id,parent=leases.openParent({workId:leaseWorkId,workspaceRoot:p.root,kind:'legacy_adoption'});let writer;
  try{
   writer=leases.tryAcquireWriter(parent,{workId:leaseWorkId+':write'});
   const applying={...intent,leaseWorkId,status:'applying',attempts:(intent.attempts||0)+1,lastAttemptAt:timestamp()};
   g.adoptionIntent=applying;g.status='delivered';g.reason='adoption_pending';g.needsUser=true;save(g);
   try{return completeAdoption(g,applying,workspaceProvider.adoptWorkspace({workspace:g.workspace,expectedHash:intent.deliveryHash,requestId:intent.requestId}));}
   catch(error){unknownAdoption(g,applying,error);throw error;}
  }finally{if(writer)leases.settleWriter(writer,{confirmed:true});leases.finishParent(parent);}
 }
 function resumeAdoption(g,intent){
  const leaseWorkId=intent.leaseWorkId||'legacy-adopt:'+g.id+':'+intent.id,state=leases.snapshot(),record=state.parents[leaseWorkId];
  if(record?.kind!=='legacy_adoption'||record.status!=='execution_unknown'||state.writer?.parentId!==leaseWorkId||state.writer.state!=='execution_unknown')return executeAdoption(g,{...intent,leaseWorkId});
  const applying={...intent,leaseWorkId,status:'applying',attempts:(intent.attempts||0)+1,lastAttemptAt:timestamp()};
  g.adoptionIntent=applying;g.status='delivered';g.reason='adoption_pending';g.needsUser=true;save(g);
  try{
   const result=workspaceProvider.adoptWorkspace({workspace:g.workspace,expectedHash:intent.deliveryHash,requestId:intent.requestId});
   if(result?.status!=='adopted'||result.requestId!==intent.requestId||result.hash!==intent.deliveryHash)throw fault('采用日志未返回与原意图一致的完成回执','adoption_unknown');
   leases.reconcileLegacyAdoption({workId:leaseWorkId,requestId:intent.requestId,workspaceRoot:project(g.projectId).root,proof:result});
   return completeAdoption(g,applying,result);
  }catch(error){unknownAdoption(g,applying,error);throw error;}
 }
 function reconcileCompletedAdoptionLease(g){
  const intent=g.adoptionIntent;if(intent?.status!=='adopted')return false;
  const leaseWorkId=intent.leaseWorkId||'legacy-adopt:'+g.id+':'+intent.id,state=leases.snapshot(),record=state.parents[leaseWorkId];
  if(record?.kind!=='legacy_adoption'||record.status!=='execution_unknown'||(state.writer&&(state.writer.parentId!==leaseWorkId||state.writer.state!=='execution_unknown')))return false;
  try{
   leases.reconcileLegacyAdoption({workId:leaseWorkId,requestId:intent.requestId,workspaceRoot:project(g.projectId).root,proof:g.adoption});
   const reconciledAt=timestamp();g.adoption={...g.adoption,leaseReconciledAt:reconciledAt};g.adoptionIntent={...intent,leaseReconciledAt:reconciledAt};save(g);
  }catch(error){g.reason='adoption_lease_unknown';g.needsUser=true;g.adoptionRecoveryError=String(error?.message||error).slice(0,2000);save(g);}
  return true;
 }
 function pauseState(g,reason,needsUser=true){g.status='paused';g.reason=g.executionUnknown?'execution_unknown':reason;g.needsUser=g.executionUnknown||needsUser;g.pendingReason=null;save(g);}
 function queue(){if(tickScheduled||closed)return;tickScheduled=true;queueMicrotask(()=>{tickScheduled=false;pump();});}
 function pump(){if(closed||registry.paused)return;const usedProjects=new Set([...running.keys()].map(id=>goals.get(id)?.projectId));if(legacyBusy())usedProjects.add('default');
  for(const g of goals.values()){if(running.size>=LIMITS.maxProjects)return;if(g.status!=='queued'||usedProjects.has(g.projectId)||project(g.projectId).paused)continue;usedProjects.add(g.projectId);const controller=new AbortController();controllers.set(g.id,controller);const promise=advance(g,controller.signal).catch(e=>{try{pauseState(g,e.reason||'internal_error');}catch{}}).finally(()=>{running.delete(g.id);controllers.delete(g.id);queue();});running.set(g.id,promise);}
 }
 async function advance(g,signal){
  const p=project(g.projectId);g.status='running';g.reason=null;g.needsUser=false;save(g);
  const jobTimeout=AbortSignal.timeout(policySnapshot().limits.jobBudgetMs);const combined=AbortSignal.any([signal,jobTimeout]);
  try{
   authorized(p,g);const before=safeCheckpoint(g);if(!g.recoveryPending&&g.checkpointHash&&before!==g.checkpointHash)throw fault('工作区在检查点后发生变化，请核查','workspace_changed');
   const stage=g.stages.find(s=>g.stageStates[s.id]?.status!=='passed'&&s.dependsOn.every(id=>g.stageStates[id]?.status==='passed'));
   if(stage){
    const state=g.stageStates[stage.id]||{attempts:0};if(state.status==='failed')throw fault('失败阶段须反馈修改或重新批准，不自动绕过重试限制','stage_verification_failed');
    if(g.recoveryPending===stage.id){
     const recoveryHash=safeCheckpoint(g);const verdict=await context(g,'recovery',combined,()=>runRecovery({project:copy(p),goal:publicGoal(g),stage:copy(stage),signal:combined}));combined.throwIfAborted();
     if(safeCheckpoint(g)!==recoveryHash)throw fault('恢复核查期间工作区被改动','workspace_changed');
     if(verdict?.verdict==='pass'){state.status='passed';state.recoveredAt=timestamp();state.recoveryVerdict=verdict;g.checkpointHash=recoveryHash;g.recoveryPending=null;g.status='queued';save(g);return;}
     if(!state.runId)throw fault('无法定位中断运行的原契约，不自动重做','interrupted_stage');
     if((state.continuations||0)>=g.policy.limits.maxContinuations)throw fault('恢复继续次数已达上限','continuation_exhausted');
     state.continuations=(state.continuations||0)+1;state.retryRunId=state.runId;state.status='pending';g.recoveryPending=null;g.checkpointHash=recoveryHash;save(g);
    }
    state.status='running';state.attempts++;state.startedAt=timestamp();g.stageStates[stage.id]=state;g.currentStageId=stage.id;save(g);
    const result=await context(g,'stage',combined,()=>runStage({project:copy(p),goal:publicGoal(g),stage:copy(stage),signal:combined,emit:e=>emit(g,e)}));
    combined.throwIfAborted();if(g.pendingReason)throw fault('调用预算已耗尽',g.pendingReason);
    if(result?.passed!==true){state.status='failed';state.runId=result?.runId;state.failure=result?.failure||null;throw fault('阶段未通过独立验收',result?.failure?.category||'stage_verification_failed');}
    const changes=changedWorkspace(g);if(changes.changes.some(c=>!isWithin(c.path,g.allowedPaths)))throw fault('工作区出现授权范围外变更','scope_violation');
    state.status='passed';state.runId=result.runId;state.finishedAt=timestamp();g.checkpointHash=changes.hash;g.currentStageId=null;emit(g,{type:'stage_accepted',stageId:stage.id,runId:result.runId});
    if(signal.aborted)signal.throwIfAborted();g.status='queued';g.reason=null;save(g);return;
   }
   if(!g.stages.length||!g.stages.every(s=>g.stageStates[s.id]?.status==='passed'))throw fault('阶段计划存在未满足依赖','invalid_plan');
   g.phase='final_verification';const finalCheckpoint=safeCheckpoint(g);save(g);const verdict=await context(g,'final',combined,()=>runFinal({project:copy(p),goal:publicGoal(g),signal:combined}));combined.throwIfAborted();if(g.pendingReason)throw fault('预算已耗尽',g.pendingReason);
   if(verdict?.verdict!=='pass')throw fault('整体目标未通过独立验收','final_verification_failed');
   const inspected=changedWorkspace(g);if(inspected.hash!==finalCheckpoint)throw fault('最终验收期间工作区发生变化','workspace_changed');if(inspected.changes.some(c=>!isWithin(c.path,g.allowedPaths)))throw fault('交付范围超出授权','scope_violation');
   const manifestHash=verdict.manifestHash||verdict.evidence?.manifestHash;if(typeof manifestHash!=='string'||!/^[a-f0-9]{64}$/.test(manifestHash))throw fault('最终验收未签发可核验的成果manifest','verification_manifest_missing');
   const contractHash=verdict.contractHash||verdict.evidence?.contractHash||null;
   g.delivery={status:'verified',summary:verdict.reason,hash:inspected.hash,contractRevision:g.revision,manifestHash,contractHash,changes:inspected.changes,verdict,createdAt:timestamp(),knownLimitations:[],preview:g.preview||null};g.checkpointHash=inspected.hash;g.status='delivered';g.reason=null;g.needsUser=true;g.phase='delivered';save(g);
  }catch(e){
   const requested=g.requestedStop;if(g.executionUnknown){pauseState(g,'execution_unknown');}
   else if(requested==='stop'){g.status='stopped';g.reason='user_stopped';g.needsUser=false;g.requestedStop=null;save(g);}
   else if(requested==='pause'){g.requestedStop=null;pauseState(g,'user_paused',false);}
   else if(closed){g.status='recovering';g.reason='service_closed';save(g);}
   else pauseState(g,g.pendingReason||(combined.aborted?'job_budget_exhausted':e.reason||'execution_failed'));
  }
 }
 function recover(){for(const g of goals.values()){
  if(g.readOnly)continue;
  for(const ledger of [g.ledger,g.preparation]){if(!ledger)continue;for(const r of ledger.reservations||[])if(r.status==='reserved'){ledger.reservedMs=Math.max(0,ledger.reservedMs-r.maxMs);ledger.activeMs+=r.maxMs;r.status='charged_after_restart';}}
  if(reconcileCompletedAdoptionLease(g))continue;
  if(g.adoptionIntent&&g.adoptionIntent.status!=='adopted'){
   const intent=g.adoptionIntent;
   try{resumeAdoption(g,intent);}catch(error){if(g.adoptionIntent?.status!=='unknown')unknownAdoption(g,intent,error);}
   continue;
  }
  const leaseState=leases.snapshot(),prefix='legacy:'+g.id;
  const unsettled=Object.values(leaseState.parents).find(p=>(p.workId===g.executionLeaseWorkId||p.workId===prefix||p.workId.startsWith(prefix+':'))&&(!['completed','stopped'].includes(p.status)||leaseState.writer?.parentId===p.workId));
  const requested=g.requestedStop||(g.status==='stopping'?'stop':g.status==='pausing'?'pause':null);
  if(requested)g.requestedStop=requested;
  if(g.executionUnknown||unsettled||(g.executionLeaseWorkId&&!leaseState.parents[g.executionLeaseWorkId])){
   if(unsettled)g.executionLeaseWorkId=unsettled.workId;
   g.executionUnknown=true;
   leases.restoreUnknown({workId:g.executionLeaseWorkId||prefix,workspaceRoot:g.workspace?.root||cwd});
   pauseState(g,'execution_unknown');continue;
  }
  if(requested==='stop'){g.status='stopped';g.reason='user_stopped';g.needsUser=false;g.requestedStop=null;g.pendingReason=null;save(g);continue;}
  if(requested==='pause'){g.requestedStop=null;pauseState(g,'user_paused',false);continue;}
  if(g.status==='planning'){pauseState(g,'planning_interrupted');continue;}
  if(!['running','queued','recovering','pausing','stopping'].includes(g.status)){save(g);continue;}
  try{
   authorized(project(g.projectId),g);
   if((g.processes||[]).some(p=>!p.closed&&(!Number.isInteger(p.pid)||processAlive(p.pid))))throw fault('无法确认旧执行进程已经退出','process_unverified');
   if(g.checkpointHash&&safeCheckpoint(g)!==g.checkpointHash&&!Object.values(g.stageStates).some(s=>s.status==='running'))throw fault('重启后工作区与检查点不一致','workspace_changed');
   if(g.ledger.callsUsed>=g.budget.maxCalls||remaining(g)<=0)throw fault('剩余预算不足','budget_exhausted');
   const interrupted=g.stages.find(s=>g.stageStates[s.id]?.status==='running');if(interrupted){g.recoveryPending=interrupted.id;g.stageStates[interrupted.id].status='interrupted';}
   g.recoveries||=[];g.recoveries.push({at:timestamp(),fromStatus:g.status});g.status='queued';g.reason=null;save(g);
  }catch(e){pauseState(g,e.reason||'recovery_unverified');}
 }queue();}
 const api={
  list:()=>({projects:registry.projects.map(p=>({...copy(p),status:p.paused?'已暂停接单':'可接收工作',goals:[...goals.values()].filter(g=>g.projectId===p.id).map(g=>({id:g.id,status:g.status,needsUser:g.needsUser}))})),control:{paused:registry.paused},limits:copy(LIMITS),startup:(()=>{try{return getLoginStartup({cwd});}catch{return {supported:process.platform==='win32',enabled:false,reason:'启动配置无法核验'};}})()}),
  listGoals:pid=>{project(pid);return [...goals.values()].filter(g=>g.projectId===pid).map(publicGoal);},getGoal:(pid,id)=>publicGoal(goal(pid,id)),
  getProjectSettings(pid){const p=project(pid);return getSettings(p.configurationRoot||p.root);},
  setProjectSettings(pid,input){const p=project(pid);if(api.projectBusy(pid))throw fault('项目正在执行，先暂停再修改模型配置');if(typeof input.requestId!=='string'||!input.requestId||input.requestId.length>150)throw fault('需要配置请求标识');const key='settings:'+pid+':'+input.requestId,fp=digest(input);if(registry.requests[key]){if(registry.requests[key].fingerprint!==fp)throw fault('请求标识冲突');return api.getProjectSettings(pid);}const {requestId,...settings}=input;const result=saveSettings(p.configurationRoot||p.root,settings);registry.requests[key]={fingerprint:fp};persistRegistry();return result;},
  register(input){if(closed)throw fault('服务已关闭');const requestId=input?.requestId;if(typeof requestId!=='string'||!requestId||requestId.length>150)throw fault('缺少请求标识','invalid_request',400);const fp=digest(input);if(registry.requests[requestId]){const r=registry.requests[requestId];if(r.fingerprint!==fp)throw fault('请求标识冲突');return copy(project(r.projectId));}const root=workspaceProvider.validateProjectRoot(input.root);const normalized=root.toLowerCase();if(registry.projects.some(p=>{const r=p.root.toLowerCase();return normalized===r||normalized.startsWith(r+path.sep)||r.startsWith(normalized+path.sep);}))throw fault('项目路径重复、别名或嵌套，拒绝重复注册','duplicate_project');if(typeof input.name!=='string'||!input.name.trim()||input.name.length>120)throw fault('项目名称不能为空','invalid_request',400);const p={id:crypto.randomUUID(),name:input.name.trim(),root,paused:false,createdAt:timestamp()};p.configurationRoot=path.join(home,p.id,'configuration');const inherited=settingsEnv(fs.existsSync(path.join(root,'.agis','settings.json'))?root:cwd);saveSettings(p.configurationRoot,{baseUrl:inherited.AGIS_HERMES_BASE_URL,model:inherited.AGIS_HERMES_MODEL,apiKey:inherited.AGIS_HERMES_API_KEY});registry.projects.push(p);registry.requests[requestId]={fingerprint:fp,projectId:p.id};persistRegistry();return copy(p);},
  createGoal(pid,input){const p=project(pid);const key=pid+':goal:'+input?.requestId;if(typeof input?.requestId!=='string'||!input.requestId||input.requestId.length>150)throw fault('需要目标创建请求标识','invalid_request',400);const fp=digest(input),old=registry.requests[key];if(old){if(old.fingerprint!==fp)throw fault('请求标识冲突');return publicGoal(goal(pid,old.goalId));}if(typeof input.goal!=='string'||input.goal.trim().length<10||input.goal.length>100000)throw fault('请提供完整目标','invalid_request',400);const adapters=stringList(input.adapters||['claude'],'执行器');if(adapters.some(a=>!['claude','codex','qoder','dsh'].includes(a)))throw fault('目标只能使用已接入的原生执行器','invalid_adapter',400);const permissions=Object.fromEntries(permissionNames.map(k=>[k,input.permissions?.[k]===true]));const id=crypto.randomUUID(),g={id,projectId:pid,revision:1,goal:input.goal.trim(),acceptance:stringList(input.acceptance,'最终验收'),allowedPaths:scopes(input.allowedPaths),adapters,verifierAdapter:input.verifierAdapter||adapters[0],budget:limits(input.budget),permissions,stages:[],stageStates:{},preview:null,policy:policySnapshot(),routingConfig:loadRoutingConfig(cwd),approval:null,approvals:[],extensions:[],preparation:freshLedger(),ledger:freshLedger(),events:[],requests:{},delivery:null,status:'draft',reason:null,needsUser:true,createdAt:timestamp()};if(!adapters.includes(g.verifierAdapter))throw fault('验收器必须在已选执行器中','invalid_adapter',400);workspaceProvider.validateProjectRoot(p.root);g.workspace=workspaceProvider.createWorkspace({sourceRoot:p.root,directory:path.join(workspaceHome,pid,id)});g.checkpointHash=safeCheckpoint(g);goals.set(id,g);save(g);registry.requests[key]={fingerprint:fp,goalId:id};persistRegistry();return publicGoal(g);},
  edit(pid,id,input){
   const g=goal(pid,id);usable(g);const m=memo(g,'edit',input);if(m.existing)return publicGoal(g);revision(g,input);
   if(running.has(id)||controllers.has(id)||g.status==='adopted')throw fault('当前目标不能修改');
   const next=copy(g);
   if(input.goal!==undefined){if(typeof input.goal!=='string'||input.goal.trim().length<10||input.goal.length>100000)throw fault('目标不完整');next.goal=input.goal.trim();}
   if(input.acceptance)next.acceptance=stringList(input.acceptance,'最终验收');
   if(input.allowedPaths)next.allowedPaths=scopes(input.allowedPaths);
   if(input.budget)next.budget=limits(input.budget);
   if(input.adapters){next.adapters=stringList(input.adapters,'执行器');if(next.adapters.some(a=>!['claude','codex','qoder','dsh'].includes(a)))throw fault('使用了未接入执行器','invalid_adapter');if(!next.adapters.includes(next.verifierAdapter))next.verifierAdapter=next.adapters[0];}
   if(input.permissions){if(typeof input.permissions!=='object'||Array.isArray(input.permissions)||Object.entries(input.permissions).some(([k,v])=>!permissionNames.includes(k)||typeof v!=='boolean'))throw fault('权限必须明确为布尔值','invalid_permissions');next.permissions={...next.permissions,...input.permissions};}
   next.stages=[];next.preview=null;if(input.stages)stagePlan(next,{stages:input.stages,preview:input.preview});
   next.revision++;next.approval=null;next.status=next.stages.length?'planned':'draft';next.reason=null;next.needsUser=true;next.delivery=null;next.adoption=null;next.adoptionIntent=null;next.stageStates={};next.checkpointHash=safeCheckpoint(g);next.recoveryPending=null;
   saveRecord(path.join(home,pid,'versions',id+'-'+g.revision+'.json'),{at:timestamp(),contract:contract(g),approval:g.approval,stageStates:g.stageStates,delivery:g.delivery});
   next.requests[m.key]={fingerprint:m.fp,at:timestamp()};goals.set(id,next);save(next);return publicGoal(next);
  },
  async plan(pid,id,input){const g=goal(pid,id);usable(g);const m=memo(g,'plan',input);if(m.existing)return publicGoal(g);revision(g,input);if(running.has(id)||controllers.has(id)||terminals.has(g.status))throw fault('当前目标不能重新规划');g.revision++;g.approval=null;g.delivery=null;g.adoption=null;g.adoptionIntent=null;g.stageStates={};g.preparationAttempts||=[];g.preparationAttempts.push(g.preparation);g.preparation=freshLedger();g.status='planning';g.reason=null;g.needsUser=false;remember(g,m);const controller=new AbortController();controllers.set(id,controller);let finish;const done=new Promise(resolve=>finish=resolve);preparing.set(id,done);try{const result=await context(g,'plan',controller.signal,()=>runPlanner({project:copy(project(pid)),goal:publicGoal(g),signal:controller.signal}));controller.signal.throwIfAborted();stagePlan(g,result);save(g);}catch(e){if(g.executionUnknown){pauseState(g,'execution_unknown');}else if(g.requestedStop==='stop'){g.status='stopped';g.reason='user_stopped';g.needsUser=false;g.requestedStop=null;save(g);}else if(g.requestedStop==='pause'){g.requestedStop=null;pauseState(g,'user_paused',false);}else pauseState(g,e.reason||'planning_failed');}finally{controllers.delete(id);preparing.delete(id);finish();queue();}return publicGoal(g);},
  approve(pid,id,input){const g=goal(pid,id),p=project(pid);usable(g);const m=memo(g,'approve',input);if(m.existing)return publicGoal(g);revision(g,input);if(!g.stages.length||running.has(id)||controllers.has(id)||g.status==='adopted'||g.status==='stopped')throw fault('没有可批准的完整阶段计划');stagePlan(copy(g),{stages:g.stages,preview:g.preview});g.policy=policySnapshot();g.approval={id:crypto.randomUUID(),revision:g.revision,hash:approvalHash(p,g),at:timestamp()};g.approvals.push(copy(g.approval));g.status='approved';g.reason=null;g.needsUser=false;remember(g,m);return publicGoal(g);},
  start(pid,id,input){const g=goal(pid,id),p=project(pid);usable(g);const m=memo(g,'start',input);if(m.existing)return publicGoal(g);authorized(p,g);if(g.status!=='approved')throw fault('目标须先批准且未执行');g.status='queued';g.reason=null;remember(g,m);queue();return publicGoal(g);},
  pause(pid,id,input){const g=goal(pid,id);usable(g);const m=memo(g,'pause',input);if(m.existing)return publicGoal(g);if(terminals.has(g.status))throw fault('目标已经结束');g.requestedStop='pause';g.status=controllers.has(id)?'pausing':'paused';g.reason='user_paused';g.needsUser=false;if(!controllers.has(id))g.requestedStop=null;try{remember(g,m);}finally{controllers.get(id)?.abort(fault('用户暂停','user_paused'));}return publicGoal(g);},
  stop(pid,id,input){const g=goal(pid,id);usable(g,{allowUnknown:true});const m=memo(g,'stop',input);if(m.existing){controllers.get(id)?.abort(fault('用户停止','user_stopped'));return publicGoal(g);}if(g.status==='adopted')throw fault('已采用目标不能停止');g.requestedStop=controllers.has(id)||g.executionUnknown?'stop':null;g.status=controllers.has(id)?'stopping':g.executionUnknown?'paused':'stopped';g.reason=g.executionUnknown?'execution_unknown':'user_stopped';g.needsUser=g.executionUnknown===true;try{remember(g,m);}finally{controllers.get(id)?.abort(fault('用户停止','user_stopped'));}return publicGoal(g);},
  resume(pid,id,input){const g=goal(pid,id);usable(g);const m=memo(g,'resume',input);if(m.existing)return publicGoal(g);authorized(project(pid),g);if(g.status!=='paused'||controllers.has(id)||running.has(id))throw fault('当前目标不能继续');if(['auth','balance','scope_violation','final_verification_failed','stage_verification_failed','process_unverified','interrupted_stage'].includes(g.reason))throw fault('先核查失败、反馈修改或重新批准，不直接重跑','review_required');if(g.ledger.callsUsed>=g.budget.maxCalls||remaining(g)<=0)throw fault('需要先追加预算','budget_exhausted');if((g.processes||[]).some(p=>!p.closed&&(!Number.isInteger(p.pid)||processAlive(p.pid))))throw fault('旧执行进程仍未确认退出','process_unverified');const interrupted=g.stages.find(s=>g.stageStates[s.id]?.status==='running');if(interrupted){const prior=g.stageStates[interrupted.id];if(prior.runId||safeCheckpoint(g)!==g.checkpointHash){g.recoveryPending=interrupted.id;prior.status='interrupted';}else prior.status='pending';}else if(g.checkpointHash&&safeCheckpoint(g)!==g.checkpointHash)throw fault('工作区已变化，先反馈核查','workspace_changed');g.status='queued';g.reason=null;g.needsUser=false;remember(g,m);queue();return publicGoal(g);},
  extend(pid,id,input){const g=goal(pid,id);usable(g);const m=memo(g,'extend',input);if(m.existing)return publicGoal(g);revision(g,input);if(running.has(id)||controllers.has(id)||!g.approval)throw fault('请暂停并确认原批准后追加预算');authorized(project(pid),g);const budget=limits({maxCalls:input.maxCalls??g.budget.maxCalls,maxActiveMs:input.maxActiveMs??g.budget.maxActiveMs});if(budget.maxCalls<g.budget.maxCalls||budget.maxActiveMs<g.budget.maxActiveMs||JSON.stringify(budget)===JSON.stringify(g.budget))throw fault('续批须增加累计预算，不重置用量');g.extensions.push({at:timestamp(),before:copy(g.budget),after:budget,requestId:input.requestId});g.budget=budget;g.approval={...g.approval,id:crypto.randomUUID(),hash:approvalHash(project(pid),g),at:timestamp()};g.approvals.push(copy(g.approval));remember(g,m);return publicGoal(g);},
  delivery(pid,id){const g=goal(pid,id);usable(g);if(!g.delivery)throw fault('尚无独立验收通过的交付');const d=changedWorkspace(g);return {goal:publicGoal(g),...d};},
  async preview(pid,id,input){const g=goal(pid,id);usable(g);const m=memo(g,'preview',input);revision(g,input);if(!g.delivery||!g.preview)throw fault('尚无可运行交付入口');if(changedWorkspace(g).hash!==g.delivery.hash)throw fault('工作区交付已变化，需重新验收','delivery_changed');const preview=await previewManager.start({key:pid+':'+id,cwd:g.workspace.root,command:process.execPath,args:[g.preview.entry,...g.preview.args]});remember(g,m);g.delivery.runningPreview=preview;save(g);return {goal:publicGoal(g),preview};},
  adopt(pid,id,input){const g=goal(pid,id);usable(g,{allowAdoptionPending:true});const m=memo(g,'adopt',input);if(m.existing)return {goal:publicGoal(g),adoption:g.adoption};revision(g,input);if(g.status==='adopted')throw fault('目标已经采用');if(g.status!=='delivered')throw fault('需确认当前已验收交付版本','stale_delivery');
   const {binding,intent,reused}=adoptionInput(g,input,m);if(!reused)authorized(project(pid),g);if(changedWorkspace(g).hash!==binding.deliveryHash)throw fault('工作区交付在验收后发生变化，需重新验收','delivery_changed');
   const adoption=resumeAdoption(g,intent);return {goal:publicGoal(g),adoption};
  },
  control:()=>({paused:registry.paused}),
  setStartup({enabled,requestId}){if(typeof enabled!=='boolean'||typeof requestId!=='string'||!requestId||requestId.length>150)throw fault('登录启动配置参数无效','invalid_request',400);const key='startup:'+requestId,fp=digest({enabled});if(registry.requests[key]){if(registry.requests[key].fingerprint!==fp)throw fault('请求标识冲突');return getLoginStartup({cwd});}const result=setLoginStartup({cwd,enabled});registry.requests[key]={fingerprint:fp};persistRegistry();return result;},
  createRehearsal(input){if(typeof input?.requestId!=='string'||!input.requestId||input.requestId.length>150)throw fault('缺少演练请求标识','invalid_request',400);const key='rehearsal:'+input.requestId;if(registry.requests[key])return registry.requests[key].projectIds.map(id=>copy(project(id)));const specs=createRehearsalProjects({controlRoot:cwd,requestId:input.requestId}),created=[];for(const spec of specs){const p=api.register({...spec,requestId:key+':'+spec.rehearsal.kind});const actual=project(p.id);actual.rehearsal=spec.rehearsal;created.push(copy(actual));}registry.requests[key]={projectIds:created.map(p=>p.id)};persistRegistry();return created;},
  setControl({paused,requestId}){if(typeof paused!=='boolean'||typeof requestId!=='string'||!requestId||requestId.length>150)throw fault('需要明确暂停状态和请求标识','invalid_request',400);const key='control:'+requestId,fp=digest({paused});if(registry.requests[key]){if(registry.requests[key].fingerprint!==fp)throw fault('请求标识冲突');return api.control();}registry.paused=paused;registry.requests[key]={fingerprint:fp};persistRegistry();if(!paused)queue();return api.control();},
  setProjectControl(pid,{paused,requestId}){const p=project(pid);if(typeof paused!=='boolean'||typeof requestId!=='string'||!requestId||requestId.length>150)throw fault('项目暂停参数无效','invalid_request',400);const key='project-control:'+pid+':'+requestId,fp=digest({paused});if(registry.requests[key]){if(registry.requests[key].fingerprint!==fp)throw fault('请求标识冲突');return copy(p);}p.paused=paused;registry.requests[key]={fingerprint:fp};persistRegistry();if(!paused)queue();return copy(p);},
  invokeLegacy:(meta,work)=>limiter.run({signal:meta.signal},()=>work({signal:meta.signal,timeoutMs:meta.timeoutMs})),
  projectBusy:pid=>[...controllers.keys()].some(id=>goals.get(id)?.projectId===pid),
  notifyIdle:queue,
  close(){if(closePromise)return closePromise;closed=true;clearInterval(wakeTimer);for(const c of controllers.values())c.abort(fault('服务正在关闭','service_closed'));closePromise=(async()=>{await Promise.allSettled([...running.values(),...preparing.values()]);await previewManager.close();limiter.close();if(!executionLeases)leases.close();try{if(readRecord(lockFile)?.owner===owner)fs.unlinkSync(lockFile);}catch{}})();return closePromise;},
 };
 const wakeTimer=setInterval(()=>{if([...goals.values()].some(g=>g.status==='queued'))queue();},500);wakeTimer.unref?.();if(autoRecover)recover();return api;
}
