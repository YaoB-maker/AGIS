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
// No bind HTTP endpoint. Only a host that already owns the admitted turn may bind.
// verifyCurrent must consult the real Gateway authority, never the model envelope.
export function createNativeToolBindings({verifyCurrent}={}){
  const bindings=new Map(),resolved=new WeakMap();let closed=false;
  return {
    bind(context,proof){
      if(closed||typeof verifyCurrent!=='function')throw dispatchError('context_unbound','Native Gateway proof resolver is not configured');
      const frozen=authority(proof);
      if(context?.sessionId!==frozen.sessionId||context?.admissionId!==frozen.admissionId||normalize(context.workspaceRoot)!==frozen.workspaceRoot||!context.controllerWorkId||!context.authorization?.id)throw dispatchError('context_mismatch','Host contract and native admission do not match');
      const {parentLease,parentSignal,...data}=context;
      const token=crypto.randomBytes(32).toString('hex');
      bindings.set(token,{context:structuredClone(data),parentLease,parentSignal,proof:frozen});return token;
    },
    async resolve(token,observed,{operation}={}){
      if(closed||typeof token!=='string')return null;
      const binding=bindings.get(token);if(!binding)return null;
      if(!operations.has(operation))throw dispatchError('invalid_request','Unknown native tool operation');
      const actual=source(observed);
      if(sourceFields.some(k=>actual[k]!==binding.proof[k]))throw dispatchError('context_mismatch','Plugin source differs from the bound native session');
      const live=await verifyCurrent(structuredClone(binding.proof));
      if(!live)throw dispatchError('context_unbound','Current Gateway authority is unavailable');
      const current=authority(live);
      if(authorityFields.some(k=>current[k]!==binding.proof[k]))throw dispatchError('stale_native_binding','Gateway authority or admission generation changed');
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
    revokeController(id){for(const [key,binding] of bindings)if(binding.context.controllerWorkId===id)bindings.delete(key);},
    close(){closed=true;bindings.clear();},
  };
}
