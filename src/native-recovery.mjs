import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {nativeInvocation} from './native-hermes.mjs';
import {runManaged} from './process.mjs';
import {unlinked} from './project-store.mjs';

const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const canonical=value=>{const result=fs.realpathSync(value);if(!fs.statSync(result).isDirectory())throw Error('Invalid directory');return process.platform==='win32'?result.toLowerCase():result;};
function read(file){unlinked(file);const stat=fs.statSync(file);if(!stat.isFile()||stat.size>1024*1024)throw Error('Invalid native record');const bytes=fs.readFileSync(file);return {value:JSON.parse(bytes),hash:hash(bytes)};}

// Explicit read-only inspection of an existing admission. No prompt or recovery replay.
export const inspectNativeExecution=options=>queryNativeExisting('inspect',options);
export const stopNativeExecution=options=>queryNativeExisting('stop_existing',options);
async function queryNativeExisting(mode,{cwd,job,run=runManaged,invocation=nativeInvocation}={}){
  const unknown=reason=>({ok:false,status:'unknown',reason});
  try{
    if(job?.deadline!==null||typeof job.requestId!=='string'||!job.requestId||job.selectedWorkspaceRoot===undefined||typeof job.workspaceRoot!=='string')return unknown('missing_frozen_native_context');
    const workspace=job.selectedWorkspaceRoot,root=canonical(job.workspaceRoot);
    if(workspace!==null&&canonical(workspace)!==root)return unknown('workspace_mismatch');
    const home=path.join(cwd,'.agis','native-hermes'),stateFile=path.join(home,hash(job.requestId)+'.json');
    const key=workspace?hash(process.platform==='win32'?workspace.toLowerCase():workspace):null;
    const bindingFile=key?path.join(home,'bindings',key+'.json'):path.join(home,'conversation.json');
    const state=read(stateFile),binding=read(bindingFile),saved=state.value;
    if(typeof saved.session_id!=='string'||!saved.session_id||typeof saved.admission_id!=='string'||!saved.admission_id
      ||typeof binding.value.session_id!=='string'||binding.value.session_id!==saved.session_id
      ||typeof binding.value.session_key!=='string'||!binding.value.session_key
      ||typeof binding.value.profile!=='string'||!binding.value.profile
      ||canonical(binding.value.cwd)!==root
      ||job.nativeSession?.sessionId&&job.nativeSession.sessionId!==saved.session_id
      ||job.nativeSession?.taskId&&job.nativeSession.taskId!==saved.session_id
      ||job.nativeSession?.sessionKey&&job.nativeSession.sessionKey!==binding.value.session_key
      ||job.nativeSession?.profile&&job.nativeSession.profile!==binding.value.profile
      ||job.nativeSession?.workspaceRoot&&canonical(job.nativeSession.workspaceRoot)!==root)return unknown('native_binding_unavailable');
    const {python,script}=invocation();
    const result=await run(python,['-I','-X','utf8',script],{cwd,agentCall:false,windowsHide:true,timeoutMs:15000,input:JSON.stringify({mode,state_file:stateFile,binding_file:bindingFile,workspace_path:workspace}),stdio:['pipe','pipe','pipe']});
    if(!result.ok||read(stateFile).hash!==state.hash||read(bindingFile).hash!==binding.hash)return unknown('native_inspection_unconfirmed');
    const lines=String(result.text).split(/\r?\n/).filter(Boolean);if(lines.length!==1)return unknown('invalid_native_inspection');
    const proof=JSON.parse(lines[0]);
    if(proof.type!=='inspection'||proof.ok!==true||!['queued','started','terminal'].includes(proof.status)||proof.sessionId!==saved.session_id||proof.admissionId!==saved.admission_id||canonical(proof.workspaceRoot)!==root||typeof proof.gatewayInstanceId!=='string'||!proof.gatewayInstanceId||!Number.isSafeInteger(proof.gatewayEpoch)||proof.gatewayEpoch<0||saved.gateway_instance_id&&saved.gateway_instance_id!==proof.gatewayInstanceId||saved.authority_epoch!==undefined&&saved.authority_epoch!==proof.gatewayEpoch||saved.execution_generation!==undefined&&saved.execution_generation!==proof.executionGeneration)return unknown('native_authority_mismatch');
    if(proof.status==='terminal'&&(typeof proof.outcome!=='string'||!proof.outcome))return unknown('missing_native_outcome');
    if(proof.status==='started'&&(!Number.isSafeInteger(proof.executionGeneration)||proof.executionGeneration<0))return unknown('missing_execution_generation');
    return {
      ...proof,taskId:job.nativeSession?.taskId||saved.session_id,sessionKey:binding.value.session_key,profile:binding.value.profile,
      source:'native_gateway_inspection',controllerWorkId:job.id,stateHash:state.hash,bindingHash:binding.hash,
    };
  }catch{return unknown('native_inspection_unavailable');}
}
