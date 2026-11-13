import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {policySnapshot} from './policy.mjs';

const OWNER='agis-dispatch';
const sourceFields=['sessionId','taskId','sessionKey','workspaceRoot','profile'];
const normalize=value=>{const root=fs.realpathSync.native(value);if(!fs.statSync(root).isDirectory())throw new Error('Native workspace is unavailable');return process.platform==='win32'?root.toLowerCase():root;};

function localEndpoint(value){
  let parsed;
  try{parsed=new URL(value);}catch{throw new Error('Native tool endpoint is invalid');}
  if(parsed.protocol!=='http:'||!['127.0.0.1','::1','[::1]'].includes(parsed.hostname)||parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash)throw new Error('Native tool endpoint must be loopback HTTP');
  return parsed.origin;
}

function nativeSource(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!sourceFields.includes(key))||sourceFields.some(key=>typeof value[key]!=='string'||!value[key]))throw new Error('Native session identity is incomplete');
  return {...value,workspaceRoot:normalize(value.workspaceRoot)};
}

export function nativeAuthorizationForJob(job){
  if(!job||typeof job.id!=='string'||!job.id)throw new Error('A parent job is required for native authorization');
  const policy=job.policy&&typeof job.policy==='object'?job.policy:policySnapshot();
  const policyHash=typeof policy.hash==='string'&&policy.hash?policy.hash:policySnapshot().hash;
  const maxCalls=policy.limits?.maxTasks??4;
  const maxActiveMs=policy.limits?.jobBudgetMs??900000;
  return {
    id:'native-'+job.id,revision:1,policyHash,allowedAdapters:[],
    allowedPaths:['.'],acceptance:['遵守当前用户请求、工作区规则和每个任务明确列出的验收标准'],
    maxTaskMs:maxActiveMs,maxCalls,maxActiveMs,verificationPolicy:'session',
  };
}

// The connection file is a short-lived capability for exactly one host-owned admission.
// It is written before prompt.submit so a fast first tool call can wait for authority instead
// of racing the admission receipt, and is removed on every normal terminal path.
export function createNativeDispatchHost({
  bindings,connectionFile,endpoint,startupInstance,
  authorizationForJob=nativeAuthorizationForJob,
}={}){
  if(!bindings||typeof bindings.bindPending!=='function'||typeof bindings.provision!=='function')throw new Error('Native bindings are required');
  if(typeof connectionFile!=='string'||!path.isAbsolute(connectionFile))throw new Error('Native connection file must be absolute');
  if(typeof startupInstance!=='string'||!startupInstance)throw new Error('Native host startup identity is required');
  const endpointOrigin=localEndpoint(endpoint),records=new Map();let closed=false;

  function owned(value){
    return value&&typeof value==='object'&&value.owner===OWNER&&value.startupInstance===startupInstance;
  }
  function readCurrent(){
    try{
      if(fs.lstatSync(connectionFile).isSymbolicLink())throw new Error('Native connection file cannot be a symlink');
      const value=JSON.parse(fs.readFileSync(connectionFile,'utf8'));
      return value&&typeof value==='object'&&!Array.isArray(value)?value:null;
    }catch(error){if(error.code==='ENOENT')return null;throw error;}
  }
  function removeOwned(token){
    const current=readCurrent();
    if(owned(current)&&(!token||current.toolToken===token))fs.unlinkSync(connectionFile);
  }
  function writeConnection(token){
    fs.mkdirSync(path.dirname(connectionFile),{recursive:true,mode:0o700});
    const current=readCurrent();
    if(current){
      if(!owned(current))throw new Error('Native connection file is owned by another process');
      fs.unlinkSync(connectionFile);
    }
    const temp=path.join(path.dirname(connectionFile),'.connection-'+crypto.randomUUID()+'.tmp');
    const data={version:1,owner:OWNER,startupInstance,endpoint:endpointOrigin,toolToken:token};
    try{
      fs.writeFileSync(temp,JSON.stringify(data),{encoding:'utf8',flag:'wx',mode:0o600});
      fs.renameSync(temp,connectionFile);
    }finally{try{fs.unlinkSync(temp);}catch{}}
  }

  function prepare({job,nativeSession,parentLease,parentSignal}={}){
    if(closed)throw new Error('Native dispatch host is closed');
    const source=nativeSource(nativeSession);
    const existing=records.get(job?.id);
    if(existing){
      if(sourceFields.some(key=>existing.source[key]!==source[key]))throw new Error('Native session changed while its connection was active');
      return {admissionHandshake:true};
    }
    if(records.size)throw new Error('A native connection is already bound to another job');
    const authorization=authorizationForJob(job);
    const context={
      controllerWorkId:job.id,sessionId:source.sessionId,workspaceRoot:source.workspaceRoot,
      authorization,callsUsed:0,activeMs:0,reservedMs:0,
      ...(parentLease?{parentLease}:{}),...(parentSignal?{parentSignal}:{}),
    };
    const token=bindings.bindPending(context,Object.fromEntries(sourceFields.map(key=>[key,source[key]])));
    try{writeConnection(token);}catch(error){bindings.revokeController(job.id);throw error;}
    records.set(job.id,{token,source});return {admissionHandshake:true};
  }

  function authorize({jobId,proof}={}){
    if(closed)throw new Error('Native dispatch host is closed');
    const record=records.get(jobId);if(!record)throw new Error('No pending native admission is bound to this job');
    bindings.provision(record.token,{...proof,controllerWorkId:jobId});
    return {ok:true};
  }

  function revokeController(jobId){
    const record=records.get(jobId),errors=[];
    if(record){
      records.delete(jobId);
      try{removeOwned(record.token);}catch(error){errors.push(error);}
    }
    try{bindings.revokeController(jobId);}catch(error){errors.push(error);}
    if(errors.length)throw errors[0];
  }

  function close(){
    if(closed)return;closed=true;
    for(const [jobId,record] of records){records.delete(jobId);try{removeOwned(record.token);}catch{}bindings.revokeController(jobId);}
    try{const current=readCurrent();if(owned(current))fs.unlinkSync(connectionFile);}catch{}
  }

  return {prepare,authorize,revokeController,close};
}
