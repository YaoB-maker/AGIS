import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
import {createChat,mainAgentInfo} from './web/chat.mjs';import {writeJson} from './store.mjs';
import {resolveUploads} from './uploads.mjs';
import {prepareRetry} from './main-agent.mjs';
import {policySnapshot,nativePolicySnapshot,classifyFailure} from './policy.mjs';
import {createLearningQueue} from './background-learning.mjs';
import {getExecutionLeases} from './execution-leases.mjs';
import {workspaceState} from './chat-workspace.mjs';
import {workspaceDispatchAuthorization} from './workspace-dispatch-settings.mjs';
import {withWorkRelayBudget,inheritedRelayBudget} from './work-relay-budget.mjs';
import {inspectNativeExecution,stopNativeExecution} from './native-recovery.mjs';
import {unlinked} from './project-store.mjs';
export function createJobs({cwd=process.cwd(),createAgent=createChat,inspectNative=inspectNativeExecution,stopNative=stopNativeExecution,nativeDispatchHost=null,budgetMs=createAgent===createChat&&mainAgentInfo().id==='hermes'?null:policySnapshot().limits.jobBudgetMs}={}){
 if(budgetMs!==null&&(!Number.isFinite(budgetMs)||budgetMs<=0||budgetMs>policySnapshot().limits.jobBudgetMs))throw new Error('budgetMs 必须为不超过整项工作预算的正数，或 null 表示无外层时限');

 const lockFile=path.join(cwd,'.agis','workspace.lock');fs.mkdirSync(path.dirname(lockFile),{recursive:true});const owner=crypto.randomUUID();
 try{fs.writeFileSync(lockFile,JSON.stringify({pid:process.pid,owner}),{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;let lock;try{lock=JSON.parse(fs.readFileSync(lockFile,'utf8'));}catch{throw new Error('项目锁损坏，请确认没有运行中的 AGIS 后处理');}let alive=true;try{process.kill(lock.pid,0);}catch(err){if(err.code==='ESRCH')alive=false;}if(alive)throw new Error('同一项目已有 AGIS 服务运行，请使用原来的窗口');fs.unlinkSync(lockFile);fs.writeFileSync(lockFile,JSON.stringify({pid:process.pid,owner}),{flag:'wx'});}
  let closeRequested=false,closePromise=null,executionLeases;
  const releaseLock=()=>{try{if(JSON.parse(fs.readFileSync(lockFile,"utf8")).owner===owner)fs.unlinkSync(lockFile);}catch{}executionLeases?.close();executionLeases=null;};
 try{
  executionLeases=getExecutionLeases(cwd);
 const legacyFile=path.join(cwd,'.agis','conversation-legacy.json');if(!fs.existsSync(legacyFile)){let legacy=[];try{legacy=JSON.parse(fs.readFileSync(path.join(cwd,'.agis','main-history.json'),'utf8'));}catch{}writeJson(legacyFile,legacy);}
  const dir=path.join(cwd,'.agis','jobs');fs.mkdirSync(dir,{recursive:true});const records=new Map(),controllers=new Map(),promises=new Map(),parentLeases=new Map(),nativeContexts=new Map(),reconciling=new Map(),nativeStops=new Map();let active=null;let amending=null;let maintenance=false;const amendments=new Map();
 const nativeDir=path.join(cwd,'.agis','native-hermes','contexts');
 const saveNative=context=>writeJson(unlinked(path.join(nativeDir,context.jobId+'.json')),context);
 function loadNative(j){try{const context=JSON.parse(fs.readFileSync(path.join(nativeDir,j.id+'.json'),'utf8'));if(context.version===1&&context.jobId===j.id&&context.requestId===j.requestId&&typeof context.workspaceRoot==='string'&&(context.selectedWorkspaceRoot===null||typeof context.selectedWorkspaceRoot==='string')){nativeContexts.set(j.id,context);return context;}}catch{}return null;}
 const controlFile=path.join(cwd,'.agis','control.json');
 let paused=false;
 if(fs.existsSync(controlFile)){
  const state=JSON.parse(fs.readFileSync(controlFile,'utf8'));
  if(typeof state?.paused!=='boolean')throw new Error('暂停接单配置损坏');
  paused=state.paused;
 }else writeJson(controlFile,{paused});
 const save=j=>writeJson(path.join(dir,j.id+'.json'),j);
 const learning=createLearningQueue({cwd,event});
 for(const file of fs.readdirSync(dir).filter(f=>f.endsWith('.json'))){
  let j;try{
   j=JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));
   if(!j||typeof j.id!=='string'||! /^[a-zA-Z0-9_-]{1,150}$/.test(j.id)||j.id!==file.slice(0,-5)||!Array.isArray(j.events)||typeof j.status!=='string')throw Error('Invalid job record');
  }catch{
   const id='corrupt-'+crypto.createHash('sha256').update(file).digest('hex').slice(0,24);
   executionLeases.restoreUnknown({workId:id,workspaceRoot:cwd,reason:'corrupt_job'});
   records.set(id,{id,status:'interrupted',phase:'interrupted',reason:'corrupt_job',needsUser:true,readOnly:true,message:'工作记录损坏，保留原文件供核查',recordFile:file,startedAt:new Date(fs.statSync(path.join(dir,file)).mtimeMs).toISOString(),events:[]});continue;
  }
  if(typeof j.startedAt!=='string')j.startedAt=new Date(fs.statSync(path.join(dir,file)).mtimeMs).toISOString();
  const context=loadNative(j),workspaceRoot=context?.workspaceRoot||cwd,kind=j.deadline===null?'native_job':'legacy_job';
  const leaseState=executionLeases.snapshot(),parent=leaseState.parents[j.id];
  const unsettled=parent&&!['completed','stopped'].includes(parent.status)||leaseState.writer?.parentId===j.id;
  if(!['succeeded','failed','cancelled','interrupted'].includes(j.status)||unsettled){
   executionLeases.restoreUnknown({workId:j.id,workspaceRoot,kind});j.recoveryFromStatus=j.status;j.status='interrupted';j.phase='interrupted';j.reason='restart_unreconciled';j.needsUser=true;j.externalExecutionStatus='unknown';j.finishedAt=new Date().toISOString();save(j);
  }else if(j.externalExecutionStatus==='unknown'||j.reason==='native_stop_unconfirmed')executionLeases.restoreUnknown({workId:j.id,workspaceRoot,kind});
  records.set(j.id,j);
 }
 for(const job of records.values())if(!job.readOnly)learning.recover(job);
 // 旧运行没有执行进程，不能继续显示运行中。
 const runsDir=path.join(cwd,'runs');if(fs.existsSync(runsDir))for(const id of fs.readdirSync(runsDir)){try{const file=unlinked(path.join(runsDir,id,'meta.json'));const m=JSON.parse(fs.readFileSync(file,'utf8'));if(!m.finishedAt){writeJson(file,{...m,status:'interrupted',finishedAt:new Date().toISOString()});}}catch{}}
 function event(j,e){
  if(e.type==='learning'){const {type,...state}=e;j.learning=state;}
  if(e.type==='progress')j.progress={...e,updatedAt:new Date().toISOString()};
  if(e.type==='phase'){
   const now=Date.now();j.timings ||= {};
   if(j.phase!==e.phase && j.timings[j.phase]?.startedAt) {
    const previous=j.timings[j.phase];previous.durationMs=(previous.durationMs||0)+now-Date.parse(previous.startedAt);previous.finishedAt=new Date(now).toISOString();delete previous.startedAt;
   }
   if(!j.timings[e.phase]?.startedAt)j.timings[e.phase]={...j.timings[e.phase],startedAt:new Date(now).toISOString()};
   e={...e,needsUser:e.needsUser===true,reason:e.reason??null};
   j.phase=e.phase;j.needsUser=e.needsUser;
  }
  j.events.push({...e,eventId:j.events.length+1,time:new Date().toISOString()});
  if(e.runId)j.runId=e.runId;
  if(e.type==='attachments'){j.attachments=resolveUploads(cwd,e.attachments.map(a=>a.id),e.attachments).map(({textExcerpt,...meta})=>meta);}
  if(e.type==='error'){
   j.error=e.text;
   j.failure=e.category?{category:e.category,retryable:e.retryable===true}:classifyFailure(e);
  }
  if(e.type==='done'&&e.success===false)j.error='存在未通过验收的任务';
  save(j);
 }
 function applyNativeInspection(j,context,proof){
   if(closeRequested||!executionLeases)return j;
   const expected=executionLeases.snapshot().parents[j.id];
   let valid=false;try{valid=expected?.generation===context.parentGeneration&&proof?.ok===true&&proof.source==='native_gateway_inspection'&&proof.controllerWorkId===j.id&&proof.status==='terminal'&&typeof proof.outcome==='string'&&proof.outcome&&typeof proof.admissionId==='string'&&proof.admissionId&&proof.sessionId===context.nativeSession?.sessionId&&typeof proof.workspaceRoot==='string'&&fs.realpathSync(proof.workspaceRoot)===fs.realpathSync(context.workspaceRoot);}catch{}
   if(!valid){j.recovery={status:'unknown',reason:'native_terminal_unconfirmed',checkedAt:new Date().toISOString()};save(j);return j;}
   // Persist the observation before releasing admission. It is a lifecycle receipt,
   // never independent business acceptance, and never clears a child writer.
   j.recovery={status:'terminal',outcome:proof.outcome,checkedAt:new Date().toISOString()};save(j);
   try{executionLeases.reconcileNativeParent({workId:j.id,generation:expected?.generation,proof});}catch(error){if(error.code!=='execution_unknown')throw error;j.recovery.reason='child_execution_unconfirmed';save(j);return j;}
   j.externalExecutionStatus='terminal';j.reason='native_reconciled';j.needsUser=false;save(j);return j;
 }
 function requestAbort(j,controller,reason){
  if(controller.signal.aborted)return;
  j.reason=reason;
  // 停止信号不是停止完成；清理期间仍占用工作槽位与项目锁。
  try{event(j,{type:'phase',phase:'stopping',needsUser:false,reason});}
  finally{try{executionLeases.stopParent(parentLeases.get(j.id),reason);}
   finally{controller.abort(new Error(reason));}}
 }
 const api={
 close(){
  if(closePromise)return closePromise;
  closeRequested=true;const cleanup=learning.cancelAll('service_closed');
  const ownBusy=executionLeases&&[...parentLeases.keys()].some(id=>!['completed','stopped','execution_unknown'].includes(executionLeases.snapshot().parents[id]?.status));
  if(!active&&!maintenance&&!learning.busy()&&!ownBusy&&!reconciling.size&&!nativeStops.size){releaseLock();return closePromise=Promise.resolve(cleanup);}
  let failure;
  for(const [id,parent] of parentLeases){try{executionLeases?.stopParent(parent,'service_closed');}catch(error){failure ||= error;}finally{controllers.get(id)?.abort(new Error('service_closed'));}}
  closePromise=(async()=>{
   await Promise.allSettled([...promises.values(),...reconciling.values(),...nativeStops.values()]);await cleanup;
   if(executionLeases)await Promise.all([...parentLeases.values()].map(parent=>executionLeases.waitParent(parent)));
   while(maintenance)await new Promise(resolve=>setTimeout(resolve,10));
   releaseLock();if(failure)throw failure;
  })();return closePromise;
 },
 backgroundBusy:()=>learning.busy(),
  isBusy:()=>Boolean(active||amending||maintenance||learning.busy()||executionLeases?.busy()),
  parentLease:id=>parentLeases.get(id),
 cancelBackground:reason=>learning.cancelAll(reason),
 async withMaintenance(work){
  if(closeRequested||active||amending||maintenance||executionLeases.busy())throw Object.assign(new Error('当前有工作、待发纠正或恢复操作，请稍后恢复经验'),{statusCode:409});
  maintenance=true;
  try{await learning.cancelAll('experience_restore');return await work();}
  finally{maintenance=false;}
 },
 control(){return {paused};},
 setPaused(value){
  if(closeRequested)throw new Error('服务已关闭');
  if(typeof value!=='boolean')throw new Error('paused 必须为布尔值');
  writeJson(controlFile,{paused:value});paused=value;return api.control();
 },
 submit({message,requestId,retryRunId,sourceJobId,attachments=[]},{displayMessage}={}){
  if(closeRequested)throw new Error('服务已关闭');
  if(typeof message!=='string'||message.length>100000)throw new Error('消息最多 100000 字符，请缩短后提交');
  if(typeof requestId!=='string'||!requestId||requestId.length>150)throw new Error('请求标识无效');
  if(retryRunId){const originalInputs=prepareRetry(cwd,retryRunId).attachments||[];if(attachments.length&&JSON.stringify(attachments)!==JSON.stringify(originalInputs))throw new Error('继续任务不能替换原附件');attachments=originalInputs;}
  const old=[...records.values()].find(j=>j.requestId===requestId);
  if(old){if(JSON.stringify((old.attachments||[]).map(a=>a.id))!==JSON.stringify(attachments))throw new Error('请求标识已用于不同附件');if(old.message!==message||old.retryRunId!==retryRunId||old.sourceJobId!==sourceJobId)throw new Error('请求标识已用于其他工作');return old;}
  if(maintenance)throw new Error('经验正在恢复或维护，请稍后提交工作');
  if(amending&&amending.requestId!==requestId)throw new Error('正在纠正原任务，请等待完成');
  if(sourceJobId&&!records.has(sourceJobId))throw new Error('原工作不存在');
  if(paused)throw new Error('已暂停接单，请恢复后提交新工作');
  if(active||reconciling.size||nativeStops.size)throw new Error('当前工作仍在执行或核对原回合');
  if(!message.trim())throw new Error('消息不能为空');
  const pinnedInputs=retryRunId?prepareRetry(cwd,retryRunId).attachmentSnapshot||[]:[];
  const inputs=resolveUploads(cwd,attachments,pinnedInputs).map(({textExcerpt,...meta})=>meta);
  const started=Date.now();
  const cleanup=learning.cancelAll('foreground_started');
  const j={id:crypto.randomUUID(),requestId,message,displayMessage,retryRunId,sourceJobId,attachments:inputs,status:'running',phase:'planning',needsUser:false,reason:null,
   policy:budgetMs===null?nativePolicySnapshot():policySnapshot(),startedAt:new Date(started).toISOString(),deadline:budgetMs===null?null:new Date(started+budgetMs).toISOString(),events:[]};
  const selectedWorkspace=budgetMs===null?workspaceState(cwd,{verifySelected:true}).selectedPath:null;
  // 授权在工作开始时冻结；读取失败按未授权处理，不放大派发范围。
  const dispatchAuthorization=selectedWorkspace?workspaceDispatchAuthorization(cwd,selectedWorkspace):null;
  if(dispatchAuthorization)j.dispatchAuthorization=dispatchAuthorization;
  const controller=new AbortController();
  const parentLease=executionLeases.openParent({workId:j.id,workspaceRoot:budgetMs===null?(selectedWorkspace||cwd):cwd,exclusive:true,kind:budgetMs===null?'native_job':'legacy_job',signal:controller.signal});
  parentLeases.set(j.id,parentLease);
  // 先落盘再派发，创建失败不占用内存中的工作槽位。
  try{if(budgetMs===null){const context={version:1,jobId:j.id,requestId:j.requestId,selectedWorkspaceRoot:selectedWorkspace,workspaceRoot:selectedWorkspace||cwd,parentGeneration:parentLease.generation,...(dispatchAuthorization?{dispatchAuthorization}:{})};saveNative(context);nativeContexts.set(j.id,context);j.nativeMode=true;}event(j,{type:'phase',phase:'planning',needsUser:false,reason:null});}catch(error){executionLeases.finishParent(parentLease);throw error;}
  records.set(j.id,j);active=j.id;controllers.set(j.id,controller);
  const abort=reason=>requestAbort(j,controller,reason);
  const expired=()=>j.deadline!==null&&Date.now()>=Date.parse(j.deadline);
  const timer=j.deadline===null?null:setTimeout(()=>abort('budget_exceeded'),Math.max(0,Date.parse(j.deadline)-Date.now()));
  const emit=e=>{
   if(j.finishedAt||controller.signal.aborted)return;
   if(expired()){abort('budget_exceeded');return;}
   event(j,e);
  };
  let writerLease;
  const execution=Promise.resolve().then(async()=>{
   await cleanup;
   controller.signal.throwIfAborted();
   if(budgetMs!==null)writerLease=await executionLeases.acquireWriter(parentLease,{workId:'job:'+j.id,signal:controller.signal});
   const agent=createAgent({cwd});
   j.relayLedger ||= retryRunId?inheritedRelayBudget(cwd,retryRunId):sourceJobId?structuredClone(records.get(sourceJobId).relayLedger||{}):{};
   const onNativeSession=raw=>{
    const context=nativeContexts.get(j.id);if(!context||typeof raw?.sessionId!=='string'||!raw.sessionId||typeof raw.cwd!=='string')throw Object.assign(Error('原生会话缺少可信目录绑定'),{executionUnknown:true});
    const actual=fs.realpathSync.native(raw.cwd);if(!fs.statSync(actual).isDirectory())throw Object.assign(Error('原生工作目录不可用'),{executionUnknown:true});
    const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
    if(context.selectedWorkspaceRoot!==null&&!same(actual,fs.realpathSync.native(context.selectedWorkspaceRoot))||context.nativeSession?.sessionId&&context.nativeSession.sessionId!==raw.sessionId)throw Object.assign(Error('原生会话与冻结目录不一致'),{executionUnknown:true});
    executionLeases.bindWorkspace(parentLease,actual);
    const nativeSession={sessionId:raw.sessionId,taskId:raw.taskId,sessionKey:raw.sessionKey,workspaceRoot:actual,profile:raw.profile};
    const next={...context,workspaceRoot:actual,nativeSession};saveNative(next);nativeContexts.set(j.id,next);
    if(nativeDispatchHost){
      const receipt=nativeDispatchHost.prepare({job:j,nativeSession,parentLease,parentSignal:controller.signal});
      if(receipt?.admissionHandshake!==true)throw Object.assign(Error('原生工具 admission 握手未建立'),{executionUnknown:true});
      return receipt;
    }
   };
   const onNativeAdmission=proof=>{
     const context=nativeContexts.get(j.id);
     if(!nativeDispatchHost||!context?.nativeSession)throw Object.assign(Error('原生工具 admission 没有主机绑定'),{executionUnknown:true});
     return nativeDispatchHost.authorize({jobId:j.id,proof});
   };
   return withWorkRelayBudget({ledger:j.relayLedger,persist:()=>save(j)},()=>agent.handle(j.message,emit,{signal:controller.signal,jobId:j.id,parentLease,nativeWorkspacePath:budgetMs===null?selectedWorkspace:undefined,onNativeSession,onNativeAdmission,nativeBindingHandshake:Boolean(nativeDispatchHost),requestId:j.requestId,retryRunId,sourceJobId,policy:j.policy,deadline:j.deadline,attachments:j.attachments}));
  });
  // 适配器收到 signal 后负责终止进程树；必须等待实际清理结束，才能允许新工作。
  const done=(async()=>{
   let followup;
   try{
    followup=await execution;
    if(expired())abort('budget_exceeded');
    if(controller.signal.aborted)throw controller.signal.reason;
    j.status=j.error?'failed':'succeeded';
   }catch(error){
    if(expired())abort('budget_exceeded');
    if(error?.stopUnconfirmed===true||error?.executionUnknown===true){
     j.status='interrupted';j.reason='native_stop_unconfirmed';j.externalExecutionStatus='unknown';event(j,{type:'error',text:'无法确认 Hermes 回合停止，请到 Hermes 中核查。'});
    }else if(controller.signal.aborted){
     j.status=j.reason==='budget_exceeded'?'failed':'cancelled';
     if(j.reason==='budget_exceeded')event(j,{type:'error',text:'整项工作超时，已停止执行',reason:j.reason});
    }else{
     j.status='failed';event(j,{type:'error',text:String(error?.message||error),...classifyFailure(error)});
    }
   }finally{
    clearTimeout(timer);
     if(nativeDispatchHost){
       try{nativeDispatchHost.revokeController(j.id);}
       catch{
         if(j.status==='succeeded')j.status='failed';
         j.error='关闭原生工具连接失败';
         j.failure={category:'native_tool_cleanup',retryable:false};
         j.reason='native_tool_cleanup_failed';
       }
     }
    if(writerLease)executionLeases.settleWriter(writerLease,{confirmed:j.externalExecutionStatus!=='unknown'});
    if(j.externalExecutionStatus==='unknown')executionLeases.markUnknown(parentLease,'native_stop_unconfirmed');
    executionLeases.finishParent(parentLease);
    if(j.status==='failed'&&!controller.signal.aborted)j.reason=j.failure?.category||'unknown';
    const needsUser=j.reason==='native_stop_unconfirmed'||(j.status==='failed'&&['balance','auth'].includes(j.reason));
    event(j,{type:'phase',phase:j.status,needsUser,reason:j.reason});
    j.finishedAt=new Date().toISOString();
    event(j,{type:'job_end',status:j.status,reason:j.reason});
    controllers.delete(j.id);promises.delete(j.id);active=null;
    if(followup?.learning && !controller.signal.aborted) {
     if(closeRequested)event(j,{type:'learning',status:'cancelled',saved:false,reason:'service_closed'});
     else learning.start(j,followup.learning);
    }

   }
  })();
  promises.set(j.id,done);return j;
 },
 async reconcile(id){
  if(closeRequested)throw Error('服务已关闭');
  const j=records.get(id);if(!j||j.readOnly)throw Error('工作原始记录无法核验');
  if(reconciling.has(id))return reconciling.get(id);
  if(j.externalExecutionStatus!=='unknown')return j;
  const context=nativeContexts.get(id);
  if(j.deadline!==null||!context){j.recovery={status:'unknown',reason:'missing_frozen_native_context'};save(j);return j;}
  const promise=(async()=>{
   let proof;try{proof=await inspectNative({cwd,job:{...j,...context,id:j.id}});}catch{proof=null;}
   if(closeRequested)return j;
   return applyNativeInspection(j,context,proof);
  })().finally(()=>reconciling.delete(id));reconciling.set(id,promise);return promise;
 },
 get:id=>records.get(id),nativeContext:id=>nativeContexts.get(id),events:(id,after=0)=>(records.get(id)?.events||[]).filter(e=>e.eventId>after),list:()=>[...records.values()].sort((a,b)=>a.startedAt.localeCompare(b.startedAt)),active:()=>active,
 async amend(id,{message,requestId}={}){
  const source=records.get(id);if(!source)throw new Error('原工作不存在');if(source.readOnly||typeof source.message!=='string')throw new Error('原始契约无法核验，不能继续原工作');
  if(typeof message!=='string'||!message.trim()||message.length>30000||typeof requestId!=='string'||!requestId||requestId.length>150)throw new Error('纠正要求或请求标识无效');
  const originalContract=source.retryRunId?prepareRetry(cwd,source.retryRunId,source.policy||policySnapshot()):null;
  const context='原目标与此前要求：\n'+source.message+(originalContract?'\n原继续运行：'+source.retryRunId+'\n原契约：'+JSON.stringify(originalContract):'')+'\n\n原工作记录：'+source.id+'；原运行：'+(source.runId||'未记录运行标识')+'。先核查当前文件，已经发生的改动不会自动回滚。\n\n用户确认的新补充或纠正：\n'+message+'\n\n请根据以上完整要求重新制定契约并独立验收。不得声称旧验收覆盖新要求；范围变化建立新授权。';
  if(context.length>100000)throw new Error('关联上下文过长，请明确完整目标创建新工作');
  const existing=[...records.values()].find(j=>j.requestId===requestId);
  if(existing){if(existing.sourceJobId!==id||existing.message!==context)throw new Error('请求标识已用于其他工作');return existing;}
  if(amendments.has(requestId)){const entry=amendments.get(requestId);if(entry.id!==id||entry.message!==message)throw new Error('请求标识冲突');return entry.promise;}
  if(closeRequested||paused||maintenance||amending||(active&&active!==id))throw new Error('当前不能纠正此工作，请恢复接单或等待当前工作结束');
  const file=path.join(cwd,'.agis','amendments',crypto.createHash('sha256').update(requestId).digest('hex')+'.json');
  let saved;if(fs.existsSync(file)){saved=JSON.parse(fs.readFileSync(file,'utf8'));if(saved.sourceJobId!==id||saved.message!==message)throw new Error('请求标识冲突');if(saved.cancelled||(saved.sourceStopSequence||0)!==(source.explicitStopSequence||0))throw new Error('纠正请求已取消或撤销，请创建新请求');}
  const request={...saved,sourceJobId:id,sourceStopSequence:source.explicitStopSequence||0,message,requestId,status:'pending',createdAt:saved?.createdAt||new Date().toISOString()};writeJson(file,request);amending=request;
  const promise=(async()=>{try{await api.stop(id,{amendment:true});if(request.cancelled)throw new Error('纠正请求已取消');const job=api.submit({message:context,requestId,sourceJobId:id,attachments:(source.attachments||[]).map(a=>a.id)},{displayMessage:message});request.status='submitted';request.jobId=job.id;writeJson(file,request);return job;}finally{amending=null;amendments.delete(requestId);}})();
  amendments.set(requestId,{id,message,promise});return promise;
 },
 async stop(id,{amendment=false}={}){
  let persistenceFailure;
  const source=records.get(id);
  if(source?.readOnly)return source;
  if(!amendment){
   if(amending?.sourceJobId===id)amending.cancelled=true;
   if(source){source.explicitStopSequence=(Number.isSafeInteger(source.explicitStopSequence)?source.explicitStopSequence:0)+1;try{save(source);}catch(error){persistenceFailure=error;}}
  }
  try{
   if(!amendment){
    const pendingDir=path.join(cwd,'.agis','amendments');
    if(fs.existsSync(pendingDir))for(const entry of fs.readdirSync(pendingDir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n))){
     const file=path.join(pendingDir,entry);let pending;try{pending=JSON.parse(fs.readFileSync(file,'utf8'));}catch{continue;}
     if(pending.sourceJobId===id&&pending.status==='pending')writeJson(file,{...pending,cancelled:true});
    }
    if(amending?.sourceJobId===id){amending.cancelled=true;writeJson(path.join(cwd,'.agis','amendments',crypto.createHash('sha256').update(amending.requestId).digest('hex')+'.json'),amending);}
   }
  }catch(error){persistenceFailure=error;}
  const parent=parentLeases.get(id),controller=controllers.get(id);
  try{if(parent&&executionLeases)executionLeases.stopParent(parent,'user_cancelled');}catch(error){persistenceFailure ||= error;}
  finally{if(controller&&!controller.signal.aborted)try{const j=records.get(id);requestAbort(j,controller,j.deadline!==null&&Date.now()>=Date.parse(j.deadline)?'budget_exceeded':'user_cancelled');}catch(error){persistenceFailure ||= error;}}
  if(controller)await promises.get(id);
  await learning.cancel(id,'user_cancelled');
  if(parent&&executionLeases){
   const settled=await executionLeases.waitParent(parent);
   if(settled.status==='execution_unknown'){const j=records.get(id);j.externalExecutionStatus='unknown';j.reason=j.reason==='native_stop_unconfirmed'?j.reason:'child_execution_unknown';event(j,{type:'phase',phase:'interrupted',needsUser:true,reason:j.reason});}
  }
  if(!controller&&source?.deadline===null&&source.externalExecutionStatus==='unknown'){
   const context=nativeContexts.get(id);
   if(context){
    if(!nativeStops.has(id)){
     const stopping=(async()=>{let proof;try{proof=await stopNative({cwd,job:{...source,...context,id:source.id}});}catch{proof=null;}return applyNativeInspection(source,context,proof);})().finally(()=>nativeStops.delete(id));nativeStops.set(id,stopping);
    }
    await nativeStops.get(id);
   }
  }
  if(persistenceFailure)throw persistenceFailure;
  return records.get(id);
 },
 };return api;
 }catch(error){releaseLock();throw error;}
}
