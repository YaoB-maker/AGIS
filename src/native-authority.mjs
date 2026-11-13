import {inspectNativeExecution} from './native-recovery.mjs';

const sourceFields=['sessionId','taskId','sessionKey','workspaceRoot','profile'];
const terminalJobStatuses=new Set(['succeeded','failed','cancelled','interrupted']);

function validText(value){return typeof value==='string'&&value.length>0;}
const sameSource=(left,right,key)=>key==='workspaceRoot'&&process.platform==='win32'
  ?left.toLowerCase()===right.toLowerCase()
  :left===right;

// Resolve authority from the live Gateway receipt for every native-tool request.
// The frozen host binding supplies the expected session source; the inspection supplies
// the current admission, workspace, Gateway instance and generation.
export function createNativeAuthorityVerifier({
  cwd,getJob,getNativeContext,inspectNative=inspectNativeExecution,
}={}){
  if(typeof cwd!=='string'||!cwd)throw new Error('Native authority workspace is required');
  if(typeof getJob!=='function'||typeof getNativeContext!=='function'||typeof inspectNative!=='function'){
    throw new Error('Native authority host lookup is required');
  }
  return async function verifyCurrent(frozen){
    if(!frozen||typeof frozen!=='object'||!validText(frozen.controllerWorkId))return null;
    const job=getJob(frozen.controllerWorkId);
    const context=getNativeContext(frozen.controllerWorkId);
    if(!job||job.readOnly||job.deadline!==null||terminalJobStatuses.has(job.status)||job.finishedAt||!context)return null;
    if(context.jobId!==job.id||context.requestId!==job.requestId)return null;
    const expected=context.nativeSession;
    if(!expected||sourceFields.some(key=>!validText(expected[key])))return null;
    if(sourceFields.some(key=>!sameSource(expected[key],frozen[key],key)))return null;
    const proof=await inspectNative({cwd,job:{...job,...context,id:job.id}});
    if(!proof||proof.ok!==true||!['started','terminal'].includes(proof.status))return null;
    if(sourceFields.some(key=>!sameSource(proof[key],expected[key],key)))return null;
    return {
      ...Object.fromEntries(sourceFields.map(key=>[key,expected[key]])),
      admissionId:proof.admissionId,
      gatewayInstanceId:proof.gatewayInstanceId,
      gatewayEpoch:proof.gatewayEpoch,
      executionGeneration:proof.executionGeneration,
      status:proof.status,
      controllerWorkId:job.id,
    };
  };
}
