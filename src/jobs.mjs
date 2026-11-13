import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
import {createChat,mainAgentInfo} from './web/chat.mjs';import {writeJson} from './store.mjs';
import {resolveUploads} from './uploads.mjs';
import {prepareRetry} from './main-agent.mjs';
import {policySnapshot,nativePolicySnapshot,classifyFailure} from './policy.mjs';
import {createLearningQueue} from './background-learning.mjs';
import {createExecutionLeases} from './execution-leases.mjs';
import {reconcileNativeWork as inspectFrozenNativeWork} from './native-tool-runtime.mjs';
export function createJobs({cwd=process.cwd(),createAgent=createChat,leases=createExecutionLeases({cwd}),leaseMode='write',budgetMs=createAgent===createChat&&mainAgentInfo().id==='hermes'?null:policySnapshot().limits.jobBudgetMs}={}){
 if(budgetMs!==null&&(!Number.isFinite(budgetMs)||budgetMs<=0||budgetMs>policySnapshot().limits.jobBudgetMs))throw new Error('budgetMs 必须为不超过整项工作预算的正数，或 null 表示无外层时限');

 const lockFile=path.join(cwd,'.agis','workspace.lock');fs.mkdirSync(path.dirname(lockFile),{recursive:true});const owner=crypto.randomUUID();
 try{fs.writeFileSync(lockFile,JSON.stringify({pid:process.pid,owner}),{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;let lock;try{lock=JSON.parse(fs.readFileSync(lockFile,'utf8'));}catch{throw new Error('项目锁损坏，请确认没有运行中的 AGIS 后处理');}let alive=true;try{process.kill(lock.pid,0);}catch(err){if(err.code==='ESRCH')alive=false;}if(alive)throw new Error('同一项目已有 AGIS 服务运行，请使用原来的窗口');fs.unlinkSync(lockFile);fs.writeFileSync(lockFile,JSON.stringify({pid:process.pid,owner}),{flag:'wx'});}
 let closeRequested=false;
 const ownedLeases=new Set();
 const releaseLock=()=>{try{if(JSON.parse(fs.readFileSync(lockFile,"utf8")).owner===owner)fs.unlinkSync(lockFile);}catch{}};
 try{
 const legacyFile=path.join(cwd,'.agis','conversation-legacy.json');if(!fs.existsSync(legacyFile)){let legacy=[];try{legacy=JSON.parse(fs.readFileSync(path.join(cwd,'.agis','main-history.json'),'utf8'));}catch{}writeJson(legacyFile,legacy);}
 const dir=path.join(cwd,'.agis','jobs');fs.mkdirSync(dir,{recursive:true});const records=new Map(),controllers=new Map(),promises=new Map();let active=null;let amending=null;let maintenance=false;const amendments=new Map();
 const controlFile=path.join(cwd,'.agis','control.json');
 let paused=false;
 if(fs.existsSync(controlFile)){
  const state=JSON.parse(fs.readFileSync(controlFile,'utf8'));
  if(typeof state?.paused!=='boolean')throw new Error('暂停接单配置损坏');
  paused=state.paused;
 }else writeJson(controlFile,{paused});
 const save=j=>writeJson(path.join(dir,j.id+'.json'),j);
 const learning=createLearningQueue({cwd,event,onIdle:()=>{if(closeRequested&&!active&&!maintenance&&!learning.busy())releaseLock();}});
 for(const file of fs.readdirSync(dir).filter(f=>f.endsWith('.json'))){try{const j=JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));if(!['succeeded','failed','cancelled','interrupted'].includes(j.status)){
  fs.copyFileSync(path.join(dir,file),path.join(dir,file+'.backup.'+crypto.randomUUID()),fs.constants.COPYFILE_EXCL);
  j.recovery={status:'unknown',originalStatus:j.status,originalPhase:j.phase,requestedStop:j.requestedStop||(['stopping','pausing'].includes(j.phase)?j.phase:null),processReleased:false,reasonCode:'host_restarted_during_work'};
  const leaseId='job:'+j.id;if(leases.state(leaseId))leases.reconcile({leaseId,controllerId:j.id,processReleased:false,evidence:j.recovery});
  j.status='interrupted';j.reason='native_recovery_unconfirmed';j.needsUser=true;j.finishedAt=new Date().toISOString();save(j);
 }records.set(j.id,j);}catch{}}
 for(const job of records.values())learning.recover(job);
 // 旧运行没有执行进程，不能继续显示运行中。
 const runsDir=path.join(cwd,'runs');if(fs.existsSync(runsDir))for(const id of fs.readdirSync(runsDir)){try{const file=path.join(runsDir,id,'meta.json');const m=JSON.parse(fs.readFileSync(file,'utf8'));if(!m.finishedAt){writeJson(file,{...m,status:'interrupted',finishedAt:new Date().toISOString()});}}catch{}}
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
 function requestAbort(j,controller,reason){
  if(controller.signal.aborted)return;
  j.reason=reason;
  // 停止信号不是停止完成；清理期间仍占用工作槽位与项目锁。
  event(j,{type:'phase',phase:'stopping',needsUser:false,reason});
  controller.abort(new Error(reason));
 }
 const api={
 close(){closeRequested=true;const cleanup=learning.cancelAll('service_closed');leases.close();if(!active&&!maintenance&&!learning.busy())releaseLock();return cleanup;},
 backgroundBusy:()=>learning.busy(),
 isBusy:()=>Boolean(active||amending||maintenance||learning.busy()),
 cancelBackground:reason=>learning.cancelAll(reason),
 async withMaintenance(work){
  if(closeRequested||active||amending||maintenance)throw Object.assign(new Error('当前有工作、待发纠正或恢复操作，请稍后恢复经验'),{statusCode:409});
  maintenance=true;
  try{await learning.cancelAll('experience_restore');return await work();}
  finally{maintenance=false;if(closeRequested&&!active&&!learning.busy())releaseLock();}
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
  if([...records.values()].some(j=>j.recovery?.processReleased===false))throw Object.assign(new Error('旧工作执行状态尚未核实，请先对账原调用'),{code:'recovery_required'});
  if(maintenance)throw new Error('经验正在恢复或维护，请稍后提交工作');
  if(amending&&amending.requestId!==requestId)throw new Error('正在纠正原任务，请等待完成');
  if(sourceJobId&&!records.has(sourceJobId))throw new Error('原工作不存在');
  if(paused)throw new Error('已暂停接单，请恢复后提交新工作');
  if(active)throw new Error('当前工作仍在执行');
  if(!message.trim())throw new Error('消息不能为空');
  const pinnedInputs=retryRunId?prepareRetry(cwd,retryRunId).attachmentSnapshot||[]:[];
  const inputs=resolveUploads(cwd,attachments,pinnedInputs).map(({textExcerpt,...meta})=>meta);
  const started=Date.now();
  const cleanup=learning.cancelAll('foreground_started');
  const j={id:crypto.randomUUID(),requestId,message,displayMessage,retryRunId,sourceJobId,attachments:inputs,status:'running',phase:'planning',needsUser:false,reason:null,
   policy:budgetMs===null?nativePolicySnapshot():policySnapshot(),startedAt:new Date(started).toISOString(),deadline:budgetMs===null?null:new Date(started+budgetMs).toISOString(),events:[]};
  const controller=new AbortController();
  // 先落盘再派发，创建失败不占用内存中的工作槽位。
  event(j,{type:'phase',phase:'planning',needsUser:false,reason:null});
  records.set(j.id,j);active=j.id;controllers.set(j.id,controller);
  const abort=reason=>requestAbort(j,controller,reason);
  const expired=()=>j.deadline!==null&&Date.now()>=Date.parse(j.deadline);
  const timer=j.deadline===null?null:setTimeout(()=>abort('budget_exceeded'),Math.max(0,Date.parse(j.deadline)-Date.now()));
  const emit=e=>{
   if(j.finishedAt||controller.signal.aborted)return;
   if(expired()){abort('budget_exceeded');return;}
   event(j,e);
  };
  const execution=Promise.resolve().then(async()=>{
   await cleanup;
   controller.signal.throwIfAborted();
   const lease=await leases.acquireAsync({
    leaseId:`job:${j.id}`,projectId:path.resolve(cwd),controllerId:j.id,
    mode:leaseMode,allowedPaths:['.'],
   },{signal:controller.signal});
   if(lease.status!=='active')return;
   ownedLeases.add(lease.leaseId);
   const releaseLease=evidence=>{
    if(!ownedLeases.delete(lease.leaseId))return;
    try{leases.release(lease.leaseId,{status:'released',evidence});}catch{}
   };
   try{
    controller.signal.throwIfAborted();
    const agent=createAgent({cwd});
    return await agent.handle(j.message,emit,{signal:controller.signal,jobId:j.id,requestId:j.requestId,retryRunId,sourceJobId,policy:j.policy,deadline:j.deadline,attachments:j.attachments});
   }catch(error){
    if(error?.stopUnconfirmed===true||error?.executionUnknown===true){j.recovery={status:'unknown',processReleased:false,reasonCode:error.stopUnconfirmed?'native_stop_unconfirmed':'native_execution_unknown'};leases.reconcile({leaseId:lease.leaseId,controllerId:j.id,processReleased:false,evidence:j.recovery});}
    throw error;
   }finally{
    releaseLease({reason:'job_finished'});
   }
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
    if(error?.stopUnconfirmed===true){
     j.status='interrupted';j.reason='native_stop_unconfirmed';event(j,{type:'error',text:'无法确认 Hermes 回合停止，请到 Hermes 中核查。'});
    }else if(error?.executionUnknown===true){
     j.status='interrupted';j.reason='native_execution_unknown';event(j,{type:'error',text:'Hermes 连接已中断，原回合执行状态需要核查。'});
    }else if(controller.signal.aborted){
     j.status=j.reason==='budget_exceeded'?'failed':'cancelled';
     if(j.reason==='budget_exceeded')event(j,{type:'error',text:'整项工作超时，已停止执行',reason:j.reason});
    }else{
     j.status='failed';event(j,{type:'error',text:String(error?.message||error),...classifyFailure(error)});
    }
   }finally{
    clearTimeout(timer);
    if(j.status==='failed'&&!controller.signal.aborted)j.reason=j.failure?.category||'unknown';
    const needsUser=['native_stop_unconfirmed','native_execution_unknown'].includes(j.reason)||(j.status==='failed'&&['balance','auth'].includes(j.reason));
    event(j,{type:'phase',phase:j.status,needsUser,reason:j.reason});
    j.finishedAt=new Date().toISOString();
    event(j,{type:'job_end',status:j.status,reason:j.reason});
    controllers.delete(j.id);promises.delete(j.id);active=null;
    if(followup?.learning && !controller.signal.aborted) {
     if(closeRequested)event(j,{type:'learning',status:'cancelled',saved:false,reason:'service_closed'});
     else learning.start(j,followup.learning);
    }
    if(closeRequested&&!maintenance&&!learning.busy())releaseLock();
   }
  })();
  promises.set(j.id,done);return j;
 },
 async reconcileNativeWork(id,reconcile=jobId=>inspectFrozenNativeWork({cwd,jobId})){
  const job=records.get(id);if(!job)throw Object.assign(new Error('工作不存在'),{statusCode:404,code:'job_not_found'});
  if(active===id)throw Object.assign(new Error('当前工作仍在执行'),{statusCode:409,code:'job_running'});
  const result=await reconcile(id);
  if(result?.jobId!==id||(result.requestId!==undefined&&result.requestId!==job.requestId)||!['unknown','started','terminal'].includes(result.status))throw new Error('无效的原生对账回执');
  const confirmed=result.status==='terminal'&&result.processReleased===true&&result.proof?.status==='terminal'&&typeof result.proof.outcome==='string'&&Boolean(result.proof.outcome);
  job.recovery={...job.recovery,...structuredClone(result),processReleased:confirmed,inspectedAt:new Date().toISOString()};
  job.needsUser=!confirmed;save(job);
  const leaseId='job:'+id;
  if(leases.state(leaseId))leases.reconcile({leaseId,controllerId:id,processReleased:confirmed,evidence:job.recovery});
  return {...structuredClone(result),processReleased:confirmed};
 },
 get:id=>records.get(id),events:(id,after=0)=>(records.get(id)?.events||[]).filter(e=>e.eventId>after),list:()=>[...records.values()].sort((a,b)=>a.startedAt.localeCompare(b.startedAt)),active:()=>active,
 async amend(id,{message,requestId}={}){
  const source=records.get(id);if(!source)throw new Error('原工作不存在');
  if(typeof message!=='string'||!message.trim()||message.length>30000||typeof requestId!=='string'||!requestId||requestId.length>150)throw new Error('纠正要求或请求标识无效');
  const originalContract=source.retryRunId?prepareRetry(cwd,source.retryRunId,source.policy||policySnapshot()):null;
  const context='原目标与此前要求：\n'+source.message+(originalContract?'\n原继续运行：'+source.retryRunId+'\n原契约：'+JSON.stringify(originalContract):'')+'\n\n原工作记录：'+source.id+'；原运行：'+(source.runId||'未记录运行标识')+'。先核查当前文件，已经发生的改动不会自动回滚。\n\n用户确认的新补充或纠正：\n'+message+'\n\n请根据以上完整要求重新制定契约并独立验收。不得声称旧验收覆盖新要求；范围变化建立新授权。';
  if(context.length>100000)throw new Error('关联上下文过长，请明确完整目标创建新工作');
  const existing=[...records.values()].find(j=>j.requestId===requestId);
  if(existing){if(existing.sourceJobId!==id||existing.message!==context)throw new Error('请求标识已用于其他工作');return existing;}
  if(amendments.has(requestId)){const entry=amendments.get(requestId);if(entry.id!==id||entry.message!==message)throw new Error('请求标识冲突');return entry.promise;}
  if(closeRequested||paused||maintenance||amending||(active&&active!==id))throw new Error('当前不能纠正此工作，请恢复接单或等待当前工作结束');
  const file=path.join(cwd,'.agis','amendments',crypto.createHash('sha256').update(requestId).digest('hex')+'.json');
  let saved;if(fs.existsSync(file)){saved=JSON.parse(fs.readFileSync(file,'utf8'));if(saved.sourceJobId!==id||saved.message!==message)throw new Error('请求标识冲突');if(saved.cancelled)throw new Error('纠正请求已取消，请重新确认');}
  const request={...saved,sourceJobId:id,message,requestId,status:'pending',createdAt:saved?.createdAt||new Date().toISOString()};writeJson(file,request);amending=request;
  const promise=(async()=>{try{await api.stop(id,{amendment:true});if(request.cancelled)throw new Error('纠正请求已取消');const job=api.submit({message:context,requestId,sourceJobId:id,attachments:(source.attachments||[]).map(a=>a.id)},{displayMessage:message});request.status='submitted';request.jobId=job.id;writeJson(file,request);return job;}finally{amending=null;amendments.delete(requestId);}})();
  amendments.set(requestId,{id,message,promise});return promise;
 },
 async stop(id,{amendment=false}={}){if(!amendment){const pendingDir=path.join(cwd,'.agis','amendments');if(fs.existsSync(pendingDir))for(const entry of fs.readdirSync(pendingDir).filter(n=>/^[a-f0-9]{64}\.json$/.test(n))){const file=path.join(pendingDir,entry);let pending;try{pending=JSON.parse(fs.readFileSync(file,'utf8'));}catch{continue;}if(pending.sourceJobId===id&&pending.status==='pending')writeJson(file,{...pending,cancelled:true});}}if(!amendment&&amending?.sourceJobId===id){amending.cancelled=true;writeJson(path.join(cwd,'.agis','amendments',crypto.createHash('sha256').update(amending.requestId).digest('hex')+'.json'),amending);}const c=controllers.get(id);if(c){
  if(!c.signal.aborted){const j=records.get(id);requestAbort(j,c,Date.now()>=Date.parse(j.deadline)?'budget_exceeded':'user_cancelled');}
  await promises.get(id);
 }await learning.cancel(id,'user_cancelled');return records.get(id);},
 };return api;
 }catch(error){releaseLock();throw error;}
}
