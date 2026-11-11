import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnManaged } from '../process.mjs';
import { invokeAgent } from '../agent-budget.mjs';
import { settingsEnv, recordModelResult, resolveHermesRuntime } from '../settings.mjs';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { captureLearningSnapshot, recordLearningVersion } from '../learning.mjs';

const queues = new Map();

export function resolveHermesBin(env = process.env) {
  return resolveHermesRuntime(env).bin;
}

export function buildHermesInvocation({cwd = process.cwd(),env,purpose = 'decide',snapshotEnv = env !== undefined,projectIdentity,model:modelOverride} = {}) {
  env = snapshotEnv ? {...(env || process.env)} : {...(env || process.env), ...settingsEnv(cwd, env || process.env)};
  projectIdentity ??= env.AGIS_PROJECT_IDENTITY;
  const { root, python } = resolveHermesRuntime(env);
  const identity = crypto.createHash('sha256').update(projectIdentity === undefined ? path.resolve(cwd).toLowerCase() : 'project:' + String(projectIdentity)).digest('hex').slice(0,12);
  // 官方 profile 布局隔离记忆，同时复用已安装的依赖，避免每个项目重装整个运行环境。
  const home = path.join(root,'profiles','agis-'+identity);
  const baseUrl = env.AGIS_HERMES_BASE_URL || `${(env.MAGPIE_URL || 'http://127.0.0.1:3425').replace(/\/$/,'')}/v1`;
  const requestedModel = typeof modelOverride === 'string' && modelOverride.trim() && modelOverride.length <= 256 && !/[\r\n\0]/.test(modelOverride)
    ? modelOverride.trim()
    : null;
  const model = requestedModel || env.AGIS_HERMES_MODEL || 'deepseek/deepseek-flash';
  const invocation = {
    bin:resolveHermesBin(env),
    args:[],
    env:{...env,HERMES_HOME:home,HERMES_DISABLE_LAZY_INSTALLS:'1',OPENAI_BASE_URL:baseUrl,OPENAI_API_KEY:env.AGIS_HERMES_API_KEY ?? env.MAGPIE_KEY ?? 'magpie',PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',NO_COLOR:'1',AGIS_HERMES_SOURCE:path.join(root,'hermes-agent'),AGIS_HERMES_INFERENCE_MODEL:model,AGIS_HERMES_MAX_TURNS:purpose==='reflect'?'4':'6',AGIS_HERMES_RUN_BUDGET:purpose==='reflect'?'40':'120'},
    home,
  };
  invocation.bin=python;
  const bridge=fileURLToPath(new URL('../../tools/hermes-main.py',import.meta.url));
  const unpacked=bridge.replace(/\.asar([\\/])/,'\.asar.unpacked$1');
  invocation.args=['-I','-X','utf8',fs.existsSync(unpacked)?unpacked:bridge];
  invocation.transport='runtime';
  return invocation;
}

export function parseHermesOutput(stdout, exitCode) {
  let final;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    try { const event = JSON.parse(line); if (event.type === 'result') final = event; } catch { /* 诊断行不作为结果 */ }
  }
  if (!final) return {ok:false,text:'',error:'Hermes 未返回任务终态',sessionId:null};
  const ok = exitCode === 0 && final.exit_code === 0 && !final.error;
  return {ok,text:String(final.text || ''),sessionId:final.session_id || null,raw:final,error:ok ? null : String(final.error || `Hermes 未完成（退出码 ${exitCode}/${final.exit_code}）`)};
}

// 同一个专用 home 仅允许一个主控回合，避免并发写记忆。
export async function runHermesMain(options) {
  const invocation = buildHermesInvocation(options);
  if (options.signal?.aborted) return {ok:false,text:'',cancelled:true,error:'Hermes 回合已取消（未启动）',durationMs:0,learningChanges:[]};
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 180000,1000),300000);
  return invokeAgent({adapterId:'hermes',purpose:options.purpose ?? 'decide',timeoutMs,signal:options.signal}, async (controls = {}) => {
    const effective = {...options,signal:controls.signal ?? options.signal,timeoutMs:controls.timeoutMs ?? timeoutMs};
    const previous = queues.get(invocation.home) || Promise.resolve();
    const current = previous.catch(()=>{}).then(()=>runOne(effective,invocation));
    queues.set(invocation.home,current);
    try { return await current; } finally { if (queues.get(invocation.home) === current) queues.delete(invocation.home); }
  });
}

async function runOne({prompt,cwd = process.cwd(),timeoutMs = 180000,onEvent = ()=>{},signal,purpose = 'decide',sourceRunId,runId},invocation) {
  if (signal?.aborted) return {ok:false,text:'',cancelled:true,error:'Hermes 回合已取消（未启动）',durationMs:0,learningChanges:[]};
  const config = {baseUrl:invocation.env.OPENAI_BASE_URL,model:invocation.env.AGIS_HERMES_INFERENCE_MODEL,apiKey:invocation.env.OPENAI_API_KEY};
  const secrets = [...new Set(Object.entries(invocation.env).filter(([key,value])=>/KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value).map(([,value])=>String(value)))].sort((a,b)=>b.length-a.length);
  const sanitize = value => {
    if (typeof value === 'string') {
      for (const secret of secrets) value=value.split(secret).join('[已隐藏]');
      return value.replace(/sk-[\w-]+/g,'[已隐藏]');
    }
    if (Array.isArray(value)) return value.map(sanitize);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,/api.?key|token|secret|password/i.test(key) && typeof item === 'string' ? '[已隐藏]' : sanitize(item)]));
    return value;
  };
  fs.mkdirSync(invocation.home,{recursive:true});
  const profileFile=path.join(invocation.home,'profile.yaml');
  if (!fs.existsSync(profileFile)) fs.writeFileSync(profileFile,'name: '+path.basename(invocation.home)+'\n');
  let before;
  try { before = captureLearningSnapshot(invocation.home,{secrets}); }
  catch { return {ok:false,text:'',error:'无法安全读取回合前经验快照，Hermes 未启动',learningVersionId:null,learningVersionError:'无法安全读取回合前经验快照',learningChanges:[],durationMs:0}; }
  const started = Date.now();
  let child,stdout='',stderr='',buffer='',outputLimit=false;
    const decoder = new StringDecoder('utf8');
    const finish = result => {
      const safe=sanitize({...result,durationMs:Date.now()-started,learningChanges:[],learningVersionId:null});
      try {
        const version=recordLearningVersion(cwd,{home:invocation.home,before,purpose,sessionId:result.sessionId??null,sourceRunId:sourceRunId??runId??null,ok:result.ok,secrets});
        safe.learningVersionId=version.id;
        safe.learningChanges=version.changes.map(change=>change.path);
      } catch { safe.learningVersionError='无法保存经验版本；不得视为已记录'; }
      try { recordModelResult(cwd,safe,config); }
      catch { safe.healthRecordError='无法保存模型调用健康记录'; }
      return safe;
    };
    try { child=spawnManaged(invocation.bin,invocation.args,{cwd,windowsHide:true,env:invocation.env,signal,timeoutMs,stdio:['pipe','pipe','pipe']}); }
    catch(error){return finish({ok:false,text:'',error:`Hermes 启动失败：${error.message}`});}
    child.stdout.on('data',data=>{
      const text=decoder.write(data);stdout+=text;buffer+=text;
      if (stdout.length > 2_000_000) {outputLimit=true;stdout='';buffer='';child.stop();return;}
      let index;
      while ((index=buffer.indexOf('\n'))!==-1) {
        const line=buffer.slice(0,index);buffer=buffer.slice(index+1);
        try {onEvent(sanitize(JSON.parse(line)));} catch {/* 非 JSON 诊断 */}
      }
    });
    child.stderr.on('data',data=>{stderr=(stderr+data.toString('utf8')).slice(-5000);});
    child.stdin.on('error',()=>{});
    child.stdin.end(String(prompt));
    const end=await child.managedClose;
    stdout+=decoder.end();
    if (end.cancelled || end.timedOut || end.stopError || end.error || outputLimit) {
      return finish({ok:false,text:'',cancelled:end.cancelled,timedOut:end.timedOut,interrupted:Boolean(end.stopError),error:[outputLimit?'Hermes 输出超过限制':end.cancelled?'Hermes 回合已取消':end.timedOut?'Hermes 回合超时':'Hermes 启动失败',end.stopError,end.error].filter(Boolean).join('：')});
    }
    const result=parseHermesOutput(stdout,end.code);
    if (!result.ok && !result.sessionId) result.error += stderr ? `：${stderr.slice(-1000)}` : '';
    return finish(result);
}
