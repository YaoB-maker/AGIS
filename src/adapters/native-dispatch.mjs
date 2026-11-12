import crypto from 'node:crypto';
import {ADAPTERS} from './registry.mjs';
import {renderTaskPrompt,renderVerificationPrompt} from '../contract.mjs';
import {sanitizeExecutionResult,redactDiagnostics} from '../diagnostics.mjs';

async function resolveWithSignal(resolver,adapterId,details,signal){
  signal?.throwIfAborted();
  if(!resolver)return undefined;
  let onAbort;
  try{
    const cancelled=new Promise((_,reject)=>{
      onAbort=()=>reject(signal.reason||new Error('Cancelled'));
      signal?.addEventListener('abort',onAbort,{once:true});
    });
    return await Promise.race([Promise.resolve().then(()=>{signal?.throwIfAborted();return resolver(adapterId,{...details,signal});}),cancelled]);
  }finally{signal?.removeEventListener('abort',onAbort);}
}
// The identity resolver is host code. It must bind proof to this invocation, never accept model claims.
export async function runNativeDispatch({task,authorization,resolveIdentity,adapters=ADAPTERS,signal}){
  task=structuredClone(task);
  const invocation={
    id:crypto.randomUUID(),adapterId:task.adapterId,mode:'new_native_call',startedAt:null,finishedAt:null,
    outcome:'not_started',verificationStatus:'not_verified',
    identity:{adapterId:task.adapterId,identityVerified:false,modelId:null,providerId:null,accountId:null},
    pid:null,nativeSessionId:null,processExited:false,treeExitConfirmed:false,
  };
  const reject=(reason,error)=>({ok:false,text:'',reason,error,invocation});
  const selected=adapters.find(adapter=>adapter.id===task.adapterId);
  if(!selected?.nativeDispatch?.supported||typeof selected.run!=='function')return reject('unsupported_adapter','Adapter does not support native dispatch');
  const role=task.role||'execute';
  if(!selected.roleCapabilities?.includes(role))return reject('invalid_role','Native role is not supported');
  const policy=authorization?.verificationPolicy||'identity';
  if(!['identity','session'].includes(policy))return reject('invalid_verification_policy','Unknown frozen verification policy');
  let proof;
  try{proof=await resolveWithSignal(resolveIdentity,task.adapterId,{invocationId:invocation.id,taskId:task.id},signal);}
  catch(error){
    if(signal?.aborted)return {...reject('cancelled_before_start','Cancelled before native invocation'),cancelled:true};
    return reject('identity_unavailable',redactDiagnostics(error.message));
  }
  const verified=proof?.adapterId===task.adapterId&&proof.identityVerified===true&&proof.source==='host_bound_native'&&proof.invocationId===invocation.id
    &&['observationId','modelId','providerId','accountId'].every(key=>typeof proof[key]==='string'&&proof[key].length>0);
  if(policy==='identity'&&!verified)return reject('identity_unverified','Strict native dispatch requires a host-bound execution identity');
  if(verified)invocation.identity={
    adapterId:task.adapterId,identityVerified:true,source:proof.source,observationId:proof.observationId,
    modelId:proof.modelId,providerId:proof.providerId,accountId:proof.accountId,
  };
  if(signal?.aborted)return {...reject('cancelled_before_start','Cancelled before native invocation'),cancelled:true};
  invocation.startedAt=new Date().toISOString();
  try{
    const windowsWritingGuidance = process.platform === 'win32' && task.adapterId === 'codex'
      ? [
        'Windows PowerShell 文件写入优先使用 Set-Content 等标准 cmdlet；受限语言模式可能拒绝 .NET 静态文件方法。',
        '按本任务指定的路径和内容使用 -LiteralPath；按验收要求选择 -Encoding，需要无末尾换行时使用 -NoNewline。',
        '仅含 ASCII 字符的内容可以使用 -Encoding ascii；包含中文等字符时按任务要求选择 UTF-8 编码并核对 BOM。',
        '遇到权限拒绝时按原契约报告具体错误。',
      ].join('\n')
      : '';
    const prompt=role==='verify'?renderVerificationPrompt(task):renderTaskPrompt(task,windowsWritingGuidance);
    const options={prompt,cwd:task.cwd,timeoutMs:task.budgetMs,signal};
    // New dispatch inherits the existing CLI's permission policy; legacy adapter defaults remain separate.
    if(task.adapterId==='claude')options.permissionMode=null;
    const result=sanitizeExecutionResult(await selected.run(options));
    if(!result||typeof result!=='object')throw new Error('Native adapter returned no execution receipt');
    invocation.pid=Number.isInteger(result.raw?.pid)?result.raw.pid:null;
    invocation.nativeSessionId=typeof result.raw?.response?.session_id==='string'?redactDiagnostics(result.raw.response.session_id):null;
    invocation.processExited=result.raw?.processExited===true;
    invocation.treeExitConfirmed=result.raw?.treeExitConfirmed===true;
    invocation.outcome=result.interrupted?'execution_unknown':result.cancelled?'cancelled':result.timedOut?'failed':result.ok?'succeeded':'failed';
    invocation.finishedAt=result.interrupted?null:new Date().toISOString();
    return {...result,invocation};
  }catch(error){
    invocation.outcome='execution_unknown';
    return {ok:false,text:'',interrupted:true,error:redactDiagnostics(error.message),invocation};
  }
}
