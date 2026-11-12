import crypto from 'node:crypto';
import fs from 'node:fs';
import {dispatchError} from './dispatch-contract.mjs';

const sourceFields=['sessionId','taskId','sessionKey','workspaceRoot','profile'];
const authorityFields=[...sourceFields,'admissionId','gatewayInstanceId','gatewayEpoch','executionGeneration'];
const operations=new Set(['capabilities','dispatch','status','wait','cancel']);
const normalize=value=>{const root=fs.realpathSync(value);return process.platform==='win32'?root.toLowerCase():root;};
function source(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!sourceFields.includes(k))||sourceFields.some(k=>typeof value[k]!=='string'||!value[k]||value[k].length>2000))throw dispatchError('context_unbound','Native host invocation context is incomplete');
  return {...value,workspaceRoot:normalize(value.workspaceRoot)};
}
function authority(value){
  const observed=source(Object.fromEntries(sourceFields.map(k=>[k,value?.[k]])));
  if(['admissionId','gatewayInstanceId'].some(k=>typeof value[k]!=='string'||!value[k])||['gatewayEpoch','executionGeneration'].some(k=>!Number.isSafeInteger(value[k])||value[k]<0)||!['started','terminal'].includes(value.status))throw dispatchError('context_unbound','An authoritative native receipt is required');
  return {...observed,...Object.fromEntries(authorityFields.slice(sourceFields.length).map(k=>[k,value[k]])),status:value.status};
}
function pendingContext(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.controllerWorkId!=='string'||!value.controllerWorkId||typeof value.sessionId!=='string'||!value.sessionId||typeof value.workspaceRoot!=='string'||!value.authorization?.id)throw dispatchError('invalid_context','A host-owned pending admission is required');
  const {parentLease,parentSignal,...data}=value;
  return {
    ...structuredClone(data),workspaceRoot:normalize(value.workspaceRoot),
    ...(parentLease?{parentLease}:{}),...(parentSignal?{parentSignal}:{}),
  };
}
// No bind HTTP endpoint. Only a host that already owns the admitted turn may bind.
// verifyCurrent must consult the real Gateway authority, never the model envelope.
export function createNativeToolBindings({verifyCurrent,pendingTimeoutMs=5000}={}){
  const bindings=new Map(),resolved=new WeakMap();let closed=false;
  const settleWaiters=(record,error)=>{
    for(const waiter of record.waiters){clearTimeout(waiter.timer);error?waiter.reject(error):waiter.resolve();}
    record.waiters.clear();
  };
  const waitReady=(record,token)=>new Promise((resolve,reject)=>{
    if(record.proof){resolve();return;}
    const waiter={resolve,reject,timer:null};
    waiter.timer=setTimeout(()=>{
      if(record.waiters.delete(waiter))reject(dispatchError('context_unbound','Native admission proof was not provisioned'));
    },pendingTimeoutMs);
    record.waiters.add(waiter);
  });
  function bindPending(context,observed){
    if(closed||typeof verifyCurrent!=='function')throw dispatchError('context_unbound','Native Gateway proof resolver is not configured');
    const frozenContext=pendingContext(context),expected=source(observed);
    if(frozenContext.sessionId!==expected.sessionId||frozenContext.workspaceRoot!==expected.workspaceRoot)throw dispatchError('context_mismatch','Host contract and native session do not match');
    const {parentLease,parentSignal,...data}=frozenContext;
    const token=crypto.randomBytes(32).toString('hex');
    bindings.set(token,{context:structuredClone(data),expected,parentLease,parentSignal,proof:null,waiters:new Set()});
    return token;
  }
  function provision(token,proof){
    if(closed||typeof token!=='string')throw dispatchError('context_unbound','Native binding is unavailable');
    const record=bindings.get(token);if(!record)throw dispatchError('context_unbound','Native binding is unavailable');
    const current=authority(proof);
    if(current.sessionId!==record.expected.sessionId||current.workspaceRoot!==record.expected.workspaceRoot||[...sourceFields].some(key=>current[key]!==record.expected[key]))throw dispatchError('context_mismatch','Native admission differs from the pending host session');
    if(record.context.sessionId!==current.sessionId||record.context.controllerWorkId!==(proof.controllerWorkId||record.context.controllerWorkId))throw dispatchError('context_mismatch','Native admission belongs to another host controller');
    if(record.proof){
      if(authorityFields.some(key=>record.proof[key]!==current[key]))throw dispatchError('request_conflict','Native admission proof was already frozen');
      return;
    }
    record.proof=current;
    record.context={...record.context,admissionId:current.admissionId};
    settleWaiters(record);
  }
  return {
    bindPending,
    bind(context,proof){
      const frozen=authority(proof);
      const source={...Object.fromEntries(sourceFields.map(key=>[key,frozen[key]]))};
      const token=bindPending(context,source);
      provision(token,{...frozen,controllerWorkId:context.controllerWorkId});
      return token;
    },
    provision,
    async resolve(token,observed,{operation}={}){
      if(closed||typeof token!=='string')return null;
      const binding=bindings.get(token);if(!binding)return null;
      if(!operations.has(operation))throw dispatchError('invalid_request','Unknown native tool operation');
      const actual=source(observed);
      if(sourceFields.some(k=>actual[k]!==binding.expected[k]))throw dispatchError('context_mismatch','Plugin source differs from the pending native session');
      await waitReady(binding,token);
      if(closed||bindings.get(token)!==binding||!binding.proof)throw dispatchError('context_unbound','Native binding was revoked');
      const live=await verifyCurrent({...structuredClone(binding.proof),controllerWorkId:binding.context.controllerWorkId});
      if(!live)throw dispatchError('context_unbound','Current Gateway authority is unavailable');
      const current=authority(live);
      if(authorityFields.some(k=>current[k]!==binding.proof[k]))throw dispatchError('stale_native_binding','Gateway authority or admission generation changed');
      if(live.controllerWorkId&&live.controllerWorkId!==binding.context.controllerWorkId)throw dispatchError('context_mismatch','Gateway authority belongs to another host controller');
      // A revoke while proof was in flight must take effect before dispatch.
      if(closed||bindings.get(token)!==binding)return null;
      if(operation==='dispatch'&&(current.status!=='started'||binding.parentSignal?.aborted))throw dispatchError('parent_stopped','Native parent no longer accepts dispatch');
      const context={...structuredClone(binding.context),...(binding.parentLease?{parentLease:binding.parentLease}:{}),...(binding.parentSignal?{parentSignal:binding.parentSignal}:{})};
      resolved.set(context,{binding,token,status:current.status});return context;
    },
    assertCurrent(context,{operation}={}){
      const record=resolved.get(context);
      if(closed||!record||bindings.get(record.token)!==record.binding)throw dispatchError('context_unbound','Native binding was revoked');
      if(operation==='dispatch'&&(record.status!=='started'||record.binding.parentSignal?.aborted))throw dispatchError('parent_stopped','Parent no longer accepts dispatch');
    },
    revokeController(id){
      for(const [key,binding] of bindings)if(binding.context.controllerWorkId===id){
        bindings.delete(key);
        settleWaiters(binding,dispatchError('context_unbound','Native binding was revoked'));
      }
    },
    close(){
      closed=true;
      for(const binding of bindings.values())settleWaiters(binding,dispatchError('context_unbound','Native binding was revoked'));
      bindings.clear();
    },
  };
}
