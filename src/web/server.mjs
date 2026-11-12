// AGIS 应用服务：一个进程同时服务对话和看板。
// 所有执行入口共用持久工作管理层，浏览器连接不持有任务生命周期。

import crypto from 'node:crypto';
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGE } from "./ui.mjs";
import { createChat, mainAgentInfo } from "./chat.mjs";
import { respondNative } from '../native-hermes.mjs';
import {workspaceState,selectWorkspace,pickWorkspace} from '../chat-workspace.mjs';
import {nativePolicySnapshot, policySnapshot as basePolicySnapshot} from '../policy.mjs';
import { healthCheck } from "../adapters/registry.mjs";
import { createJobs } from '../jobs.mjs';
import { prepareRetry } from '../main-agent.mjs';
import { getSettings, saveSettings, selectModelProfile, testConnection, modelHealth } from '../settings.mjs';
import { listArtifacts,readArtifact,describeArtifactAvailability } from '../artifacts.mjs';
import {saveUpload,listUploads,readUpload} from '../uploads.mjs';
import { runtimeCompatibility } from '../runtime-compat.mjs';
import { buildHermesInvocation } from '../adapters/hermes.mjs';
import {createDiscovery} from '../discovery.mjs';
import {createProjectManager} from '../projects.mjs';
import {withAgentBudget} from '../agent-budget.mjs';
import {handleProjectsApi} from './projects-api.mjs';
import { FUNDING_ORDER, RELAY_ROLES, loadRoutingConfig, saveRoutingConfig } from '../model-routing.mjs';
import { collectModelInventory } from '../model-inventory.mjs';
import {createRequestTrust} from './request-trust.mjs';
import {createDispatchApi} from './dispatch-api.mjs';
import {redactDiagnostics} from '../diagnostics.mjs';
import {buildCallChainView} from '../call-chain.mjs';
import {workspaceCapabilities} from './capabilities.mjs';
import {createNativeDispatchRuntime} from '../native-dispatch-runtime.mjs';
import {readWorkspaceDispatchSettings, saveWorkspaceDispatchSettings, availableDispatchAdapters} from '../workspace-dispatch-settings.mjs';
import {loadNativeAuthorizationPolicy} from '../native-authorization-policy.mjs';


const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = path.join(HERE, "app.js");
const PACKAGE_FILE = path.join(HERE, '..', '..', 'package.json');
const APP_VERSION = (() => {
  try {
    const value = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8')).version;
    return typeof value === 'string' && value ? value : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
const BUILD_ID = (() => {
  const override = process.env.AGIS_BUILD_ID;
  if (typeof override === 'string' && override.trim()) return override.trim().slice(0, 200);
  try {
    const digest=crypto.createHash('sha256');
    for(const file of [
      PACKAGE_FILE,
      fileURLToPath(import.meta.url),
      APP_JS,
      path.join(HERE,'ui.mjs'),
      path.join(HERE,'styles.mjs'),
      path.join(HERE,'capabilities.mjs'),
    ]) {
      digest.update(path.basename(file)).update('\0').update(fs.readFileSync(file)).update('\0');
    }
    return 'source-' + digest.digest('hex').slice(0, 16);
  } catch {
    return 'source-unknown';
  }
})();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

export function startServer({ port = 5180, host = "127.0.0.1", cwd = process.cwd(), createAgent = createChat,
  workspacePicker=pickWorkspace,
  dispatchOptions={},
  projectOptions = {},
  createJobManager = createJobs,
  collectInventory = collectModelInventory,
  policySnapshot = async () => (await import('../policy.mjs')).policySnapshot(),
  listLearningVersions = async dir => (await import('../learning.mjs')).listLearningVersions(dir),
  restoreLearningVersion = async (...args) => (await import('../learning.mjs')).restoreLearningVersion(...args),
} = {}) {
  let jobs;
  let discovery;
  let projects,projectsError;
  let dispatchRuntime;
  let restoring = false;
  const nativeHermes=createAgent===createChat && mainAgentInfo().id==='hermes';
  const nativeDispatchEnabled=nativeHermes||dispatchOptions.enabled===true;
  const startupInstance=crypto.randomUUID();
  let dispatchService=dispatchOptions.service;
  let nativeBindings=dispatchOptions.nativeBindings;
  const callChainCache=new Map();
  const callChainFor=job=>{
    let batches=[];
    let dispatchSummary=null;
    let dispatchLookup={available:true};
    if(dispatchService&&typeof dispatchService.listByController!=='function'&&typeof dispatchService.getControllerView!=='function'){
      dispatchLookup={available:false,reason:'dispatch_service_query_unavailable'};
    }else if(dispatchService&&typeof dispatchService.getControllerView==='function'){
      try{
        dispatchSummary=dispatchService.getControllerView(job.id);
        batches=dispatchSummary?.batches||[];
      }
      catch(error){dispatchLookup={available:false,reason:redactDiagnostics(error?.message||error||'dispatch_query_failed').slice(0,1000)};}
    }else if(dispatchService){
      try{batches=dispatchService.listByController(job.id);}
      catch(error){dispatchLookup={available:false,reason:redactDiagnostics(error?.message||error||'dispatch_query_failed').slice(0,1000)};}
    }
    const lastEvent=Array.isArray(job.events)?job.events.at(-1):null;
    const signature=JSON.stringify({
      job:{
        id:job.id,requestId:job.requestId,status:job.status,phase:job.phase,reason:job.reason,
        needsUser:job.needsUser,deadline:job.deadline,nativeMode:job.nativeMode,
        startedAt:job.startedAt,finishedAt:job.finishedAt,runId:job.runId,eventCount:job.events?.length||0,lastEvent,
      },
      dispatch:dispatchSummary?{
        sequence:dispatchSummary.sequence,batchCount:dispatchSummary.batchCount,
        batchesOmitted:dispatchSummary.batchesOmitted,batchesTruncated:dispatchSummary.batchesTruncated,
        dispatchStatus:dispatchSummary.dispatchStatus,executionStatus:dispatchSummary.executionStatus,
        verificationStatus:dispatchSummary.verificationStatus,adoptionStatus:dispatchSummary.adoptionStatus,
      }:null,
      dispatchLookup,
    });
    const cached=dispatchSummary?callChainCache.get(job.id):null;
    if(cached?.signature===signature)return cached.view;
    const view=buildCallChainView({job,batches,dispatchSummary,dispatchLookup});
    if(dispatchSummary){
      callChainCache.delete(job.id);callChainCache.set(job.id,{signature,view});
      if(callChainCache.size>250)callChainCache.delete(callChainCache.keys().next().value);
    }
    return view;
  };
  const jobView=job=>job?{...job,callChain:callChainFor(job)}:job;
  const submit = input => { if(projectsError)throw new Error('项目管理状态无法核验，已暂停写任务，请先修复项目管理记录');if (restoring) throw new Error('经验版本正在恢复，请稍后提交新工作'); if(projects?.projectBusy('default'))throw new Error('当前项目的长期目标正在执行，请等待或暂停目标');const job=jobs.submit(input);projects?.notifyIdle();return job; };
  const chat = {accept:(message,options={})=>submit({message,requestId:options.requestId||crypto.randomUUID(),attachments:options.attachments||[]}),handle: async (message,emit,options={}) => {const job=options.job||chat.accept(message,options);let after=0;while(true){for(const event of jobs.events(job.id,after)){emit(event);after=event.eventId;}if(job.finishedAt)break;await new Promise(r=>setTimeout(r,100));}}};

  const trust=createRequestTrust({host,getPort:()=>server.address()?.port});
  let dispatchApi=createDispatchApi(dispatchOptions);
  const server = http.createServer(async (req, res) => {
    try {
      res.setHeader('X-Content-Type-Options','nosniff');
      const json=(code,data)=>send(res,code,JSON.stringify(data),MIME['.json']);
      const {url,session}=trust.inspect(req);
      if(session)return json(200,session);
      if(url.pathname==='/session-client.js')return send(res,200,fs.readFileSync(path.join(HERE,'session-client.js'),'utf8'),MIME['.js']);
      if(await dispatchApi({req,url,json,readBody}))return;
      if(await handleProjectsApi({req,url,json,readBody,manager:projects,error:projectsError}))return;
      if(url.pathname==='/api/discovery'||url.pathname.startsWith('/api/discovery/')) {
        try {
          if(url.pathname==='/api/discovery'){if(req.method!=='GET')return json(405,{error:'仅支持 GET'});return json(200,discovery.view());}
          if(url.pathname==='/api/discovery/scan'){if(req.method!=='POST')return json(405,{error:'仅支持 POST'});return json(200,discovery.scan());}
          if(url.pathname==='/api/discovery/config') {
            if(req.method!=='PATCH')return json(405,{error:'仅支持 PATCH'});
            let body;try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为 JSON 对象'});}
            return json(200,discovery.configure(body));
          }
          const route=url.pathname.match(/^\/api\/discovery\/([a-f0-9]{64})\/(preview|submit|dismiss)$/);
          if(!route)return json(404,{error:'巡检接口不存在'});
          if(route[2]==='preview'){if(req.method!=='GET')return json(405,{error:'仅支持 GET'});return json(200,discovery.preview(route[1]));}
          if(req.method!=='POST')return json(405,{error:'仅支持 POST'});
          let body;try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为 JSON 对象'});}
          return json(route[2]==='submit'?202:200,route[2]==='submit'?discovery.submit(route[1],body?.reviewToken):discovery.dismiss(route[1],body?.revision));
        }catch(e){return json(e.statusCode||409,{error:e.message || '巡检操作未完成'});}
      }
      if(url.pathname==='/api/policy') {
        if(req.method!=='GET')return json(405,{error:'仅支持 GET'});
        return json(200,nativeHermes?nativePolicySnapshot():await policySnapshot());
      }
      if(url.pathname==='/api/capabilities') {
        if(req.method!=='GET')return json(405,{error:'仅支持 GET'});
        return json(200,workspaceCapabilities({
          nativeHermes,
          dispatchEnabled:Boolean(dispatchService&&dispatchOptions.nativeBindings),
          projectAvailable:Boolean(projects&&!projectsError),
        }));
      }
      if(url.pathname==='/api/control') {
        if(req.method==='GET')return json(200,jobs.control());
        if(req.method!=='PATCH')return json(405,{error:'仅支持 GET 或 PATCH'});
        let body;try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为 JSON 对象'});}
        if(!body || Array.isArray(body) || typeof body.paused!=='boolean')return json(400,{error:'paused 必须为 boolean'});
        return json(200,await jobs.setPaused(body.paused));
      }
      if(url.pathname==='/api/learning/versions') {
        if(req.method!=='GET')return json(405,{error:'仅支持 GET'});
        return json(200,await listLearningVersions(cwd));
      }
      const restoreRoute=url.pathname.match(/^\/api\/learning\/versions\/([^/]+)\/restore$/);
      if(restoreRoute) {
        if(req.method!=='POST')return json(405,{error:'仅支持 POST'});
        if(restoring || jobs.active())return json(409,{error:'活动工作或经验恢复期间不能回退经验版本'});
        let id;try{id=decodeURIComponent(restoreRoute[1]);}catch{return json(400,{error:'经验版本标识无效'});}
        if(!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))return json(400,{error:'经验版本标识无效'});
        restoring=true;
        try{
          const restore=()=>restoreLearningVersion(cwd,id,{home:buildHermesInvocation({cwd}).home});
          if(jobs.withMaintenance)return json(200,await jobs.withMaintenance(restore));
          await jobs.cancelBackground?.('experience_restore');return json(200,await restore());
        }
        catch(error){return json(error.statusCode || error.status || (error.code==='ENOENT'?404:409),{error:error.message || '经验恢复失败'});}
        finally{restoring=false;}
      }
      if(url.pathname==='/api/uploads'){if(req.method==='GET')return json(200,listUploads(cwd));if(req.method!=='POST')return json(405,{error:'仅支持GET或POST'});try{return json(201,await saveUpload(cwd,url.searchParams.get('name'),req));}catch(error){return json(400,{error:error.message});}}
      const uploadRoute=url.pathname.match(/^\/api\/uploads\/([a-f0-9-]+)$/);if(uploadRoute&&req.method==='GET'){try{return json(200,readUpload(cwd,uploadRoute[1]));}catch(error){return json(404,{error:error.message});}}
      if(url.pathname==='/api/runtime-compat')return json(200,runtimeCompatibility(cwd));
      if(url.pathname==='/api/routing') {
        if(req.method==='GET') {
          const config=loadRoutingConfig(cwd);
          return json(200,{config,fundingOrder:[...FUNDING_ORDER],roleOrder:config.roleOrder});
        }
        if(req.method!=='PATCH')return json(405,{error:'仅支持 GET 或 PATCH'});
        let body;
        try {
          body=JSON.parse(await readBody(req));
          return json(200,saveRoutingConfig(cwd,body));
        } catch(error) {
          return json(400,{error:error.message || '路由配置无效'});
        }
      }
      if(url.pathname==='/api/model-inventory') {
        if(req.method!=='GET')return json(405,{error:'仅支持 GET'});
        const inventory=await collectInventory({cwd});
        return json(200,publicInventory(inventory));
      }
      const amendRoute=url.pathname.match(/^\/api\/jobs\/([a-z0-9-]+)\/amend$/);
      if(amendRoute&&req.method==='POST'){if(restoring)return json(409,{error:'经验正在恢复'});let body;try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为JSON'});}try{return json(202,jobView(await jobs.amend(amendRoute[1],body)));}catch(error){return json(409,{error:error.message});}}
      const artifactStatusRoute=url.pathname.match(/^\/api\/run\/([A-Za-z0-9._-]+)\/artifact-status$/);
      if(artifactStatusRoute){if(req.method!=='GET')return json(405,{error:'仅支持 GET'});return json(200,describeArtifactAvailability(cwd,artifactStatusRoute[1]));}
      const artifactRoute=url.pathname.match(/^\/api\/run\/([A-Za-z0-9._-]+)\/(artifacts|artifact)$/);
      if(artifactRoute){if(req.method!=='GET')return json(405,{error:'仅支持GET'});try{if(artifactRoute[2]==='artifacts')return json(200,listArtifacts(cwd,artifactRoute[1]));const file=readArtifact(cwd,artifactRoute[1],url.searchParams.get('path'));if(file.kind==='image'){res.writeHead(200,{'Content-Type':file.mime,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'"});return res.end(file.content);}return json(200,file);}catch(error){return json(error.statusCode||404,{error:error.message});}}
      if(url.pathname==='/api/identity')return json(200,{app:'agis',version:1,protocolVersion:1,appVersion:APP_VERSION,buildId:BUILD_ID,workspace:path.resolve(cwd),workbenchRoot:path.resolve(cwd),startupInstance});
      if(url.pathname==='/api/chat-workspace'||url.pathname==='/api/chat-workspace/pick'){
        if(req.method==='GET'&&url.pathname==='/api/chat-workspace')return json(200,workspaceState(cwd));
        if(req.method!=='POST')return json(405,{error:'仅支持 GET 或 POST'});
        const busy=()=>jobs.isBusy()||projects?.projectBusy('default');
        if(busy())return json(409,{error:'请先等待当前任务结束或停止后，再切换工作区'});
        try{
          let selected;
          if(url.pathname.endsWith('/pick')){
            selected=await workspacePicker(workspaceState(cwd).selectedPath);
            if(selected===null)return json(200,{...workspaceState(cwd),cancelled:true});
          }else{const body=JSON.parse(await readBody(req));if(!Object.hasOwn(body,'path'))throw new Error('缺少工作区路径');selected=body.path;}
          if(busy())return json(409,{error:'已有新任务开始，未切换工作区'});
          return json(200,selectWorkspace(cwd,selected));
        }catch(error){return json(400,{error:error.message});}
      }
      if(url.pathname==='/api/dispatch-settings'){
        let legacy;
        try{legacy=loadNativeAuthorizationPolicy({cwd});}
        catch(error){return json(409,{error:error.message});}
        const selected=workspaceState(cwd).selectedPath;
        if(req.method==='GET'){
          if(legacy)return json(200,{workspace:selected,revision:legacy.revision,allowedAdapters:legacy.allowedAdapters,allowedPaths:legacy.allowedPaths,maxCalls:legacy.maxCalls,maxCallsLimit:basePolicySnapshot().limits.maxTasks,availableAdapters:availableDispatchAdapters(),readOnly:true});
          if(!selected)return json(409,{error:'请先选择工作区，再查看派发设置'});
          try{return json(200,{...readWorkspaceDispatchSettings(cwd,selected),readOnly:false});}
          catch(error){return json(error.statusCode||409,{error:error.message});}
        }
        if(req.method!=='PUT')return json(405,{error:'仅支持 GET 或 PUT'});
        if(legacy)return json(403,{error:'工作台已有全局分发授权，派发设置只读'});
        if(!selected)return json(409,{error:'请先选择工作区，再保存派发设置'});
        let body;
        try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为 JSON 对象'});}
        try{return json(200,saveWorkspaceDispatchSettings(cwd,selected,body));}
        catch(error){return json(error.statusCode||400,{error:error.message});}
      }
      const nativeResponse=url.pathname.match(/^\/api\/jobs\/([a-z0-9-]+)\/respond$/);
      if(nativeResponse){
        if(req.method!=='POST')return json(405,{error:'仅支持 POST'});
        const job=jobs.get(nativeResponse[1]);if(!job||job.finishedAt)return json(409,{error:'该工作已结束'});
        try{const body=JSON.parse(await readBody(req));return json(200,await respondNative(job.id,body.promptId,body.answer));}
        catch(error){return json(409,{error:error.message});}
      }
      if(url.pathname==='/api/settings' || url.pathname==='/api/settings/select') {
        const selecting=url.pathname.endsWith('/select');
        if(nativeHermes){
          if(req.method!=='GET'||selecting)return json(409,{error:'当前沿用原生 Hermes 配置，请在 Hermes 中调整模型与权限'});
          let binding={};try{binding=JSON.parse(fs.readFileSync(path.join(cwd,'.agis','native-hermes','conversation.json'),'utf8'));}catch{}
          return json(200,{nativeHermes:true,model:typeof binding.model==='string'?redactDiagnostics(binding.model).slice(0,500):'沿用 Hermes',profiles:[],hasApiKey:false});
        }
        if(!selecting && req.method==='GET')return json(200,getSettings(cwd));
        if(req.method!==(selecting?'POST':'PATCH'))return json(405,{error:selecting?'仅支持 POST':'仅支持 GET 或 PATCH'});
        let body;try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为 JSON 对象'});}
        if(jobs.active() || restoring)return json(409,{error:'请等待当前工作结束或停止后再切换模型配置'});
        try{return json(200,selecting?selectModelProfile(cwd,body?.id):saveSettings(cwd,body));}
        catch(error){return json(400,{error:error.message});}
      }
      if(url.pathname==='/api/health/check'&&req.method==='POST'){if(nativeHermes)return json(409,{error:'原生 Hermes 使用其现有配置，此处不调用另一套 API 测试'});return json(200,await testConnection(cwd));}
      if(url.pathname==='/api/health')return json(200,modelHealth(cwd));
      if(url.pathname==='/api/conversation') {let legacy=[];try{legacy=JSON.parse(fs.readFileSync(path.join(cwd,'.agis/conversation-legacy.json'),'utf8'));}catch{}return json(200,{legacy,jobs:jobs.list().map(jobView)});}
      if(url.pathname==='/api/jobs') {if(req.method==='POST'){let body;try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为 JSON 对象'});}try{return json(202,jobView(submit(body)));}catch(e){return json(409,{error:e.message});}}return json(200,jobs.list().map(jobView));}
      const callChainRoute=url.pathname.match(/^\/api\/call-chain\/([a-zA-Z0-9_-]{1,150})$/);
      if(callChainRoute){
        if(req.method!=='GET')return json(405,{error:'仅支持 GET'});
        const job=jobs.get(callChainRoute[1]);
        if(!job)return json(404,{error:'工作不存在'});
        return json(200,jobView(job).callChain);
      }
      const jobRoute=url.pathname.match(/^\/api\/jobs\/([a-z0-9-]+)(?:\/(events|stop|reconcile))?$/);
      if(jobRoute){const job=jobs.get(jobRoute[1]);if(!job)return json(404,{error:'工作不存在'});if(jobRoute[2]==='reconcile'){
        if(req.method!=='POST')return json(405,{error:'仅支持 POST'});
        const raw=await readBody(req),body=raw?JSON.parse(raw):{};
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length)return json(400,{error:'恢复证明仅由主机读取，不接受请求参数'});
        return json(200,jobView(await jobs.reconcile(job.id)));
      }if(jobRoute[2]==='stop'&&req.method==='POST')return json(200,jobView(await jobs.stop(job.id)));if(jobRoute[2]==='events'){let after=Number(url.searchParams.get('after'))||0;res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache'});let closed=false;res.on('close',()=>closed=true);while(!closed){for(const e of jobs.events(job.id,after)){res.write(`id: ${e.eventId}\ndata: ${JSON.stringify(e)}\n\n`);after=e.eventId;}if(job.finishedAt)break;await new Promise(r=>setTimeout(r,200));}return res.end();}return json(200,jobView(job));}
      const retryRoute=url.pathname.match(/^\/api\/run\/([A-Za-z0-9._-]+)\/(retry-preview|retry|learning)$/);
      if(retryRoute){const id=retryRoute[1];if(retryRoute[2]==='retry-preview')return json(200,prepareRetry(cwd,id));if(retryRoute[2]==='retry'&&req.method==='POST'){const body=JSON.parse(await readBody(req));try{return json(202,submit({message:'按原标准继续未完成任务',retryRunId:id,requestId:body.requestId}));}catch(error){return json(409,{error:error.message});}}if(retryRoute[2]==='learning'){const data=runDetail(id,cwd);if(!data)return json(404,{error:'运行不存在'});const home=buildHermesInvocation({cwd}).home;const files=(data.learning?.changedFiles||[]).filter(f=>/^(memories|skills)\//.test(f)&&!f.split(/[\\/]/).includes('..')).map(f=>{try{const file=path.resolve(home,f);const real=fs.realpathSync(file);if(!real.startsWith(fs.realpathSync(home)+path.sep))return null;return {path:f,content:fs.readFileSync(file,'utf8').slice(0,50000)};}catch{return null;}}).filter(Boolean);return json(200,{...data.learning,files});}}
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return send(res, 200, PAGE, MIME[".html"]);
      }
      if(url.pathname==="/layout.js")return send(res,200,fs.readFileSync(path.join(HERE,"layout.js"),"utf8"),MIME[".js"]);
      if(url.pathname==='/discovery.js')return send(res,200,fs.readFileSync(path.join(HERE,'discovery.js'),'utf8'),MIME['.js']);
      if(url.pathname==='/projects.js')return send(res,200,fs.readFileSync(path.join(HERE,'projects.js'),'utf8'),MIME['.js']);
      if (url.pathname === "/app.js") {
        return send(res, 200, fs.readFileSync(APP_JS, "utf8"), MIME[".js"]);
      }
      if (url.pathname === "/api/state") {
        return send(res, 200, JSON.stringify(await statePayload(cwd)), MIME[".json"]);
      }
      if (url.pathname === "/api/chat" && req.method === "POST") {
        return await handleChat(req, res, chat);
      }
      if (url.pathname.startsWith("/api/run/")) {
        if(req.method!=="GET")return json(405,{error:'仅支持 GET'});
        const id = decodeURIComponent(url.pathname.slice("/api/run/".length));
        const data = runDetail(id,cwd);
        if (!data) return send(res, 404, JSON.stringify({ error: "not found" }), MIME[".json"]);
        return send(res, 200, JSON.stringify(data), MIME[".json"]);
      }
      send(res, 404, "not found", "text/plain; charset=utf-8");
    } catch (e) {
      send(res, e.statusCode||500, JSON.stringify({ error: String(e.message || e),code:e.code||'internal_error' }), MIME[".json"]);
    }
  });

  let cleanupPromise=Promise.resolve();
  let cleanupError=null;
  let closePromise=null;
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.on("close",()=>{
      try{discovery?.close();}catch{}
      cleanupPromise=(async()=>{
        for(const action of [()=>jobs?.close(),()=>dispatchRuntime?.close(),()=>projects?.close()]){
          try{await action();}catch(error){cleanupError||=error;}
        }
      })();
    });
    server.listen(port, host, () => {try{
      const budgetedAgent=options=>{const agent=createAgent(options);return {...agent,handle:(...args)=>{if(projectsError)throw new Error('项目状态无法核验，写任务已暂停');return projects?withAgentBudget({invoke:projects.invokeLegacy},()=>agent.handle(...args)):agent.handle(...args);}};};
      if(nativeDispatchEnabled){
        dispatchRuntime=createNativeDispatchRuntime({
          cwd,startupInstance,endpoint:`http://127.0.0.1:${server.address().port}`,
          getJob:id=>jobs.get(id),getNativeContext:id=>jobs.nativeContext?.(id),options:dispatchOptions,
        });
        dispatchService=dispatchRuntime.service;
        nativeBindings=dispatchRuntime.bindings;
        dispatchApi=createDispatchApi({...dispatchOptions,service:dispatchService,nativeBindings});
      }
      jobs=createJobManager({
        cwd,createAgent:budgetedAgent,nativeDispatchHost:dispatchRuntime?.host||null,
        ...(nativeDispatchEnabled?{budgetMs:null}:{}),
      });
      try{projects=createProjectManager({cwd,legacyBusy:()=>Boolean(jobs.isBusy?.()||jobs.active?.()||restoring),...projectOptions});}catch(error){projectsError=error;}
      discovery=createDiscovery({cwd,listJobs:()=>jobs.list(),getJob:id=>jobs.get(id),submitJob:submit,isBusy:()=>restoring||(jobs.isBusy?jobs.isBusy():Boolean(jobs.active()||jobs.backgroundBusy?.()))});
      discovery.start();
      const close=async()=>{
        if(closePromise)return closePromise;
        closePromise=(async()=>{
          if(server.listening){
            server.closeAllConnections?.();
            await new Promise((yes,no)=>server.close(error=>error&&error.code!=='ERR_SERVER_NOT_RUNNING'?no(error):yes()));
          }
          await cleanupPromise;
          if(cleanupError)throw cleanupError;
        })();
        return closePromise;
      };
      resolve({server,port:server.address().port,host,chat,projects,dispatch:dispatchRuntime,close});
    }catch(error){server.close();reject(error);}});
  });
}

async function handleChat(req, res, chat) {
  const body = await readBody(req);
  let message = "";let requestId;let attachments=[];
  try {
    const input=JSON.parse(body);message=String(input.message||" ").trim();requestId=input.requestId;attachments=input.attachments||[];
  } catch {
    /* 空消息 */
  }
  if (!message) {
    return send(res, 400, JSON.stringify({ error: "empty message" }), MIME[".json"]);
  }

  let job;
  try { job=chat.accept(message,{requestId,attachments}); }
  catch(error) { return send(res,409,JSON.stringify({error:error.message}),MIME['.json']); }

  // SSE：边跑边推，别让人干等
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  const emit = (event) => {
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      /* 客户端断了 */
    }
  };

  try {
    await chat.handle(message, emit, {requestId,job});
  } catch (e) {
    emit({ type: "status", text: "出错了：" + String(e.message || e) });
  } finally {
    res.end();
  }
}

function readBody(req) {
  return new Promise((resolve,reject) => {
    let data = '';let tooLarge=false;
    req.on('data',c=>{if(tooLarge)return;data+=c;if(Buffer.byteLength(data)>1_000_000){tooLarge=true;reject(new Error('请求内容过长'));}});
    req.on('end',()=>{if(!tooLarge)resolve(data);});
    req.on('error',reject);req.on('aborted',()=>reject(new Error('请求已断开')));
  });
}

function send(res, code, body, type) {
  res.writeHead(code, {
    "Content-Type": type || "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function statePayload(cwd=process.cwd()) {
  const RUNS_DIR=path.join(cwd,"runs");
  const adapters = await healthCheck();
  const runs = [];
  if (fs.existsSync(RUNS_DIR)) {
    const ids = fs
      .readdirSync(RUNS_DIR)
      .filter((n) => fs.statSync(path.join(RUNS_DIR, n)).isDirectory())
      .sort()
      .reverse()
      .slice(0, 50);
    for (const id of ids) {
      const summary = runSummary(id,cwd);
      if (summary) runs.push(summary);
    }
  }
  // 「需要你处理」：只算已经结束、且还有没做成的任务的运行。
  // 运行中的不算——它还在努力，不该打扰人。
  const needsAttention = [];
  for (const r of runs) {
    if (!r.finishedAt) continue;
    if (!r.problems || !r.problems.length) continue;
    needsAttention.push({
      runId: r.id,
      goal: r.goal,
      count: r.problems.length,
      items: r.problems,
    });
  }

  return { app:"agis", modelHealth:modelHealth(cwd), adapters, runs, needsAttention, mainAgent: mainAgentInfo(), generatedAt: new Date().toISOString() };
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function runSummary(id,cwd=process.cwd()) {
  const RUNS_DIR=path.join(cwd,"runs");
  const dir = path.join(RUNS_DIR, id);
  const meta = readJsonSafe(path.join(dir, "meta.json"));
  if (!meta) return null;
  const tasks = loadTasks(dir);
  let okCount = 0;
  let badCount = 0;
  const problems = [];
  const groups = groupByBase(tasks);
  for (const attempts of groups.values()) {
    const last = attempts[attempts.length - 1];
    if (last.status === "ok" && last.verify?.verdict === "pass") okCount++;
    else {
      badCount++;
      problems.push({
        taskId: last.id,
        base: last.id.replace(/-r\d+$/, ""),
        title: last.title,
        status: last.status,
        reason: last.verify?.reason || last.failure?.blockedAt || "未完成",
      });
    }
  }
  return {
    id,
    goal: meta.goal,
    adapter: meta.adapter,
    startedAt: meta.startedAt,
    finishedAt: meta.finishedAt,
    status:meta.status,
    okCount,
    badCount,
    problems,
  };
}

function groupByBase(tasks) {
  const groups = new Map();
  for (const t of tasks) {
    const base = baseTaskId(t.id);
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(t);
  }
  return groups;
}

function loadTasks(dir) {
  const taskDir = path.join(dir, "tasks");
  if (!fs.existsSync(taskDir)) return [];
  const files = fs.readdirSync(taskDir);
  const out = [];
  for (const f of files) {
    if (!f.endsWith(".task.json")) continue;
    const id = f.replace(/\.task\.json$/, "");
    const task = readJsonSafe(path.join(taskDir, `${id}.task.json`)) || {};
    const result = readJsonSafe(path.join(taskDir, `${id}.result.json`));
    const verify = readJsonSafe(path.join(taskDir, `${id}.verify.json`));
    out.push({
      id: task.id || id,
      title: task.title || "",
      status: task.status || result?.status || "pending",
      adapterId: task.adapterId,
      attempt: task.attempt || 1,
      acceptance:task.acceptance,allowedPaths:task.allowedPaths,goal:task.goal,
      summary: result?.summary,
      changedFiles: result?.evidence?.changedFiles,
      commands: result?.evidence?.commands,
      notes: result?.evidence?.notes,
      failure: result?.failure,
      durationMs: result?.durationMs,
      verify,
      relayOf: task.relayOf,
      relayRole: task.relayRole,
      originalAdapterId: task.originalAdapterId,
      executionSource: publicExecutionSources(task.executionSource),
    });
  }
  out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return out;
}

function runDetail(id,cwd=process.cwd()) {
  const RUNS_DIR=path.join(cwd,"runs");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return null;
  const dir = path.join(RUNS_DIR, id);
  if (!fs.existsSync(dir)) return null;
  const meta = readJsonSafe(path.join(dir, "meta.json"));
  if (!meta) return null;
  return {
    meta,
    tasks: loadTasks(dir),
    learning: readJsonSafe(path.join(dir, 'learning.json')),
    mainAgent: readJsonSafe(path.join(dir, 'main-agent.json')),
    routing: {
      initial: publicRoutingInitial(readJsonSafe(path.join(dir, 'routing', 'initial.json'))),
      relays: publicRelays(readJsonSafe(path.join(dir, 'routing', 'relays.json'))),
    },
  };
}

function baseTaskId(value) {
  return String(value || '').replace(/-relay\d+(?:-r\d+)?$/, '').replace(/-r\d+$/, '');
}

const ROUTING_CONFIG_FIELDS = [
  'version',
  'enabled',
  'maxHopsPerRole',
  'fundingOrder',
  'minimumCredits',
  'minimumCashBalance',
  'allowUnverifiedIdentity',
  'roleOrder',
];

function publicText(value, maxLength = 500) {
  if (typeof value !== 'string') return null;
  return value
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/sk-[\w-]+/g, '[已隐藏]')
    .replace(/(?:authorization|api[_-]?key|cookie|private[_-]?key)\s*[:=]\s*\S+/gi, '$1: [已隐藏]')
    .slice(0, maxLength);
}

function publicNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function publicPublicRoutingConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const config = {};
  for (const key of ROUTING_CONFIG_FIELDS) {
    if (!Object.hasOwn(value, key)) continue;
    if (key === 'fundingOrder') {
      config[key] = (Array.isArray(value[key]) ? value[key] : [])
        .filter(item => FUNDING_ORDER.includes(item));
    } else if (key === 'roleOrder') {
      config[key] = Object.fromEntries(RELAY_ROLES.map(role => [
        role,
        (Array.isArray(value.roleOrder?.[role]) ? value.roleOrder[role] : [])
          .map(item => publicText(item, 200))
          .filter(Boolean),
      ]));
    } else if (['enabled', 'allowUnverifiedIdentity'].includes(key)) {
      config[key] = value[key] === true;
    } else if (key === 'version' || key === 'maxHopsPerRole') {
      if (Number.isInteger(value[key])) config[key] = value[key];
    } else {
      const number = publicNumber(value[key]);
      if (number != null) config[key] = number;
    }
  }
  return config;
}

function publicRoutingInitial(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    version: Number.isInteger(value.version) ? value.version : 1,
    config: publicPublicRoutingConfig(value.config),
    sourceRunId: publicText(value.sourceRunId, 200),
    startedAt: publicText(value.startedAt, 80),
    sources: publicExecutionSources(value.sources),
  };
}

function publicIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    candidateId: publicText(value.candidateId, 200),
    adapterId: publicText(value.adapterId, 200),
    providerId: publicText(value.providerId, 200),
    modelId: publicText(value.modelId, 256),
    identityVerified: value.identityVerified === true,
    funding: publicText(value.funding, 40),
    remaining: publicNumber(value.remaining),
    unit: publicText(value.unit, 40),
  };
}

function publicExecutionSources(value) {
  return (Array.isArray(value) ? value : [])
    .map(publicIdentity)
    .filter(Boolean);
}

function publicRelay(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    sequence: Number.isInteger(value.sequence) ? value.sequence : null,
    role: RELAY_ROLES.includes(value.role) ? value.role : publicText(value.role, 40),
    decision: publicText(value.decision, 40),
    reason: publicText(value.reason, 600),
    selectionReason: publicText(value.selectionReason, 600),
    failureCategory: publicText(value.failureCategory, 40),
    fromAdapterId: publicText(value.fromAdapterId, 200),
    toAdapterId: publicText(value.toAdapterId, 200),
    fromFunding: publicText(value.fromFunding || value.from?.funding, 40),
    toFunding: publicText(value.toFunding || value.to?.funding, 40),
    status: publicText(value.status, 40),
    time: publicText(value.time || value.at || value.createdAt, 80),
    startedAt: publicText(value.startedAt, 80),
    finishedAt: publicText(value.finishedAt, 80),
    outcome: publicText(value.outcome?.reason, 600),
    taskId: publicText(value.taskId, 200),
    targetTaskId: publicText(value.targetTaskId, 200),
    from: publicIdentity(value.from),
    to: publicIdentity(value.to),
    observedChanges: (Array.isArray(value.observedChanges) ? value.observedChanges : [])
      .map(item => publicText(item, 500))
      .filter(Boolean),
    excluded: (Array.isArray(value.excluded) ? value.excluded : [])
      .map(item => ({
        candidateId: publicText(item?.candidateId, 200),
        reason: publicText(item?.reason, 400),
      }))
      .filter(item => item.candidateId || item.reason),
  };
}

function publicRelays(value) {
  return (Array.isArray(value) ? value : [])
    .map(publicRelay)
    .filter(Boolean)
    .sort((left, right) => (left.sequence || 0) - (right.sequence || 0));
}

function publicInventory(value) {
  const candidates = (Array.isArray(value?.candidates) ? value.candidates : []).map(candidate => ({
    candidateId: publicText(candidate?.candidateId, 200),
    adapterId: publicText(candidate?.adapterId, 200),
    providerId: publicText(candidate?.providerId, 200),
    modelId: publicText(candidate?.modelId || candidate?.id, 256),
    health: publicText(candidate?.health, 80),
    funding: publicText(candidate?.funding, 40),
    remaining: publicNumber(candidate?.remaining),
    unit: publicText(candidate?.unit, 40),
    usedPercent: publicNumber(candidate?.usedPercent),
    runsOutAt: publicText(candidate?.runsOutAt, 80),
    cooldownUntil: publicText(candidate?.cooldownUntil, 80),
    contextLength: publicNumber(candidate?.contextLength),
    roleCapabilities: (Array.isArray(candidate?.roleCapabilities) ? candidate.roleCapabilities : [])
      .filter(role => RELAY_ROLES.includes(role)),
    identityVerified: candidate?.identityVerified === true,
  })).filter(candidate => candidate.candidateId);
  return {
    source: publicText(value?.source, 100) || 'unknown',
    gatewayReachable: value?.gatewayReachable === true,
    candidates,
    warnings: (Array.isArray(value?.warnings) ? value.warnings : [])
      .map(item => publicText(item, 500))
      .filter(Boolean),
    collectedAt: publicText(value?.collectedAt, 80),
  };
}
