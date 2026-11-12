import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {policySnapshot} from './policy.mjs';

const MAX_FILE_BYTES=65536;
const FIELDS=['version','id','revision','allowedAdapters','allowedPaths','acceptance','maxTaskMs','maxCalls','maxActiveMs','verificationPolicy'];
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function text(value,label,max=30000){
  if(typeof value!=='string'||!value.trim()||value.length>max||/[\x00-\x1f\x7f]/.test(value)){
    throw new Error(`原生分发授权 ${label} 无效`);
  }
  return value;
}

function strings(value,label,{maxItems=64,maxLength=30000,allowEmpty=false}={}){
  if(!Array.isArray(value)||!allowEmpty&&value.length===0||value.length>maxItems)throw new Error(`原生分发授权 ${label} 无效`);
  const output=value.map((item,index)=>text(item,`${label}[${index}]`,maxLength));
  if(new Set(output).size!==output.length)throw new Error(`原生分发授权 ${label} 不得重复`);
  return output;
}

function integer(value,label,min,max){
  if(!Number.isSafeInteger(value)||value<min||value>max)throw new Error(`原生分发授权 ${label} 无效`);
  return value;
}

export function normalizeNativeAuthorizationPolicy(value,{allowDisabled=false}={}){
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('原生分发授权必须是 JSON 对象');
  const extra=Object.keys(value).filter(key=>!FIELDS.includes(key));
  if(extra.length)throw new Error(`原生分发授权包含未知字段：${extra.join(', ')}`);
  if(value.version!==1)throw new Error('原生分发授权版本必须为 1');
  if(typeof value.id!=='string'||!ID.test(value.id))throw new Error('原生分发授权 id 无效');
  const revision=integer(value.revision,'revision',1,Number.MAX_SAFE_INTEGER);
  const allowedAdapters=strings(value.allowedAdapters,'allowedAdapters',{maxItems:16,maxLength:200,allowEmpty:allowDisabled});
  const allowedPaths=strings(value.allowedPaths,'allowedPaths',{maxItems:64,maxLength:2000,allowEmpty:allowDisabled&&!allowedAdapters.length}).map(item=>{
    if(path.isAbsolute(item)||item.includes('\\')&&process.platform!=='win32')throw new Error('原生分发授权 allowedPaths 必须是项目相对路径');
    return item;
  });
  const acceptance=strings(value.acceptance,'acceptance',{maxItems:64,maxLength:6000});
  const policy=policySnapshot();
  const maxTaskMs=integer(value.maxTaskMs,'maxTaskMs',1,policy.limits.jobBudgetMs);
  const maxCalls=integer(value.maxCalls,'maxCalls',1,policy.limits.maxTasks);
  const maxActiveMs=integer(value.maxActiveMs,'maxActiveMs',maxTaskMs,policy.limits.jobBudgetMs);
  if(!['identity','session'].includes(value.verificationPolicy))throw new Error('原生分发授权 verificationPolicy 无效');
  const normalized={
    id:value.id,revision,allowedAdapters,allowedPaths,acceptance,
    maxTaskMs,maxCalls,maxActiveMs,verificationPolicy:value.verificationPolicy,
  };
  normalized.policyHash=crypto.createHash('sha256').update(JSON.stringify({version:1,...normalized})).digest('hex');
  return normalized;
}

export function loadNativeAuthorizationPolicy({cwd,file,env=process.env}={}){
  if(typeof cwd!=='string'||!cwd)throw new Error('加载原生分发授权需要工作区目录');
  const configured=file||env.AGIS_NATIVE_AUTHORIZATION_FILE;
  const target=configured||path.join(cwd,'.agis','native-dispatch-authorization.json');
  if(typeof target!=='string'||!path.isAbsolute(target))throw new Error('原生分发授权文件必须是绝对路径');
  let stat;
  try{stat=fs.lstatSync(target);}
  catch(error){
    if(error.code==='ENOENT'&&!configured)return null;
    throw new Error('原生分发授权文件不存在或不可读取');
  }
  if(stat.isSymbolicLink()||!stat.isFile()||stat.size<=0||stat.size>MAX_FILE_BYTES)throw new Error('原生分发授权文件必须是 1–65536 字节的普通文件');
  let value;
  try{value=JSON.parse(fs.readFileSync(target,'utf8'));}
  catch{throw new Error('原生分发授权文件不是有效 JSON');}
  return normalizeNativeAuthorizationPolicy(value);
}
