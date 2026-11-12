// 派发设置：按工作区保存可派发的 Agent、相对路径与调用上限，并在保存时冻结主机授权。
// 设置只存工作台 `.agis/`，绝不写入被选工作区，也不经链接透写。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {ADAPTERS} from './adapters/registry.mjs';
import {normalizeDispatchPath} from './dispatch-contract.mjs';
import {normalizeNativeAuthorizationPolicy} from './native-authorization-policy.mjs';
import {policySnapshot} from './policy.mjs';

const DEFAULT_ACCEPTANCE='遵守当前用户请求、工作区规则和每个任务明确列出的验收标准';
const invalid=message=>Object.assign(new Error(message),{statusCode:400});
const conflict=message=>Object.assign(new Error(message),{statusCode:409});

export function availableDispatchAdapters(){
  // 只有声明支持原生派发的适配器才能进入设置；注册表里的其他模型入口不参与派发。
  return ADAPTERS.filter(adapter=>adapter.nativeDispatch?.supported===true).map(adapter=>adapter.id).sort();
}

function resolveWorkspace(workspace){
  if(typeof workspace!=='string'||!workspace)throw invalid('工作区路径无效');
  let resolved;
  try{resolved=fs.realpathSync.native(workspace);}catch{throw invalid('工作区目录不存在');}
  if(!fs.statSync(resolved).isDirectory())throw invalid('工作区必须是目录');
  return resolved;
}

function workspaceKey(resolved){
  const normalized=process.platform==='win32'?resolved.toLowerCase():resolved;
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function stateDir(cwd){return path.join(cwd,'.agis','workspace-dispatch-settings');}

function checkStateDir(cwd){
  for(const target of [path.join(cwd,'.agis'),stateDir(cwd)]){
    let stat;
    try{stat=fs.lstatSync(target);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    if(stat.isSymbolicLink())throw invalid('工作台状态目录不能是链接');
  }
}

function stateFile(cwd,key){return path.join(stateDir(cwd),key+'.json');}

function readState(cwd,key){
  let raw;
  try{raw=fs.readFileSync(stateFile(cwd,key),'utf8');}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
  let value;
  try{value=JSON.parse(raw);}catch{throw conflict('工作区派发设置文件损坏，请检查 '+stateFile(cwd,key));}
  if(!value||value.version!==1||!Number.isSafeInteger(value.revision)||!value.policy||typeof value.policy!=='object')throw conflict('工作区派发设置文件损坏，请检查 '+stateFile(cwd,key));
  return value;
}

function view(cwd,workspace,state){
  const limits=policySnapshot().limits;
  return {
    workspace,
    revision:state?.revision??0,
    allowedAdapters:[...(state?.allowedAdapters||[])],
    allowedPaths:[...(state?.allowedPaths||[])],
    maxCalls:state?.maxCalls??limits.maxTasks,
    maxCallsLimit:limits.maxTasks,
    availableAdapters:availableDispatchAdapters(),
  };
}

export function readWorkspaceDispatchSettings(cwd,workspace){
  const resolved=resolveWorkspace(workspace);
  return view(cwd,resolved,readState(cwd,workspaceKey(resolved)));
}

// 任何读取失败都按未授权处理，绝不放大派发权限。
export function workspaceDispatchAuthorization(cwd,workspace){
  try{
    const resolved=resolveWorkspace(workspace);
    const state=readState(cwd,workspaceKey(resolved));
    return state?.policy?structuredClone(state.policy):null;
  }catch{return null;}
}

export function saveWorkspaceDispatchSettings(cwd,workspace,input){
  const resolved=resolveWorkspace(workspace);
  if(!input||typeof input!=='object'||Array.isArray(input))throw invalid('派发设置必须是 JSON 对象');
  const extra=Object.keys(input).filter(key=>!['workspace','revision','allowedAdapters','allowedPaths','maxCalls'].includes(key));
  if(extra.length)throw invalid('派发设置包含未知字段：'+extra.join(', '));
  if(typeof input.workspace!=='string'||!input.workspace)throw invalid('派发设置缺少工作区');
  const key=workspaceKey(resolved);
  if(workspaceKey(resolveWorkspace(input.workspace))!==key)throw conflict('派发设置与当前所选工作区不一致');
  if(!Number.isSafeInteger(input.revision)||input.revision<0)throw invalid('派发设置的版本号无效');
  if(!Array.isArray(input.allowedAdapters)||!Array.isArray(input.allowedPaths))throw invalid('allowedAdapters 与 allowedPaths 必须是数组');
  checkStateDir(cwd);
  const known=new Set(availableDispatchAdapters()),adapters=new Set();
  for(const item of input.allowedAdapters){
    if(typeof item!=='string'||!known.has(item))throw invalid('不允许的 Agent：'+String(item));
    adapters.add(item);
  }
  if(adapters.size!==input.allowedAdapters.length)throw invalid('allowedAdapters 不得重复');
  const paths=[];
  for(const item of input.allowedPaths){
    if(typeof item!=='string'||!item.trim()||item.trim()!==item)throw invalid('任务路径必须是去除首尾空白的相对路径');
    try{paths.push(normalizeDispatchPath(item,resolved));}
    catch(error){throw invalid(error.message);}
  }
  if(new Set(paths).size!==paths.length)throw invalid('allowedPaths 不得重复');
  if(adapters.size&&!paths.length)throw invalid('允许 Agent 时必须同时提供任务路径');
  if(!adapters.size&&paths.length)throw invalid('停用 Agent 时必须同时清空任务路径');
  const limits=policySnapshot().limits;
  if(!Number.isSafeInteger(input.maxCalls)||input.maxCalls<1||input.maxCalls>limits.maxTasks)throw invalid(`调用上限必须是 1-${limits.maxTasks} 之间的整数`);
  fs.mkdirSync(stateDir(cwd),{recursive:true});
  const file=stateFile(cwd,key),lock=file+'.lock',temp=file+'.'+crypto.randomUUID()+'.tmp';
  let locked=false;
  try{
    try{fs.mkdirSync(lock);}
    catch(lockError){
      if(lockError.code!=='EEXIST')throw lockError;
      let stale=true;
      try{stale=Date.now()-fs.statSync(lock).mtimeMs>15000;}catch{}
      if(!stale)throw conflict('同一工作区的派发设置正在保存，请稍后重试');
      fs.rmdirSync(lock);fs.mkdirSync(lock);
    }
    locked=true;
    const current=readState(cwd,key),revision=current?current.revision:0;
    if(input.revision!==revision)throw conflict('派发设置已被其他保存更新，请刷新后重试');
    let policy;
    try{policy=normalizeNativeAuthorizationPolicy({
      version:1,id:'workspace-'+workspaceKey(resolved).slice(0,16),
      revision:revision+1,
      allowedAdapters:[...adapters].sort(),
      allowedPaths:paths.sort(),
      acceptance:[DEFAULT_ACCEPTANCE],
      maxTaskMs:limits.jobBudgetMs,
      maxCalls:input.maxCalls,
      maxActiveMs:limits.jobBudgetMs,
      verificationPolicy:'session',
    },{allowDisabled:true});}
    catch(error){throw invalid(error.message);}
    const state={version:1,workspace:resolved,revision:policy.revision,allowedAdapters:[...policy.allowedAdapters],allowedPaths:[...policy.allowedPaths],maxCalls:policy.maxCalls,policy};
    fs.writeFileSync(temp,JSON.stringify(state,null,2),{encoding:'utf8',flag:'wx'});
    fs.renameSync(temp,file);
    return view(cwd,resolved,state);
  }finally{
    if(locked){try{fs.rmdirSync(lock);}catch{}}
    try{fs.unlinkSync(temp);}catch{}
  }
}
