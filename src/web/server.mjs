// AGIS 应用服务：一个进程同时服务对话和看板。
// 所有执行入口共用持久工作管理层，浏览器连接不持有任务生命周期。

import crypto from 'node:crypto';
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGE } from "./ui.mjs";
import { createChat, mainAgentInfo } from "./chat.mjs";
import { healthCheck } from "../adapters/registry.mjs";
import { createJobs } from '../jobs.mjs';
import { prepareRetry } from '../main-agent.mjs';
import { getSettings, saveSettings, testConnection, modelHealth } from '../settings.mjs';
import { listArtifacts,readArtifact } from '../artifacts.mjs';
import {saveUpload,listUploads,readUpload} from '../uploads.mjs';
import { runtimeCompatibility } from '../runtime-compat.mjs';
import { buildHermesInvocation } from '../adapters/hermes.mjs';


const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = path.join(HERE, "app.js");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

export function startServer({ port = 5180, host = "127.0.0.1", cwd = process.cwd(), createAgent = createChat,
  createJobManager = createJobs,
  policySnapshot = async () => (await import('../policy.mjs')).policySnapshot(),
  listLearningVersions = async dir => (await import('../learning.mjs')).listLearningVersions(dir),
  restoreLearningVersion = async (...args) => (await import('../learning.mjs')).restoreLearningVersion(...args),
} = {}) {
  let jobs;
  let restoring = false;
  const submit = input => { if (restoring) throw new Error('经验版本正在恢复，请稍后提交新工作'); return jobs.submit(input); };
  const chat = {accept:(message,options={})=>submit({message,requestId:options.requestId||crypto.randomUUID(),attachments:options.attachments||[]}),handle: async (message,emit,options={}) => {const job=options.job||chat.accept(message,options);let after=0;while(true){for(const event of jobs.events(job.id,after)){emit(event);after=event.eventId;}if(job.finishedAt)break;await new Promise(r=>setTimeout(r,100));}}};

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      const json=(code,data)=>send(res,code,JSON.stringify(data),MIME['.json']);
      if(url.pathname==='/api/policy') {
        if(req.method!=='GET')return json(405,{error:'仅支持 GET'});
        return json(200,await policySnapshot());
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
        try{return json(200,await restoreLearningVersion(cwd,id,{home:buildHermesInvocation({cwd}).home}));}
        catch(error){return json(error.statusCode || error.status || (error.code==='ENOENT'?404:409),{error:error.message || '经验恢复失败'});}
        finally{restoring=false;}
      }
      if(url.pathname==='/api/uploads'){if(req.method==='GET')return json(200,listUploads(cwd));if(req.method!=='POST')return json(405,{error:'仅支持GET或POST'});try{return json(201,await saveUpload(cwd,url.searchParams.get('name'),req));}catch(error){return json(400,{error:error.message});}}
      const uploadRoute=url.pathname.match(/^\/api\/uploads\/([a-f0-9-]+)$/);if(uploadRoute&&req.method==='GET'){try{return json(200,readUpload(cwd,uploadRoute[1]));}catch(error){return json(404,{error:error.message});}}
      if(url.pathname==='/api/runtime-compat')return json(200,runtimeCompatibility(cwd));
      const amendRoute=url.pathname.match(/^\/api\/jobs\/([a-z0-9-]+)\/amend$/);
      if(amendRoute&&req.method==='POST'){if(restoring)return json(409,{error:'经验正在恢复'});let body;try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为JSON'});}try{return json(202,await jobs.amend(amendRoute[1],body));}catch(error){return json(409,{error:error.message});}}
      const artifactRoute=url.pathname.match(/^\/api\/run\/([A-Za-z0-9._-]+)\/(artifacts|artifact)$/);
      if(artifactRoute){if(req.method!=='GET')return json(405,{error:'仅支持GET'});try{if(artifactRoute[2]==='artifacts')return json(200,listArtifacts(cwd,artifactRoute[1]));const file=readArtifact(cwd,artifactRoute[1],url.searchParams.get('path'));if(file.kind==='image'){res.writeHead(200,{'Content-Type':file.mime,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'"});return res.end(file.content);}return json(200,file);}catch(error){return json(error.statusCode||404,{error:error.message});}}
      if(url.pathname==='/api/identity')return json(200,{app:'agis',version:1,workspace:path.resolve(cwd)});
      if(url.pathname==='/api/settings'){if(req.method==='PATCH')return json(200,saveSettings(cwd,JSON.parse(await readBody(req))));return json(200,getSettings(cwd));}
      if(url.pathname==='/api/health/check'&&req.method==='POST')return json(200,await testConnection(cwd));
      if(url.pathname==='/api/health')return json(200,modelHealth(cwd));
      if(url.pathname==='/api/conversation') {let legacy=[];try{legacy=JSON.parse(fs.readFileSync(path.join(cwd,'.agis/conversation-legacy.json'),'utf8'));}catch{}return json(200,{legacy,jobs:jobs.list()});}
      if(url.pathname==='/api/jobs') {if(req.method==='POST'){let body;try{body=JSON.parse(await readBody(req));}catch{return json(400,{error:'请求必须为 JSON 对象'});}try{return json(202,submit(body));}catch(e){return json(409,{error:e.message});}}return json(200,jobs.list());}
      const jobRoute=url.pathname.match(/^\/api\/jobs\/([a-z0-9-]+)(?:\/(events|stop))?$/);
      if(jobRoute){const job=jobs.get(jobRoute[1]);if(!job)return json(404,{error:'工作不存在'});if(jobRoute[2]==='stop'&&req.method==='POST')return json(200,await jobs.stop(job.id));if(jobRoute[2]==='events'){let after=Number(url.searchParams.get('after'))||0;res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache'});let closed=false;res.on('close',()=>closed=true);while(!closed){for(const e of jobs.events(job.id,after)){res.write(`id: ${e.eventId}\ndata: ${JSON.stringify(e)}\n\n`);after=e.eventId;}if(job.finishedAt)break;await new Promise(r=>setTimeout(r,200));}return res.end();}return json(200,job);}
      const retryRoute=url.pathname.match(/^\/api\/run\/([A-Za-z0-9._-]+)\/(retry-preview|retry|learning)$/);
      if(retryRoute){const id=retryRoute[1];if(retryRoute[2]==='retry-preview')return json(200,prepareRetry(cwd,id));if(retryRoute[2]==='retry'&&req.method==='POST'){const body=JSON.parse(await readBody(req));try{return json(202,submit({message:'按原标准继续未完成任务',retryRunId:id,requestId:body.requestId}));}catch(error){return json(409,{error:error.message});}}if(retryRoute[2]==='learning'){const data=runDetail(id,cwd);if(!data)return json(404,{error:'运行不存在'});const home=buildHermesInvocation({cwd}).home;const files=(data.learning?.changedFiles||[]).filter(f=>/^(memories|skills)\//.test(f)&&!f.split(/[\\/]/).includes('..')).map(f=>{try{const file=path.resolve(home,f);const real=fs.realpathSync(file);if(!real.startsWith(fs.realpathSync(home)+path.sep))return null;return {path:f,content:fs.readFileSync(file,'utf8').slice(0,50000)};}catch{return null;}}).filter(Boolean);return json(200,{...data.learning,files});}}
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return send(res, 200, PAGE, MIME[".html"]);
      }
      if(url.pathname==="/layout.js")return send(res,200,fs.readFileSync(path.join(HERE,"layout.js"),"utf8"),MIME[".js"]);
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
        const id = decodeURIComponent(url.pathname.slice("/api/run/".length));
        const data = runDetail(id,cwd);
        if (!data) return send(res, 404, JSON.stringify({ error: "not found" }), MIME[".json"]);
        return send(res, 200, JSON.stringify(data), MIME[".json"]);
      }
      send(res, 404, "not found", "text/plain; charset=utf-8");
    } catch (e) {
      send(res, 500, JSON.stringify({ error: String(e.message || e) }), MIME[".json"]);
    }
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.on("close",()=>{try{jobs?.close();}catch{}});
    server.listen(port, host, () => {try{jobs=createJobManager({cwd,createAgent});resolve({server,port:server.address().port,host,chat});}catch(error){server.close();reject(error);}});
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
    const base = String(t.id || "").replace(/-r\d+$/, "");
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
  return { meta, tasks: loadTasks(dir), learning: readJsonSafe(path.join(dir, 'learning.json')), mainAgent: readJsonSafe(path.join(dir, 'main-agent.json')) };
}
