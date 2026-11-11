import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {writeJson} from './store.mjs';
import {policySnapshot} from './policy.mjs';
import {prepareRetry} from './main-agent.mjs';
import {prepareTaskPlan} from './task-plan.mjs';
import {taskBaseId} from './contract.mjs';

const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const idOK=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(value)&&!value.includes('..');
const error=(text,statusCode=409)=>Object.assign(new Error(text),{statusCode});
const terminal=new Set(['succeeded','failed','cancelled','interrupted']);
const statuses=new Set(['proposed','dismissed','submitted','resolved']);

/** Local read-only observations are suggestions, never execution authority. */
export function createDiscovery({cwd=process.cwd(),listJobs=()=>[],getJob=id=>listJobs().find(j=>j.id===id),
  submitJob=()=>{throw error('没有可用的工作入口');},isBusy=()=>false,policy=policySnapshot,
  now=()=>Date.now(),setTimer=setTimeout,clearTimer=clearTimeout}={}) {
  cwd=path.resolve(cwd);const stateFile='.agis/discovery/state.json';let timer=null,started=false,closed=false,corrupt=false;
  let readBudget=null;
  function sourceOperation(work){const previous=readBudget;readBudget={bytes:0,files:0};try{return work();}finally{readBudget=previous;}}
  const stamp=()=>new Date(now()).toISOString();
  const empty=()=>({version:1,config:{enabled:false,intervalMinutes:10},scan:{status:'never',reason:null,nextScanAt:null},candidates:[]});

  function safe(rel) {
    const full=path.resolve(cwd,rel),within=path.relative(cwd,full);
    if(within==='..'||within.startsWith('..'+path.sep)||path.isAbsolute(within))throw error('巡检路径超出当前项目');
    const parsed=path.parse(full);let part=parsed.root;
    for(const name of full.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      part=path.join(part,name);
      try {if(fs.lstatSync(part).isSymbolicLink())throw error('巡检不读取链接路径');}
      catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return full;
  }
  function read(rel,optional=false,limit=524288,raw=false) {
    let file;
    try {
      file=safe(rel);const stat=fs.lstatSync(file);if(!stat.isFile()||stat.size>limit)throw error('巡检记录格式或大小不可用');
      if(readBudget&&rel.startsWith('runs/')){readBudget.bytes+=stat.size;readBudget.files++;if(readBudget.bytes>8*1024*1024||readBudget.files>1000)throw error('本次巡检已达到读取上限');}
    }
    catch(e){if(optional&&e.code==='ENOENT')return null;throw e;}
    let fd;
    try {
      fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
      const size=fs.fstatSync(fd).size;if(size>limit)throw error('巡检记录超过大小限制');
      const bytes=Buffer.alloc(Math.min(size+1,limit+1));let used=0;
      while(used<bytes.length){const n=fs.readSync(fd,bytes,used,bytes.length-used,null);if(!n)break;used+=n;}
      if(used>limit)throw error('巡检记录超过大小限制');const value=bytes.subarray(0,used).toString('utf8');return raw?value:JSON.parse(value);
    }
    catch {throw error('巡检记录损坏或无法读取');}
    finally{if(fd!==undefined)fs.closeSync(fd);}
  }
  function entries(rel) {
    try {return fs.readdirSync(safe(rel),{withFileTypes:true});}catch(e){if(e.code==='ENOENT')return [];throw e;}
  }
  let secrets=[];
  function refreshSecrets() {
    const keys=Object.entries(process.env).filter(([k,v])=>/KEY|TOKEN|SECRET|PASSWORD/i.test(k)&&v&&v.length>=6).map(([,v])=>v);
    try {const settings=read('.agis/settings.json',true);if(settings){keys.push(settings.apiKey,...(Array.isArray(settings.profiles)?settings.profiles.map(p=>p.apiKey):[]));}}catch { /* Never copy a settings error into evidence. */ }
    secrets=keys.filter(k=>typeof k==='string'&&k.length>=6).sort((a,b)=>b.length-a.length);
  }
  function redact(value) {
    let text=String(value??'');
    for(const key of secrets)text=text.split(key).join('[已隐藏]');
    return text.replace(/Bearer\s+\S+/gi,'Bearer [已隐藏]').replace(/\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}/g,'[已隐藏]');
  }
  const text=(value,limit=1500)=>{const clean=redact(value);return clean.length>limit?clean.slice(0,limit)+'…[已截断]':clean;};
  function publicValue(value){if(typeof value==='string')return redact(value);if(Array.isArray(value))return value.map(publicValue);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,publicValue(v)]));return value;}
  let state=empty();
  try {
    const saved=read(stateFile,true,2097152);
    if(saved){
      if(saved.version!==1||typeof saved.config?.enabled!=='boolean'||!Number.isInteger(saved.config?.intervalMinutes)||saved.config.intervalMinutes<5||saved.config.intervalMinutes>1440||!Array.isArray(saved.candidates)||saved.candidates.length>200||!saved.scan)throw error('候选库损坏');
      for(const c of saved.candidates)if(!/^[a-f0-9]{64}$/.test(c.id)||!/^[a-f0-9]{64}$/.test(c.revision)||!statuses.has(c.status)||!['retry','draft'].includes(c.action)||!c.source)throw error('候选库损坏');
      state=saved;
    }
  }catch {corrupt=true;state.scan={status:'failed',reason:'候选库损坏或存在链接，未覆盖原文件',nextScanAt:null};}
  function persist(){if(corrupt)throw error('候选库损坏，保留原文件后修复');safe(stateFile);writeJson(path.join(cwd,stateFile),state);}
  function view(){refreshSecrets();return publicValue({config:state.config,scan:state.scan,candidates:state.candidates});}
  function schedule(delay=state.config.intervalMinutes*60000) {
    if(timer){clearTimer(timer);timer=null;}
    if(!started||closed||!state.config.enabled||corrupt)return;
    state.scan.nextScanAt=new Date(now()+delay).toISOString();
    timer=setTimer(()=>{timer=null;try{scan();}catch { /* Status is exposed; never dispatch from a timer. */ }},delay);timer.unref?.();
  }
  function runRecord(runId) {
    if(!idOK(runId))throw error('运行标识无效');
    const base='runs/'+runId,meta=read(base+'/meta.json');
    if(!meta||meta.runId!==runId||path.resolve(meta.cwd||'')!==cwd)throw error('运行记录不属于当前项目');
    const files=entries(base+'/tasks').filter(e=>e.isFile()&&e.name.endsWith('.task.json')).sort((a,b)=>a.name.localeCompare(b.name));
    if(files.length>24)throw error('单项运行记录超过巡检上限');
    const tasks=files.map(file=>{
      const id=file.name.slice(0,-10);if(!idOK(id))throw error('任务标识无效');
      const task=read(base+'/tasks/'+file.name);
      if(task.id!==id||path.resolve(task.cwd||'')!==cwd)throw error('任务记录不属于当前项目');
      return {task,result:read(`${base}/tasks/${id}.result.json`,true),verify:read(`${base}/tasks/${id}.verify.json`,true)};
    });
    const plan=read(base+'/plan.json',true);
    if(plan!==null&&(!Array.isArray(plan)||plan.length>24||plan.some(t=>!t||!idOK(t.id)||path.resolve(t.cwd||'')!==cwd)))throw error('计划记录无效');
    const mandate=read(base+'/mandate.json',true),learning=read(base+'/learning.json',true);
    const recorded=new Set([...tasks.map(r=>r.task),...(plan||[])].map(t=>taskBaseId(t.id)));
    if(Array.isArray(mandate?.tasks)&&mandate.tasks.some(t=>typeof t?.id!=='string'||!recorded.has(taskBaseId(t.id))))throw error('原授权内的任务记录缺失');
    const oldUnfinished=state.candidates.filter(c=>c.source.runId===runId&&c.kind==='unfinished_run');
    if(oldUnfinished.some(c=>!recorded.size||(c.sourceTaskIds||[]).some(id=>!recorded.has(id))))throw error('旧建议的任务来源缺失');
    if(state.candidates.some(c=>c.source.runId===runId&&c.kind==='learning_failure')&&!learning)throw error('旧复盘建议的来源记录缺失');
    const jobFailures=listJobs().filter(j=>j.runId===runId&&j.status==='failed').map(j=>({id:j.id,reason:j.reason}));
    return {meta,tasks,mandate,plan,jobFailures,agent:read(base+'/main-agent.json',true),learning};
  }
  function retryPlan(runId) {
    let cursor=runId;const seen=new Set();
    // prepareRetry reads ancestry: validate its paths before delegating to it.
    while(cursor){if(!idOK(cursor)||seen.has(cursor)||seen.size>4)throw error('原继续链无效');seen.add(cursor);const r=runRecord(cursor);cursor=r.meta.sourceRunId||r.agent?.sourceRunId;}
    const mandate=read(`runs/${runId}/mandate.json`,true);
    if(!Array.isArray(mandate?.tasks)||!mandate.tasks.length)throw error('缺少完整原授权快照，只能先核查');
    prepareTaskPlan(mandate.tasks,{cwd});
    const result=prepareRetry(cwd,runId,policy());prepareTaskPlan(result.tasks,{cwd});return result;
  }
  function latestTasks(record) {
    const latest=new Map();
    for(const row of record.tasks){const base=taskBaseId(row.task.id);const prev=latest.get(base);if(!prev||Number(row.task.attempt||1)>Number(prev.task.attempt||1)||Number(row.task.attempt||1)===Number(prev.task.attempt||1)&&row.task.id.includes('-relay')&&!prev.task.id.includes('-relay'))latest.set(base,row);}
    for(const task of record.plan||[]){const base=taskBaseId(task.id);if(!latest.has(base))latest.set(base,{task:{...task,status:'pending'},fromPlan:true});}
    return [...latest.values()];
  }
  function runCandidates(runId,record) {
    if(!record.meta.finishedAt||record.meta.status==='cancelled'||record.meta.simulated===true||record.meta.adapter==='mock')return [];
    const candidates=[],latest=latestTasks(record);
    const unfinished=latest.filter(r=>!(r.task.status==='ok'&&r.verify?.verdict==='pass')&&r.task.status!=='cancelled');
    if(unfinished.length){
      const blocked=record.jobFailures.some(j=>['auth','balance'].includes(j.reason));
      let plan=null;try {if(!blocked)plan=retryPlan(runId);}catch { /* A reviewable draft is safer than an unpinned retry. */ }
      candidates.push(make('unfinished_run',{runId},record,{
        title:'核查并继续未通过验收的任务',summary:text(record.meta.goal,240),priority:'high',action:plan?'retry':'draft',
        sourceTaskIds:latest.map(r=>taskBaseId(r.task.id)),
        evidence:unfinished.map(r=>({path:r.fromPlan?`runs/${runId}/plan.json`:`runs/${runId}/tasks/${r.task.id}.verify.json`,field:'status / verdict',value:text(`${r.task.status} / ${r.verify?.verdict||'未记录'}：${r.verify?.reason||'尚无独立验收通过记录'}`,400)})),
        suggestedPaths:[...new Set((plan?.tasks||unfinished.map(r=>r.task)).flatMap(t=>Array.isArray(t.allowedPaths)?t.allowedPaths:[]))].map(p=>text(p,300)),
        acceptance:(plan?.tasks||unfinished.map(r=>r.task)).flatMap(t=>Array.isArray(t.acceptance)?t.acceptance:[]).map(a=>text(a,600)),
      }));
    }
    if(record.learning?.status==='failed')candidates.push(make('learning_failure',{runId},record,{
      title:'排查经验复盘失败',summary:'业务验收与复盘分开；先核查失败记录，再决定是否有必要整理经验。',priority:'normal',action:'draft',
      evidence:[{path:`runs/${runId}/learning.json`,field:'status / error',value:text('failed：'+(record.learning.error||'未记录原因'),400)}],suggestedPaths:[],acceptance:['明确复盘失败依据，不重做已经验收通过的业务任务'],
    }));
    return candidates;
  }
  function jobCandidates(job) {
    if(!idOK(job.id)||job.runId||!['failed','interrupted'].includes(job.status))return [];
    return [make('failed_job',{jobId:job.id},{message:job.message,status:job.status,reason:job.reason,error:job.error,finishedAt:job.finishedAt},{
      title:job.reason==='auth'||job.reason==='balance'?'先处理模型配置或额度问题':'核查未完成的主控工作',summary:text(job.message,240),priority:'high',action:'draft',
      evidence:[{path:`.agis/jobs/${job.id}.json`,field:'status / reason',value:text(`${job.status} / ${job.reason||'未分类'}：${job.error||'主控未完成'}`,400)}],suggestedPaths:[],acceptance:['先核对失败原因，重新明确目标、范围和验收；不自动重试模型调用'],
    })];
  }
  function make(kind,source,record,fields) {
    return {id:hash([kind,source]),revision:hash([kind,record,currentRules()]),kind,source,...fields,status:'proposed',firstSeen:stamp(),lastSeen:stamp()};
  }
  function currentRules(){const rules=read('AGENTS.md',true,262144,true);return {...policy(),projectRules:{path:'AGENTS.md',present:rules!==null,hash:hash(rules)}};}
  function current(id) {
    const old=state.candidates.find(c=>c.id===id);if(!old)throw error('候选不存在，请重新巡检',404);
    let found;
    try {found=old.source.runId?runCandidates(old.source.runId,runRecord(old.source.runId)).find(c=>c.id===id):jobCandidates(getJob(old.source.jobId)||{}).find(c=>c.id===id);}
    catch {throw error('原记录已变化或不可读取，请重新巡检');}
    if(!found||found.revision!==old.revision)throw error('原记录或规则已变化，请重新巡检和预览');
    return found;
  }
  function scanInternal() {
    if(closed)throw error('巡检服务已关闭');if(corrupt)throw error('候选库损坏，未覆盖原文件');
    refreshSecrets();
    if(isBusy()){state.scan={...state.scan,status:'deferred',reason:'当前有工作、复盘或维护操作，空闲后再巡检'};schedule(60000);persist();return view();}
    const began=stamp(),found=[],scannedRuns=new Set(),scannedJobs=new Set();let failures=0;
    try {
      const runs=entries('runs').filter(e=>e.isDirectory()&&idOK(e.name)).sort((a,b)=>b.name.localeCompare(a.name)).slice(0,50);
      for(const dir of runs){try {const r=runRecord(dir.name);found.push(...runCandidates(dir.name,r));scannedRuns.add(dir.name);}catch {failures++;}}
      for(const job of listJobs().slice(-200)){try {found.push(...jobCandidates(job));scannedJobs.add(job.id);}catch {failures++;}}
      const old=new Map(state.candidates.map(c=>[c.id,c]));const seen=new Set();let capacity=0;
      for(const c of found){seen.add(c.id);const previous=old.get(c.id);if(!previous&&old.size>=200){capacity++;continue;}old.set(c.id,{...c,...(previous?.revision===c.revision?{status:previous.status,firstSeen:previous.firstSeen,submittedJobId:previous.submittedJobId}:{}),lastSeen:stamp()});}
      // Omitted, corrupt, or out-of-window sources cannot establish resolution.
      for(const c of old.values())if(!seen.has(c.id)&&c.status!=='submitted'&&((c.source.runId&&scannedRuns.has(c.source.runId))||(c.source.jobId&&scannedJobs.has(c.source.jobId))))c.status='resolved';
      state.candidates=[...old.values()].sort((a,b)=>b.lastSeen.localeCompare(a.lastSeen));
      const reasons=[];if(failures)reasons.push(`${failures} 项记录无法读取，保留相关旧建议`);if(capacity)reasons.push(`候选容量已达 200 条，${capacity} 条新建议未收录；保留已有处理记录`);
      state.scan={status:reasons.length?'partial':'completed',startedAt:began,finishedAt:stamp(),reason:reasons.join('；')||null,scannedRuns:scannedRuns.size,scannedJobs:scannedJobs.size};
      schedule();persist();return view();
    }catch {state.scan={...state.scan,status:'failed',startedAt:began,finishedAt:stamp(),reason:'巡检未完成，已有候选保留'};schedule();try{persist();}catch{}throw error('巡检未完成，已有候选保留');}
  }
  function scan(){return sourceOperation(scanInternal);}
  function previewInternal(id) {
    refreshSecrets();
    const c=current(id),p=currentRules();
    const plan=c.action==='retry'?retryPlan(c.source.runId):null;
    const sourceGoal=c.source.runId?runRecord(c.source.runId).meta.goal:getJob(c.source.jobId)?.message;
    const draftMessage=`请先核对候选建议的证据并和我确认下一步，不要自动重做或扩大原任务。\n建议：${c.title}\n来源：${c.source.runId?'运行 '+c.source.runId:'工作 '+c.source.jobId}\n原目标：${text(sourceGoal,6000)}\n依据：${c.evidence.map(e=>e.path+' '+e.value).join('\n')}\n请先说明建议的修改范围与验收标准，缺失信息标为待确认。`;
    const result={id:c.id,revision:c.revision,action:c.action,title:c.title,goal:text(plan?.goal||sourceGoal,10000),tasks:plan?plan.tasks.map(t=>publicValue({id:t.id,title:t.title,goal:t.goal,allowedPaths:t.allowedPaths,acceptance:t.acceptance,adapterId:t.adapterId})):[],source:c.source,policy:p,notices:c.action==='retry'?['确认后沿用原契约和原附件；可能调用主控及执行器模型。']:['此项仅生成聊天草稿，不直接调用模型或执行任务。'],...(c.action==='draft'?{draftMessage}:{})};
    result.reviewToken=hash([c.revision,p,plan]);return result;
  }
  function preview(id){return sourceOperation(()=>previewInternal(id));}
  function submit(id,reviewToken) {
    if(corrupt)throw error('候选库损坏');if(!/^[a-f0-9]{64}$/.test(reviewToken||''))throw error('需要有效的预览确认标识',400);
    if(!/^[a-f0-9]{64}$/.test(id||''))throw error('候选标识无效',400);
    const requestId=`discovery-${id.slice(0,20)}-${reviewToken.slice(0,24)}`;
    const oldJob=listJobs().find(j=>j.requestId===requestId);if(oldJob)return {job:oldJob};
    const p=preview(id);if(p.action!=='retry')throw error('该建议只能带入聊天草稿，不能直接执行',400);
    if(p.reviewToken!==reviewToken)throw error('预览已过期，请重新预览');
    const candidate=state.candidates.find(c=>c.id===id);if(candidate.status!=='proposed')throw error('候选当前不可提交，请重新巡检');
    const job=submitJob({message:'按原标准继续未完成任务',retryRunId:p.source.runId,requestId});
    candidate.status='submitted';candidate.submittedJobId=job.id;persist();return {job};
  }
  return {view,scan,preview,submit,
    configure(patch){
      if(!patch||Array.isArray(patch)||typeof patch.enabled!=='boolean'||Object.keys(patch).some(k=>!['enabled','intervalMinutes'].includes(k)))throw error('巡检配置需要 enabled 布尔值',400);
      const minutes=patch.intervalMinutes??state.config.intervalMinutes;if(!Number.isInteger(minutes)||minutes<5||minutes>1440)throw error('巡检间隔必须为 5–1440 分钟',400);
      const previous=structuredClone(state);
      state.config={enabled:patch.enabled,intervalMinutes:minutes};state.scan.nextScanAt=patch.enabled?new Date(now()+1000).toISOString():null;
      try{persist();}catch(e){state=previous;throw e;}
      schedule(1000);return view();
    },
    dismiss(id,revision){const c=state.candidates.find(c=>c.id===id);if(!c||c.revision!==revision)throw error('候选已变化，请刷新');sourceOperation(()=>current(id));if(c.status!=='proposed')throw error('候选当前不可忽略');c.status='dismissed';try{persist();}catch(e){c.status='proposed';throw e;}return view();},
    start(){if(closed)return;started=true;schedule(1000);},
    close(){closed=true;if(timer)clearTimer(timer);timer=null;},
  };
}
