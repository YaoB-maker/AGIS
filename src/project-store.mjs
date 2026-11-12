import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export const digest=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const fault=(message,reason='invalid_request',statusCode=409)=>Object.assign(new Error(message),{reason,statusCode});
export function unlinked(file){let p=path.parse(path.resolve(file)).root;for(const part of path.resolve(file).slice(p.length).split(path.sep).filter(Boolean)){p=path.join(p,part);try{if(fs.lstatSync(p).isSymbolicLink())throw fault('项目状态或路径包含链接','linked_path');}catch(e){if(e.code!=='ENOENT')throw e;}}return path.resolve(file);}
export function readRecord(file,fallback,{maxBytes=16*1024*1024}={}){unlinked(file);try{const stat=fs.statSync(file);if(!stat.isFile()||stat.size>maxBytes)throw fault('项目记录超限或格式不可用','corrupt_state');return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw fault('项目记录损坏或不可读取，原文件已保留','corrupt_state');}}
export function saveRecord(file,value){unlinked(file);fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+crypto.randomUUID()+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify(value,null,2),{flag:'wx',mode:0o600});fs.renameSync(tmp,file);}finally{fs.rmSync(tmp,{force:true});}}
export function stringList(v,label,{max=100}={}){if(!Array.isArray(v)||!v.length||v.length>max||v.some(s=>typeof s!=='string'||!s.trim()||s.length>10000))throw fault(label+'必须是非空文字列表','invalid_request',400);return [...new Set(v.map(s=>s.trim()))];}
export function scopes(v){return stringList(v,'修改范围').map(s=>{const n=s.replace(/\\/g,'/');if(n.startsWith('/')||/[:\x00-\x1f]/.test(n)||n.split('/').some(x=>x==='..'||x==='')||/(^|\/)(\.git|\.agis|node_modules|runs)(\/|$)/i.test(n)||/(^|\/)\.env(?:\.|$)/i.test(n))throw fault('修改范围必须是项目内明确的业务路径','invalid_scope',400);return n;});}
export function isWithin(rel,allowed){return allowed.some(p=>p==='.'||rel===p||rel.startsWith(p.replace(/\/$/,'')+'/')||(p.includes('*')&&new RegExp('^'+p.split('*').map(s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$').test(rel)));}
