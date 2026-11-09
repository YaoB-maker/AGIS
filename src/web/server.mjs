// AGIS 应用服务：一个进程同时服务对话和看板。
// 只读设计——看板不负责改状态，对话是唯一入口。

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGE } from "./ui.mjs";
import { createChat } from "./chat.mjs";
import { healthCheck } from "../adapters/registry.mjs";
import { RUNS_DIR } from "../store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_JS = path.join(HERE, "app.js");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

export function startServer({ port = 5180, host = "127.0.0.1" } = {}) {
  const chat = createChat();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    try {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return send(res, 200, PAGE, MIME[".html"]);
      }
      if (url.pathname === "/app.js") {
        return send(res, 200, fs.readFileSync(APP_JS, "utf8"), MIME[".js"]);
      }
      if (url.pathname === "/api/state") {
        return send(res, 200, JSON.stringify(await statePayload()), MIME[".json"]);
      }
      if (url.pathname === "/api/chat" && req.method === "POST") {
        return handleChat(req, res, chat);
      }
      if (url.pathname.startsWith("/api/run/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/run/".length));
        const data = runDetail(id);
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
    server.listen(port, host, () => resolve({ server, port, host, chat }));
  });
}

async function handleChat(req, res, chat) {
  const body = await readBody(req);
  let message = "";
  try {
    message = String(JSON.parse(body).message || "").trim();
  } catch {
    /* 空消息 */
  }
  if (!message) {
    return send(res, 400, JSON.stringify({ error: "empty message" }), MIME[".json"]);
  }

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
    await chat.handle(message, emit);
  } catch (e) {
    emit({ type: "status", text: "出错了：" + String(e.message || e) });
  } finally {
    res.end();
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1_000_000) req.destroy();
    });
    req.on("end", () => resolve(data));
  });
}

function send(res, code, body, type) {
  res.writeHead(code, {
    "Content-Type": type || "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function statePayload() {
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
      const summary = runSummary(id);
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

  return { adapters, runs, needsAttention, generatedAt: new Date().toISOString() };
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function runSummary(id) {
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
    if (last.status === "ok") okCount++;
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

function runDetail(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
  const dir = path.join(RUNS_DIR, id);
  if (!fs.existsSync(dir)) return null;
  const meta = readJsonSafe(path.join(dir, "meta.json"));
  if (!meta) return null;
  return { meta, tasks: loadTasks(dir) };
}
