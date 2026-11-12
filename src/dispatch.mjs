// Internal service. Its context must come from an authenticated host binding, never model arguments.
import crypto from 'node:crypto';
import fs from 'node:fs';
import {prepareDispatch,dispatchError} from './dispatch-contract.mjs';
import {openDispatchStore} from './dispatch-store.mjs';
import {ADAPTERS} from './adapters/registry.mjs';
import {executeAll} from './orchestrator.mjs';
import {redactDiagnostics} from './diagnostics.mjs';
import {runNativeDispatch} from './adapters/native-dispatch.mjs';
import {getExecutionLeases} from './execution-leases.mjs';
import {policySnapshot} from './policy.mjs';
import {aggregateStatus,aggregateVerificationStatus,aggregateAdoptionStatus} from './call-chain.mjs';

const terminal=new Set(['succeeded','failed','cancelled','execution_unknown']);
const copy=value=>structuredClone(value);
function stable(value){if(Array.isArray(value))return value.map(stable);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));return value;}
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const preview=value=>typeof value==='string'?Buffer.from(value).subarray(0,8000).toString('utf8'):null;
function clean(value,depth=0){
  if(depth>12)return '[truncated]';
  if(typeof value==='string')return redactDiagnostics(value).slice(0,30000);
  if(Array.isArray(value))return value.slice(0,1000).map(v=>clean(v,depth+1));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).slice(0,100).map(([key,v])=>[redactDiagnostics(key),clean(v,depth+1)]));
  return ['boolean','number'].includes(typeof value)||value===null?value:null;
}
async function executeNative({task,contract,signal,adapters,resolveIdentity}){
  const selected=adapters.find(a=>a.id===task.adapterId);
  if(!selected)throw dispatchError('invalid_adapter','Adapter is unavailable');
  let invocation;
  const run=async()=>{
    const response=await runNativeDispatch({task,authorization:contract.authorization,resolveIdentity,adapters,signal});
    invocation=response.invocation;
    return response;
  };
  const result=await executeAll({tasks:[copy(task)],adapter:task.adapterId,concurrency:1,signal,adapterRunners:{[task.adapterId]:run}});
  return {...result.get(task.id).result,invocation};
}
export function createDispatchService({cwd,adapters=ADAPTERS,executeTask=executeNative,resolveIdentity,saveState,now=Date.now}={}){
  if(typeof cwd!=='string')throw dispatchError('invalid_context','Dispatch host directory is required');
  const store=openDispatchStore(cwd,{saveState});
  let leases;
  try{leases=getExecutionLeases(cwd);}catch(error){store.close();throw error;}
  let state=copy(store.state),closed=false,fault=null,scheduled=false,active=null;
  const promises=new Set();
  const parentHandles=new Map(),implicitParents=new Set();
  const controllerCache=new Map();
  const stamp=()=>new Date(now()).toISOString();
  const persist=next=>{try{store.save(next);state=next;controllerCache.clear();}catch(error){fault=error;throw error;}};
  const event=(batch,type,data={})=>{
    batch.eventSequence=(batch.eventSequence||0)+1;
    batch.events.push({eventId:batch.eventSequence,time:stamp(),type,...data});
    batch.events=batch.events.slice(-200);batch.updatedAt=stamp();
    while(batch.events.length&&bytes(batch.events)>256000)batch.events.shift();
  };
  try{
    for(const batch of Object.values(state.batches)){
      if(!terminal.has(batch.status)){
        batch.status='execution_unknown';batch.reason='restart_unreconciled';
        for(const task of batch.tasks)if(!terminal.has(task.status))task.status='execution_unknown';
        event(batch,'recovery_unknown');
      }
      if(batch.status==='execution_unknown')leases.restoreUnknown({workId:batch.contract.controllerWorkId,workspaceRoot:batch.contract.workspaceRoot});
    }
    persist(state);
  }catch(error){leases.close();store.close();throw error;}
  function gate(){
    if(closed)throw dispatchError('service_closed','Dispatch service is closed');
    if(fault)throw dispatchError('persistence_failed','State persistence failed; execution blocked');
  }
  function owner(context){
    if(!context||!['controllerWorkId','sessionId','admissionId'].every(k=>typeof context[k]==='string'&&context[k])||typeof context.workspaceRoot!=='string'||!context.authorization?.id)throw dispatchError('invalid_context','A trusted host context is required');
    return {controllerWorkId:context.controllerWorkId,sessionId:context.sessionId,admissionId:context.admissionId,workspaceRoot:fs.realpathSync(context.workspaceRoot),authorizationId:context.authorization.id};
  }
  function owned(context,id){
    gate();const batch=state.batches[id];
    if(!batch)throw dispatchError('not_found','Unknown dispatch batch');
    if(digest(owner(context))!==digest(batch.owner))throw dispatchError('context_mismatch','Batch belongs to another host context');
    return batch;
  }
  function view(batch,after=0){
    if(!Number.isSafeInteger(after)||after<0)throw dispatchError('invalid_request','Invalid event cursor');
    if(after>batch.eventSequence)throw dispatchError('invalid_cursor','Cursor is ahead of the authoritative snapshot');
    const retained=batch.events.slice(-200);
    while(retained.length&&bytes(retained)>256000)retained.shift();
    const firstEventId=retained[0]?.eventId??batch.eventSequence+1,completed=terminal.has(batch.status);
    const snapshot=copy({...batch,events:retained.filter(e=>e.eventId>after),cursor:batch.eventSequence,snapshotVersion:batch.eventSequence,firstEventId,replayGap:after<firstEventId-1,resultVersion:completed?1:0,resultId:completed?batch.batchId+':v1':null,needsUser:batch.tasks.some(t=>t.status==='running'&&t.workerState?.needsUser===true)});
    for(const task of snapshot.tasks)if(task.result&&bytes(task.result)>64000){
      const full=task.result;
      task.resultRef={kind:'dispatch_state_result',batchId:batch.batchId,taskId:task.id,sha256:digest(full),byteLength:bytes(full)};
      task.resultTruncated=true;
      task.result={status:preview(full.status),summary:preview(full.summary),error:preview(full.error),failure:full.failure?{category:preview(full.failure.category),retryable:full.failure.retryable===true,reason:preview(full.failure.reason),blockedAt:preview(full.failure.blockedAt)}:null};
    }
    // Older records may predate contract limits. Preserve their full source record,
    // return explicit references rather than an unreadable or silently incomplete wire body.
    if(bytes(snapshot)>1500000){
      snapshot.contractOmitted=true;snapshot.contractRef={kind:'dispatch_state_contract',batchId:batch.batchId,sha256:digest(batch.contract)};delete snapshot.contract;
      for(const task of snapshot.tasks)for(const key of ['goal','title','allowedPaths','acceptance'])delete task[key];
    }
    return snapshot;
  }
  function controllerBatches(controllerWorkId){
    gate();
    if(typeof controllerWorkId!=='string'||!/^[a-zA-Z0-9_-]{1,150}$/.test(controllerWorkId))throw dispatchError('invalid_request','A valid controller work ID is required');
    return Object.values(state.batches)
      .filter(batch=>batch.owner.controllerWorkId===controllerWorkId)
      .sort((left,right)=>String(left.createdAt).localeCompare(String(right.createdAt)));
  }
  function publicSnapshot(batch){
    const snapshot=view(batch);
    if(!snapshot.contractRef&&batch.contract){
      snapshot.contractRef={kind:'dispatch_state_contract',batchId:batch.batchId,sha256:digest(batch.contract),byteLength:bytes(batch.contract)};
    }
    delete snapshot.contract;
    delete snapshot.owner;
    delete snapshot.requestKey;
    delete snapshot.inputHash;
    return snapshot;
  }
  function controllerView(controllerWorkId){
    gate();
    if(controllerCache.has(controllerWorkId))return controllerCache.get(controllerWorkId);
    const all=controllerBatches(controllerWorkId);
    const retained=[];
    let retainedBytes=0;
    for(const batch of all.slice(-100).reverse()){
      const snapshot=publicSnapshot(batch),size=Buffer.byteLength(JSON.stringify(snapshot));
      if(retained.length&&retainedBytes+size>1_200_000)break;
      retained.unshift(snapshot);retainedBytes+=size;
    }
    const result={
      batches:retained,
      batchCount:all.length,
      batchesOmitted:Math.max(0,all.length-retained.length),
      batchesTruncated:retained.length<all.length,
      sequence:all.reduce((maximum,batch)=>Math.max(maximum,batch.eventSequence||0),0),
      dispatchStatus:aggregateStatus(all.map(batch=>batch.status)),
      executionStatus:aggregateStatus(all.flatMap(batch=>batch.tasks.map(task=>task.status))),
      verificationStatus:aggregateVerificationStatus(all.flatMap(batch=>[
        batch.verificationStatus,
        batch.verification?.status,
      ])),
      adoptionStatus:aggregateAdoptionStatus(all.map(batch=>batch.adoption?.status||'not_recorded')),
    };
    controllerCache.set(controllerWorkId,result);
    return result;
  }
  function update(id,work){const next=copy(state);work(next.batches[id],next);persist(next);}
  function releaseUnstarted(batch,next,status,reason){
    const ledger=next.ledgers[batch.contract.controllerWorkId];
    for(const task of batch.tasks)if(task.status==='queued'){
      ledger.reservedMs-=task.reservedMs;task.reservedMs=0;
      task.status=status;task.reason=reason;
    }
  }
  function unknown(){return Object.values(state.batches).some(b=>b.status==='execution_unknown');}
  function queue(){if(scheduled||closed||fault)return;scheduled=true;queueMicrotask(()=>{scheduled=false;pump();});}
  function pump(){
    if(active||closed||fault||unknown())return;
    const batch=Object.values(state.batches).find(b=>b.status==='queued');
    if(!batch)return;
    const controller=new AbortController();
    active={id:batch.batchId,controller};
    const parentHandle=parentHandles.get(batch.contract.controllerWorkId);
    const signal=AbortSignal.any([controller.signal,leases.signal(parentHandle)]);
    const work=advance(batch.batchId,signal,parentHandle).catch(error=>{
      try{update(batch.batchId,b=>{b.status='execution_unknown';b.reason='host_error';event(b,'execution_unknown',{reason:redactDiagnostics(error.message)});});}
      catch{fault ||= error;}
    }).finally(()=>{
      if(terminal.has(state.batches[batch.batchId].status))completeLease(batch.batchId,parentHandle);
      active=null;promises.delete(work);queue();
    });
    promises.add(work);
  }
  function completeLease(id,handle){
    const batch=state.batches[id],parentId=batch.contract.controllerWorkId;
    if(!handle)return;
    leases.completeChild(handle,id);
    if(implicitParents.has(parentId)&&!Object.values(state.batches).some(b=>b.contract.controllerWorkId===parentId&&!terminal.has(b.status))){
      leases.finishParent(handle);implicitParents.delete(parentId);parentHandles.delete(parentId);
    }
  }
  async function advance(id,signal,parentHandle){
    update(id,b=>{b.status='running';event(b,'batch_started');});
    while(true){
      let batch=state.batches[id];
      if(signal.aborted){
        update(id,(b,next)=>{releaseUnstarted(b,next,'cancelled','user_stopped');b.status='cancelled';event(b,'batch_cancelled');});
        return;
      }
      const task=batch.tasks.find(t=>t.status==='queued'&&t.dependsOn.every(dep=>batch.tasks.find(other=>other.id===dep).status==='succeeded'));
      if(!task){
        update(id,(b,next)=>{
          releaseUnstarted(b,next,'failed','dependency_failed');
          b.status=b.tasks.every(t=>t.status==='succeeded')?'succeeded':'failed';event(b,'batch_finished',{status:b.status});
        });return;
      }
      const currentLedger=state.ledgers[batch.contract.controllerWorkId];
      if(currentLedger.activeMs+currentLedger.reservedMs>batch.contract.authorization.maxActiveMs){
        update(id,(b,next)=>{releaseUnstarted(b,next,'failed','budget_exhausted');b.status='failed';b.reason='budget_exhausted';event(b,'batch_finished',{status:'failed'});});return;
      }
      const attemptId=crypto.randomUUID();
      let writer;
      try{writer=await leases.acquireWriter(parentHandle,{workId:id+':'+task.id,signal});}
      catch(error){
        if(signal.aborted){update(id,(b,next)=>{releaseUnstarted(b,next,'cancelled','parent_stopped');b.status='cancelled';event(b,'batch_cancelled');});return;}
        throw error;
      }
      const began=now();
      update(id,b=>{const t=b.tasks.find(t=>t.id===task.id);t.status='running';t.attemptId=attemptId;t.startedAt=stamp();event(b,'task_started',{taskId:task.id,adapterId:task.adapterId,attemptId});});
      let result,timer;
      const taskControl=new AbortController(),combined=AbortSignal.any([signal,taskControl.signal]);
      try{
        timer=setTimeout(()=>{
          if(signal.aborted)return;
          try{update(id,b=>{b.status='stopping';event(b,'task_timeout',{taskId:task.id});});}
          catch{/* Persistence failure retains the service gate. Cancellation must still reach the runner. */}
          taskControl.abort(new Error('task_budget_exhausted'));
        },task.budgetMs);
        const onState=value=>{
          if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['status','message'].includes(key))||!['running','waiting_user'].includes(value.status)||value.message!==undefined&&typeof value.message!=='string')throw dispatchError('invalid_worker_state','A structured host worker state is required');
          const current=state.batches[id].tasks.find(t=>t.id===task.id);
          if(combined.aborted||current.status!=='running'||current.attemptId!==attemptId)return;
          const workerState={status:value.status,needsUser:value.status==='waiting_user',message:typeof value.message==='string'?redactDiagnostics(value.message).slice(0,10000):'',continuation:value.status==='waiting_user'?'native_agent':null};
          update(id,b=>{b.tasks.find(t=>t.id===task.id).workerState=workerState;event(b,'worker_state',{taskId:task.id,...workerState});});
        };
        result=await executeTask({task:copy(task),contract:copy(batch.contract),signal:combined,adapters,resolveIdentity,onState});
        if(!result||typeof result!=='object')throw Error('Executor returned no structured result');
      }catch(error){
        // Once a call may have started, absence of an exit receipt is not proof it stopped.
        result={status:'interrupted',summary:redactDiagnostics(error.message),execution:{interrupted:true}};
      }finally{clearTimeout(timer);}
      const isUnknown=result.status==='interrupted'||result.stopUnconfirmed===true||result.execution?.interrupted===true;
      const expired=!signal.aborted&&(taskControl.signal.aborted||now()-began>task.budgetMs);
      const status=isUnknown?'execution_unknown':expired?'failed':signal.aborted||result.status==='cancelled'?'cancelled':result.status==='ok'?'succeeded':'failed';
      update(id,(b,next)=>{
        const t=b.tasks.find(t=>t.id===task.id);
        t.status=status;t.result=clean(result);t.finishedAt=isUnknown?null:stamp();
        if(expired)t.reason='task_budget_exhausted';
        const ledger=next.ledgers[b.contract.controllerWorkId],used=Math.max(0,now()-began);
        if(!isUnknown){ledger.reservedMs-=t.reservedMs;t.reservedMs=0;ledger.activeMs+=used;}
        event(b,'task_finished',{taskId:task.id,status});
        if(isUnknown){b.status='execution_unknown';b.reason='executor_exit_unconfirmed';event(b,'execution_unknown');}
      });
      leases.settleWriter(writer,{confirmed:!isUnknown});
      if(isUnknown)return;
    }
  }
  const api={
    usage(context){
      gate();const binding=owner(context),ledger=state.ledgers[binding.controllerWorkId]||{};
      return Object.fromEntries(['callsUsed','activeMs','reservedMs'].map(key=>[key,Math.max(context[key]||0,ledger[key]||0)]));
    },
    submit(input,context){
      gate();const binding=owner(context),key=digest([binding.controllerWorkId,input?.requestId]);
      const existing=Object.values(state.batches).find(b=>b.requestKey===key);
      const inputHash=digest(input);
      if(existing){
        if(digest(binding)!==digest(existing.owner))throw dispatchError('context_mismatch','Request belongs to another context');
        if(existing.inputHash!==inputHash||existing.contract.authorization.revision!==context.authorization.revision||existing.contract.authorization.policyHash!==context.authorization.policyHash)throw dispatchError('request_conflict','Request ID is already used for a different contract');
        return {accepted:true,...view(existing)};
      }
      if(unknown())throw dispatchError('execution_unknown','Unconfirmed execution blocks new dispatch');
      const ledger=state.ledgers[binding.controllerWorkId]||{callsUsed:0,activeMs:0,reservedMs:0};
      const adjusted={...context,callsUsed:Math.max(context.callsUsed,ledger.callsUsed),activeMs:Math.max(context.activeMs,ledger.activeMs),reservedMs:Math.max(context.reservedMs,ledger.reservedMs)};
      const contract=prepareDispatch(input,adjusted,{adapters});
      for(const task of contract.tasks){
        const prior=Object.values(state.batches).filter(b=>b.contract.controllerWorkId===binding.controllerWorkId).flatMap(b=>b.tasks).filter(t=>t.id===task.id);
        const original=t=>digest({goal:t.goal,role:t.role,allowedPaths:t.allowedPaths,acceptance:t.acceptance,sourceTaskIds:t.sourceTaskIds});
        if(prior.some(t=>original(t)!==original(task)))throw dispatchError('task_contract_changed','Retry must preserve the original task goal, scope and acceptance');
        if(prior.length>=policySnapshot().limits.maxAttempts)throw dispatchError('attempts_exhausted','Task attempt budget is exhausted for this controller');
      }
      const batchId=crypto.randomUUID(),batch={batchId,requestKey:key,inputHash,owner:binding,contract,status:'queued',verificationStatus:'not_verified',createdAt:stamp(),events:[],eventSequence:0,tasks:contract.tasks.map(task=>({...task,status:'queued',result:null,reservedMs:task.budgetMs}))};
      let handle=leases.findParent(binding.controllerWorkId,binding.workspaceRoot);
      if(context.parentLease&&context.parentLease!==handle)throw dispatchError('context_mismatch','Parent lease binding is not current');
      if(!handle){
        const prior=leases.snapshot().parents[binding.controllerWorkId];
        if(prior&&['native_job','legacy_job'].includes(prior.kind))throw dispatchError('parent_stopped','The parent job no longer accepts dispatch');
        handle=leases.openParent({workId:binding.controllerWorkId,workspaceRoot:binding.workspaceRoot,exclusive:true,kind:'dispatch_implicit',signal:context.parentSignal});
        implicitParents.add(binding.controllerWorkId);
      }
      leases.addChild(handle,batchId);parentHandles.set(binding.controllerWorkId,handle);
      event(batch,'batch_accepted');
      const next=copy(state);next.batches[batchId]=batch;
      next.ledgers[binding.controllerWorkId]={...ledger,callsUsed:adjusted.callsUsed+contract.tasks.length,activeMs:adjusted.activeMs,reservedMs:adjusted.reservedMs+contract.tasks.reduce((sum,t)=>sum+t.budgetMs,0)};
      try{persist(next);}catch(error){leases.completeChild(handle,batchId);if(implicitParents.has(binding.controllerWorkId))leases.finishParent(handle);throw error;}
      queue();return {accepted:true,...view(batch)};
    },
    get(context,id,{after=0}={}){return view(owned(context,id),after);},
    listByController(controllerWorkId){
      return copy(controllerView(controllerWorkId).batches);
    },
    getControllerView:controllerWorkId=>copy(controllerView(controllerWorkId)),
    async wait(context,id,options={}){
      const {after=0,timeoutMs=1000}=options;
      if(!Number.isSafeInteger(timeoutMs)||timeoutMs<0||timeoutMs>30000)throw dispatchError('invalid_request','Wait must be between 0 and 30000 ms');
      view(owned(context,id),after);
      const until=Date.now()+timeoutMs;
      while(true){const batch=owned(context,id);if(terminal.has(batch.status)||Date.now()>=until||Object.hasOwn(options,'after')&&batch.eventSequence>after)return view(batch,after);await new Promise(r=>setTimeout(r,Math.min(10,until-Date.now())));}
    },
    cancel(context,id){
      const batch=owned(context,id);if(terminal.has(batch.status))return view(batch);
      const running=active?.id===id;
      try{update(id,(b,next)=>{b.status=running?'stopping':'cancelled';releaseUnstarted(b,next,'cancelled','user_stopped');event(b,'cancel_requested');});}
      finally{if(running)active.controller.abort(new Error('user_stopped'));}
      if(!running)completeLease(id,parentHandles.get(batch.contract.controllerWorkId));
      return view(state.batches[id]);
    },
    busy:()=>Boolean(active||unknown()||fault),
    async close(){
      if(closed)return;closed=true;
      let failure;
      try{for(const batch of Object.values(state.batches))if(batch.status==='queued'){
        update(batch.batchId,(b,next)=>{releaseUnstarted(b,next,'cancelled','service_closed');b.status='cancelled';event(b,'batch_cancelled');});
        completeLease(batch.batchId,parentHandles.get(batch.contract.controllerWorkId));
      }}catch(error){failure=error;}
      finally{if(active)active.controller.abort(new Error('service_closed'));}
      try{await Promise.allSettled([...promises]);}
      finally{store.close();leases.close();}
      if(failure)throw failure;
    },
  };
  return api;
}
