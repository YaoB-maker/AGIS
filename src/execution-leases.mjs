import fs from 'node:fs';
import crypto from 'node:crypto';
import {openDispatchStore} from './dispatch-store.mjs';
import {dispatchError} from './dispatch-contract.mjs';
import {ensureRecoveryBackup} from './recovery-backup.mjs';

const registries=new Map(),terminal=new Set(['completed','stopped']);
const copy=value=>structuredClone(value);
const validId=value=>typeof value==='string'&&value.length>0&&value.length<=300&&!/[\x00-\x1f]/.test(value)&&!Object.hasOwn(Object.prototype,value);
const sameWorkspace=(left,right)=>process.platform==='win32'
  ?String(left).toLowerCase()===String(right).toLowerCase()
  :left===right;

// One owner per host, reference-counted across jobs/projects/dispatch in this process.
// Handles are host-only object identities, not bearer fields supplied by the model.
export function getExecutionLeases(cwd){
  const root=fs.realpathSync(cwd),key=process.platform==='win32'?root.toLowerCase():root;
  let shared=registries.get(key);
  if(!shared){shared=createRegistry(root);registries.set(key,shared);}
  shared.references++;
  let released=false;
  return {...shared.api,close(){
    if(released)return;released=true;
    if(--shared.references===0){shared.shutdown();registries.delete(key);}
  }};
}
function createRegistry(cwd){
  const store=openDispatchStore(cwd,{
    namespace:'execution-leases',initialState:{schemaVersion:1,parents:{},writer:null},
    validateState:s=>s?.schemaVersion===1&&s.parents&&typeof s.parents==='object'&&!Array.isArray(s.parents)
      &&Object.values(s.parents).every(p=>validId(p?.workId)&&typeof p.generation==='string'&&typeof p.workspaceRoot==='string'&&Array.isArray(p.children)&&typeof p.status==='string')
      &&(s.writer===null||(s.writer&&typeof s.writer.parentId==='string'&&typeof s.writer.generation==='string')),
  });
  let state=copy(store.state),closed=false;
  const parents=new Map(),controls=new Map(),handles=new WeakMap(),externalListeners=new Map();
  function persist(next){store.save(next);state=next;}
  function mutate(work){if(closed)throw dispatchError('lease_closed','Lease registry is closed');const next=copy(state);work(next);persist(next);}
  function parent(handle){
    if(closed)throw dispatchError('lease_closed','Lease registry is closed');
    const binding=handles.get(handle),record=binding?.kind==='parent'?state.parents[binding.id]:null;
    if(!record||record.generation!==binding.generation)throw dispatchError('invalid_lease','A current host parent handle is required');
    return record;
  }
  function unknown(){return state.writer?.state==='execution_unknown'||Object.values(state.parents).some(p=>p.status==='execution_unknown');}
  function cleanup(next,id){
    const record=next.parents[id];
    if(record&&['closing','stopping'].includes(record.status)&&record.children.length===0&&next.writer?.parentId!==id){
      record.status=record.status==='stopping'?'stopped':'completed';record.finishedAt=new Date().toISOString();
    }
  }
  try{
    ensureRecoveryBackup(cwd);
    for(const record of Object.values(state.parents))if(!terminal.has(record.status))record.status='execution_unknown';
    if(state.writer)state.writer.state='execution_unknown';
    persist(state);
  }catch(error){store.close();throw error;}
  const api={
    openParent({workId,workspaceRoot,exclusive=false,signal,kind='host'}){
      if(!validId(workId))throw dispatchError('invalid_context','Invalid parent work ID');
      signal?.throwIfAborted();
      if(unknown())throw dispatchError('execution_unknown','Unreconciled execution holds the write gate');
      const normalized=fs.realpathSync(workspaceRoot);
      if(exclusive&&Object.values(state.parents).some(p=>!terminal.has(p.status)))throw dispatchError('lease_busy','Another parent or child is still active');
      const old=state.parents[workId];
      if(old&&!terminal.has(old.status))throw dispatchError('lease_busy','Parent already exists');
      const generation=crypto.randomUUID(),handle=Object.freeze({workId,generation});
      mutate(next=>{next.parents[workId]={workId,generation,workspaceRoot:normalized,exclusive,kind,status:'active',children:[],startedAt:new Date().toISOString()};});
      handles.set(handle,{kind:'parent',id:workId,generation});parents.set(workId,handle);
      const controller=new AbortController();controls.set(workId,controller);
      if(signal){
        const listener=()=>api.stopParent(handle,'parent_cancelled');
        signal.addEventListener('abort',listener,{once:true});externalListeners.set(workId,{signal,listener});
        if(signal.aborted)listener();
      }
      return handle;
    },
    findParent(workId,workspaceRoot){
      const record=state.parents[workId];
      if(!record||terminal.has(record.status))return null;
      if(record.status==='execution_unknown')throw dispatchError('execution_unknown','Parent execution must be reconciled');
      if(!sameWorkspace(fs.realpathSync(workspaceRoot),record.workspaceRoot))throw dispatchError('context_mismatch','Parent workspace does not match the bound context');
      return parents.get(workId)||null;
    },
    bindWorkspace(handle,workspaceRoot){
      const record=parent(handle);
      if(record.children.length||state.writer?.parentId===record.workId)throw dispatchError('lease_busy','Cannot change workspace after writer admission');
      const normalized=fs.realpathSync(workspaceRoot);
      mutate(next=>{next.parents[record.workId].workspaceRoot=normalized;});
    },
    addChild(handle,id){
      const record=parent(handle);
      if(record.status!=='active')throw dispatchError(record.status==='execution_unknown'?'execution_unknown':'parent_stopped','Parent is no longer accepting child work');
      mutate(next=>{const p=next.parents[record.workId];if(!p.children.includes(id))p.children.push(id);});
    },
    completeChild(handle,id){
      const record=parent(handle);
      mutate(next=>{next.parents[record.workId].children=next.parents[record.workId].children.filter(item=>item!==id);cleanup(next,record.workId);});
    },
    signal(handle){const record=parent(handle);return controls.get(record.workId)?.signal;},
    tryAcquireWriter(handle,{workId,signal}={}){
      const record=parent(handle);signal?.throwIfAborted();
      if(!validId(workId))throw dispatchError('invalid_context','Invalid writer ID');
      if(unknown())throw dispatchError('execution_unknown','Unknown execution blocks writer admission');
      if(!['active','closing'].includes(record.status))throw dispatchError('parent_stopped','Parent has stopped');
      if(state.writer||Object.values(state.parents).some(p=>p.workId!==record.workId&&p.exclusive&&!terminal.has(p.status)))throw dispatchError('lease_busy','Another writer or exclusive parent is active');
      const generation=crypto.randomUUID(),writer=Object.freeze({workId,generation});
      mutate(next=>{next.writer={workId,generation,parentId:record.workId,state:'running',startedAt:new Date().toISOString()};});
      handles.set(writer,{kind:'writer',id:workId,generation});return writer;
    },
    async acquireWriter(handle,{workId,signal}={}){
      if(!validId(workId))throw dispatchError('invalid_context','Invalid writer ID');
      for(;;){
        const record=parent(handle);signal?.throwIfAborted();
        if(unknown())throw dispatchError('execution_unknown','Unknown execution blocks writer admission');
        if(!['active','closing'].includes(record.status))throw dispatchError('parent_stopped','Parent has stopped');
        const exclusiveOther=Object.values(state.parents).some(p=>p.workId!==record.workId&&p.exclusive&&!terminal.has(p.status));
        if(!state.writer&&!exclusiveOther){
          return api.tryAcquireWriter(handle,{workId,signal});
        }
        await new Promise(resolve=>setTimeout(resolve,10));
      }
    },
    settleWriter(handle,{confirmed}={}){
      const binding=handles.get(handle),writer=state.writer;
      if(binding?.kind!=='writer'||!writer||writer.workId!==binding.id||writer.generation!==binding.generation)throw dispatchError('invalid_lease','A current host writer handle is required');
      mutate(next=>{
        if(confirmed===true){next.writer=null;cleanup(next,writer.parentId);}
        else{next.writer.state='execution_unknown';next.parents[writer.parentId].status='execution_unknown';}
      });
    },
    stopParent(handle,reason='user_stopped'){
      const record=parent(handle);
      if(terminal.has(record.status))return;
      try{mutate(next=>{const p=next.parents[record.workId];if(p.status!=='execution_unknown')p.status='stopping';p.stopReason=reason;cleanup(next,record.workId);});}
      finally{controls.get(record.workId)?.abort(new Error(reason));}
    },
    finishParent(handle){
      const record=parent(handle);
      mutate(next=>{const p=next.parents[record.workId];if(p.status==='active')p.status='closing';cleanup(next,record.workId);});
      const external=externalListeners.get(record.workId);
      if(external){external.signal.removeEventListener('abort',external.listener);externalListeners.delete(record.workId);}
    },
    markUnknown(handle,reason='execution_unknown'){
      const record=parent(handle);
      mutate(next=>{next.parents[record.workId].status='execution_unknown';next.parents[record.workId].reason=reason;});
    },
    restoreUnknown({workId,workspaceRoot,reason='restart_unreconciled',kind}){
      if(!validId(workId))throw dispatchError('invalid_context','Invalid recovered parent');
      const generation=state.parents[workId]?.generation||crypto.randomUUID();
      mutate(next=>{next.parents[workId]={...next.parents[workId],workId,generation,workspaceRoot,kind:next.parents[workId]?.kind||kind||'recovered',exclusive:true,status:'execution_unknown',children:next.parents[workId]?.children||[],reason};});
    },
    reconcileNativeParent({workId,generation,proof}){
      const record=state.parents[workId];
      if(!record||record.generation!==generation)throw dispatchError('invalid_lease','Recovered parent generation does not match');
      if(record.status!=='execution_unknown'||record.kind!=='native_job'||record.children.length||state.writer?.parentId===workId)throw dispatchError('execution_unknown','An unreconciled child or writer still holds this work');
      if(proof?.source!=='native_gateway_inspection'||proof.status!=='terminal'||proof.controllerWorkId!==workId||typeof proof.sessionId!=='string'||!proof.sessionId||typeof proof.admissionId!=='string'||!proof.admissionId||fs.realpathSync(proof.workspaceRoot)!==fs.realpathSync(record.workspaceRoot))throw dispatchError('invalid_recovery_proof','Native terminal evidence does not match the recovered work');
      mutate(next=>{const p=next.parents[workId];p.status='completed';p.finishedAt=new Date().toISOString();p.reconciledAt=p.finishedAt;p.reconciliation={source:proof.source,sessionId:proof.sessionId,admissionId:proof.admissionId,status:proof.status};});
    },
    reconcileLegacyAdoption({workId,requestId,workspaceRoot,proof}){
      const record=state.parents[workId];
      if(!record||record.kind!=='legacy_adoption'||record.status!=='execution_unknown'||record.children.length)throw dispatchError('execution_unknown','Recovered parent is not an unreconciled adoption');
      if(state.writer&&(state.writer.parentId!==workId||state.writer.state!=='execution_unknown'))throw dispatchError('execution_unknown','Another writer is not awaiting reconciliation');
      if(typeof requestId!=='string'||!requestId||proof?.status!=='adopted'||proof.requestId!==requestId||typeof proof.hash!=='string'||!proof.hash||fs.realpathSync(workspaceRoot)!==record.workspaceRoot)throw dispatchError('invalid_recovery_proof','Adoption result does not match the recovered intent');
      mutate(next=>{
        if(next.writer?.parentId===workId)next.writer=null;
        const p=next.parents[workId];p.status='completed';p.finishedAt=new Date().toISOString();p.reconciledAt=p.finishedAt;
        p.reconciliation={source:'source_adoption_journal',requestId,hash:proof.hash,status:proof.status};
      });
    },
    async waitParent(handle){
      for(;;){
        const record=parent(handle);
        if(terminal.has(record.status)||record.status==='execution_unknown')return copy(record);
        await new Promise(resolve=>setTimeout(resolve,10));
      }
    },
    busy:()=>Boolean(state.writer)||Object.values(state.parents).some(p=>!terminal.has(p.status)),
    snapshot:()=>copy(state),
  };
  return {references:0,api,shutdown(){
    for(const {signal,listener} of externalListeners.values())signal.removeEventListener('abort',listener);
    for(const controller of controls.values())controller.abort(new Error('registry_closed'));
    closed=true;store.close();
  }};
}
