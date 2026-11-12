// Protocol v1: Hermes chooses the worker; the host validates a previously approved context.
// This internal API does not authenticate a network request. Never construct context from model args.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ADAPTERS,localAdapterHealth} from './adapters/registry.mjs';
import {prepareTaskPlan} from './task-plan.mjs';

export const DISPATCH_PROTOCOL_VERSION=1;
export const MAX_DISPATCH_CONTRACT_BYTES=256000;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const validId=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,149}$/.test(value);
export function dispatchError(code,message){return Object.assign(new Error(message),{code,statusCode:409});}
const fail=(code,message)=>{throw dispatchError(code,message);};
function keys(value,allowed){if(!object(value)||Object.keys(value).some(key=>!allowed.includes(key)))fail('invalid_request','Unexpected dispatch fields');}
function strings(value,label,{empty=false}={}){if(!Array.isArray(value)||(!empty&&!value.length)||value.length>100||value.some(v=>typeof v!=='string'||!v.trim()||v.length>10000))fail('invalid_request',`Invalid ${label}`);return [...new Set(value.map(v=>v.trim()))];}
function positive(value,code,label){if(!Number.isSafeInteger(value)||value<=0)fail(code,`Invalid ${label}`);return value;}
function scope(value){
  if(typeof value!=='string'||!value||value.length>1000)fail('invalid_scope','Invalid task path');
  const raw=value.replace(/\\/g,'/');
  if(raw==='.')return raw;
  const parts=raw.replace(/\/$/,'').split('/');
  if(parts.some(part=>!part||part==='.'||part==='..'||/[. ]$/.test(part)||/[\x00-\x1f\x7f:*?<>"|%]/.test(part)||/^\.env(?:\.|$)/i.test(part)||/^(?:\.git|\.agis|runs|node_modules|\.ssh|\.aws|\.azure|\.codex|\.agents)$/i.test(part)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))fail('invalid_scope','Task paths must be explicit public project-relative paths');
  return parts.join('/');
}
function within(child,parent){const a=process.platform==='win32'?child.toLowerCase():child;const b=process.platform==='win32'?parent.toLowerCase():parent;return b==='.'||a===b||a.startsWith(b+'/');}
function noLinks(root,relative){let current=root;for(const part of relative.split('/')){if(part==='.')continue;current=path.join(current,part);try{if(fs.lstatSync(current).isSymbolicLink())fail('invalid_scope','Linked task paths are not allowed');}catch(error){if(error.code!=='ENOENT')throw error;}}}
export function normalizeDispatchPath(value, workspaceRoot) {
  const relative = scope(value);
  if (workspaceRoot) noLinks(workspaceRoot, relative);
  return relative;
}
function stable(value){if(Array.isArray(value))return value.map(stable);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));return value;}
export function prepareDispatch(input,context,{adapters=ADAPTERS}={}){
  keys(input,['protocolVersion','requestId','authorizationId','tasks']);
  if(input.protocolVersion!==DISPATCH_PROTOCOL_VERSION)fail('unsupported_protocol','Unsupported dispatch protocol');
  if(!validId(input.requestId))fail('invalid_request','requestId is required');
  if(!object(context)||!['controllerWorkId','sessionId','admissionId'].every(key=>validId(context[key]))||typeof context.workspaceRoot!=='string'||!path.isAbsolute(context.workspaceRoot)||!object(context.authorization))fail('invalid_context','A host-bound controller/session/admission/workspace is required');
  const approval=context.authorization;
  if(!validId(approval.id)||!Number.isSafeInteger(approval.revision)||approval.revision<1||typeof approval.policyHash!=='string'||!approval.policyHash)fail('invalid_context','Invalid host authorization snapshot');
  if(input.authorizationId!==approval.id)fail('authorization_mismatch','Authorization does not match host context');
  let root;try{root=fs.realpathSync.native(context.workspaceRoot);if(!fs.statSync(root).isDirectory())throw Error();}catch{fail('invalid_context','Workspace is unavailable');}
  const allowedAdapters=strings(approval.allowedAdapters,'authorized adapters');
  const allowedPaths=strings(approval.allowedPaths,'authorized paths').map(scope);
  const acceptance=strings(approval.acceptance,'authorized acceptance');
  const maxTaskMs=positive(approval.maxTaskMs,'invalid_context','maxTaskMs');
  const maxCalls=positive(approval.maxCalls,'invalid_context','maxCalls');
  const maxActiveMs=positive(approval.maxActiveMs,'invalid_context','maxActiveMs');
  for(const key of ['callsUsed','activeMs','reservedMs'])if(!Number.isSafeInteger(context[key])||context[key]<0)fail('invalid_context',`Invalid ${key}`);
  if(!Array.isArray(input.tasks)||!input.tasks.length||input.tasks.length>4)fail('invalid_plan','Dispatch requires 1-4 explicit tasks');
  if(context.callsUsed+input.tasks.length>maxCalls)fail('budget_exhausted','Insufficient call budget');
  const ids=new Set();
  const tasks=input.tasks.map(spec=>{
    keys(spec,['id','role','goal','adapterId','allowedPaths','acceptance','dependsOn','budgetMs','sourceTaskIds']);
    if(!validId(spec.id)||spec.id.length>29||/-r\d+$/.test(spec.id)||! /^[a-z0-9][a-z0-9_-]*$/.test(spec.id)||ids.has(spec.id))fail('invalid_plan','Invalid or duplicate task ID');
    ids.add(spec.id);
    if(typeof spec.goal!=='string'||spec.goal.trim().length<10||spec.goal.length>30000)fail('invalid_request','Task goal must be a string of 10-30000 characters');
    const adapter=adapters.find(a=>a.id===spec.adapterId);
    if(!adapter||!allowedAdapters.includes(spec.adapterId)||spec.adapterId==='auto')fail('invalid_adapter','An explicit authorized adapter is required');
    if(!['execute','verify'].includes(spec.role)||!adapter.roleCapabilities?.includes(spec.role))fail('invalid_role','Unsupported task role');
    const paths=strings(spec.allowedPaths,'task paths').map(scope);
    if(paths.some(rel=>!allowedPaths.some(base=>within(rel,base))))fail('invalid_scope','Task scope exceeds authorization');
    for(const rel of paths)noLinks(root,rel);
    const budgetMs=positive(spec.budgetMs,'budget_exhausted','task budget');
    if(budgetMs>maxTaskMs)fail('budget_exhausted','Task budget exceeds approved limit');
    const dependsOn=strings(spec.dependsOn,'dependencies',{empty:true});
    if(dependsOn.some(id=>!validId(id)))fail('invalid_plan','Invalid dependency ID');
    const sourceTaskIds=spec.sourceTaskIds===undefined?[]:strings(spec.sourceTaskIds,'source tasks',{empty:true});
    if(spec.role==='execute'&&sourceTaskIds.length)fail('invalid_plan','Execute tasks cannot claim verification sources');
    let task;
    try{[task]=prepareTaskPlan([{id:spec.id,title:spec.goal,goal:spec.goal,adapterId:spec.adapterId,allowedPaths:paths,acceptance:[...new Set([...acceptance,...strings(spec.acceptance,'task acceptance')])],budgetMs}],{cwd:root,allowedAdapters,maxBudgetMs:maxTaskMs});}
    catch(error){fail('invalid_plan',error.message);}
    return {...task,role:spec.role,dependsOn,sourceTaskIds};
  });
  if(tasks.reduce((sum,t)=>sum+t.budgetMs,0)+context.activeMs+context.reservedMs>maxActiveMs)fail('budget_exhausted','Insufficient cumulative active-time budget');
  const byId=new Map(tasks.map(t=>[t.id,t]));
  const visit=(id,visiting=new Set(),done=new Set())=>{
    if(visiting.has(id))fail('invalid_plan','Dependency cycle');
    if(done.has(id))return;
    const task=byId.get(id);if(!task)fail('invalid_plan','Unknown dependency');
    visiting.add(id);for(const dep of task.dependsOn)visit(dep,visiting,done);visiting.delete(id);done.add(id);
  };
  for(const task of tasks)visit(task.id);
  function ancestors(id){const found=new Set();const stack=[...byId.get(id).dependsOn];while(stack.length){const next=stack.pop();if(found.has(next))continue;found.add(next);stack.push(...byId.get(next).dependsOn);}return found;}
  const sourceManifests={};
  for(const task of tasks)if(task.role==='verify'){
    if(!task.sourceTaskIds.length)fail('invalid_plan','Verification must reference execution sources');
    const before=ancestors(task.id);
    for(const id of task.sourceTaskIds){const source=byId.get(id)||context.sourceTasks?.[id];if(!source||source.role!=='execute')fail('invalid_plan','Unknown execution source');if(byId.has(id)){if(!before.has(id))fail('invalid_plan','Verification must depend on its execution source');}else {if(source.controllerWorkId!==context.controllerWorkId||source.status!=='succeeded'||typeof source.manifestHash!=='string'||!source.manifestHash)fail('invalid_plan','Source is not a completed host-owned execution');sourceManifests[id]=source.manifestHash;}}
  }
  const contract={protocolVersion:1,requestId:input.requestId,controllerWorkId:context.controllerWorkId,sessionId:context.sessionId,admissionId:context.admissionId,workspaceRoot:root,authorization:structuredClone(approval),sourceManifests,tasks};
  if(Buffer.byteLength(JSON.stringify(contract))>MAX_DISPATCH_CONTRACT_BYTES)fail('contract_too_large','Contract exceeds the wire limit; split tasks without reducing the authorized acceptance');
  return {...contract,fingerprint:createHash('sha256').update(JSON.stringify(stable(contract))).digest('hex')};
}

export function dispatchCapabilities({adapters=ADAPTERS,inspect=localAdapterHealth}={}){
  return {protocolVersion:1,maxTasks:4,maxContractBytes:MAX_DISPATCH_CONTRACT_BYTES,selection:'explicit_authorized_adapter',adapters:adapters.filter(a=>a.roleCapabilities?.some(role=>['execute','verify'].includes(role))).map(a=>{
    let health;try{health=inspect(a);}catch{health=null;}
    return {id:a.id,roles:[...a.roleCapabilities],strengths:[...(a.strengths||[])],nativeDispatch:a.nativeDispatch?structuredClone(a.nativeDispatch):{supported:false},installation:{status:health?.installation?.status||'unknown'},connection:{status:'untested'},actualCall:{status:'untested'},identityVerified:false,modelId:null,accountId:null};
  })};
}
