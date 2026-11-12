#!/usr/bin/env node
// AGIS —— Agent Guild Intelligence System
// 一个主 agent 接需求、拆活、派出去、验收、汇总的最小实现。
// 零运行时依赖，只用 Node 自带模块。

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { buildHermesInvocation } from "./src/adapters/hermes.mjs";
import { makeTask, TASK_STATUS, taskBaseId } from "./src/contract.mjs";
import { planTask } from "./src/planner.mjs";
import { executeAll } from "./src/orchestrator.mjs";
import { planRetries } from "./src/retry.mjs";
import { configureMock } from "./src/adapters/mock.mjs";
import { healthCheck } from "./src/adapters/registry.mjs";
import { createRun, listRuns, writeJson } from "./src/store.mjs";
import { runPipeline } from "./src/pipeline.mjs";
import { loadEnv } from "./src/env.mjs";
import { FUNDING_ORDER, RELAY_ROLES, defaultRoutingConfig, loadRoutingConfig } from "./src/model-routing.mjs";
import { collectModelInventory } from "./src/model-inventory.mjs";

// 先把本地凭证读进来，再跑任何命令
loadEnv();

const args = process.argv.slice(2);
const cmd = args[0] || "help";

function flag(name, fallback) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return args[i + 1] ?? fallback;
}
function has(name) {
  return args.includes(`--${name}`);
}

const invokedFile=process.argv[1]?pathToFileURL(path.resolve(process.argv[1])).href:null;
if(invokedFile===import.meta.url)main().catch((err) => {
  console.error("AGIS 崩了：", err.message);
  process.exit(1);
});

async function main() {
  if (cmd === "help" || has("help")) return help();
  if (cmd === "runs") return showRuns();
  if (cmd === "demo") return demo();
  if (cmd === "doctor") return doctor();
  if (cmd === "web") return webCmd();
  if (cmd === "launch-check") return launchCheck();
  if (cmd === "run") return run(goalArg());
  if (cmd === "plan") return planOnly(goalArg());
  return help();
}

// 启动预检只检查本机配置，不执行 Hermes 或发起模型请求。
function launchCheck() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('需要 Node.js 20 或更高版本');
  const mainAgent = process.env.AGIS_MAIN_AGENT || 'hermes';
  if (!['hermes', 'magpie'].includes(mainAgent)) throw new Error(`未知 AGIS_MAIN_AGENT：${mainAgent}`);
  if (mainAgent === 'hermes') {
    const invocation = buildHermesInvocation();
    if (!fs.statSync(invocation.bin, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Hermes Python 不存在，请检查 .env.local 中的 AGIS_HERMES_ROOT / AGIS_HERMES_PYTHON');
    }
    const source = path.join(invocation.env.AGIS_HERMES_SOURCE, 'run_agent.py');
    if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Hermes 源码不存在，请检查 .env.local 中的 AGIS_HERMES_ROOT（需含 hermes-agent/run_agent.py）');
    }
  }
  console.log(JSON.stringify({ ok: true, node: process.versions.node, mainAgent }));
}

// 可视化工作台：新服务常驻；复用服务的启动进程立即退出。
async function webCmd() {
  const port = Number(flag("port", 5180));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1–65535 的整数');
  const url = `http://127.0.0.1:${port}`;
  const { startServer } = await import("./src/web/server.mjs");

  try {
    await startServer({ port });
    console.log(`\nAGIS 已启动：${url}`);
    console.log("按 Ctrl+C 停止\n");
  } catch (e) {
    if (e.code === "EADDRINUSE") {
      let identity;
      try {
        const response = await fetch(`${url}/api/identity`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2000) });
        if (response.ok) identity = await response.json();
      } catch { /* 失败、重定向和非 JSON 都不能确认服务身份。 */ }
      const expectedRoot=path.resolve(process.cwd());
      const sameRoot=value=>{
        if(typeof value!=='string'||!value)return false;
        const actual=path.resolve(value);
        return process.platform==='win32'?actual.toLowerCase()===expectedRoot.toLowerCase():actual===expectedRoot;
      };
      const valid=identity?.app==='agis'
        && identity?.version===1
        && identity?.protocolVersion===1
        && typeof identity.appVersion==='string' && Boolean(identity.appVersion)
        && typeof identity.buildId==='string' && Boolean(identity.buildId)
        && typeof identity.startupInstance==='string' && Boolean(identity.startupInstance)
        && sameRoot(identity.workspace)
        && sameRoot(identity.workbenchRoot);
      if (!valid) throw new Error(`端口 ${port} 已被占用，GET /api/identity 未确认兼容的 app=agis 身份、协议、构建、启动实例与工作台根目录；请关闭占用程序或使用 --port 指定其他端口`);
      console.log(`端口 ${port} 已确认兼容的 AGIS 身份，复用现有服务：${url}`);
      if (!has("no-open")) openWindow(url);
      return;
    } else {
      throw e;
    }
  }

  if (!has("no-open")) openWindow(url);
}

// 用浏览器的 app 模式开一个独立窗口：没有地址栏、没有标签页，任务栏一个独立图标
function openWindow(url) {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  const browser = candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  try {
    if (browser) {
      const child = spawn(browser, [`--app=${url}`, "--window-size=1400,880"], {
        detached: true,
        stdio: "ignore",
      });
      child.on('error', () => console.log(`打不开窗口，请手动访问 ${url}`));
      child.unref();
    } else {
      const child = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true });
      child.on('error', () => console.log(`打不开窗口，请手动访问 ${url}`));
      child.unref();
    }
  } catch {
    console.log(`打不开窗口，请手动访问 ${url}`);
  }
}

// 目标只取紧跟在命令后面的那一个参数，别把 --cwd 的值也算进去
function goalArg() {
  const second = args[1];
  if (second && !second.startsWith("--")) return second;
  return flag("goal", "");
}

// 体检：哪些 agent 现在真的能调
async function doctor() {
  const rows = await healthCheck();
  console.log("\n执行器体检\n");
  const QUOTA_LABEL = { subscription: "订阅", credits: "积分", api: "按量", free: "免费" };
  for (const r of rows) {
    const icon = r.ok ? "✓" : "✗";
    const quota = QUOTA_LABEL[r.quota] || r.quota;
    console.log(`  ${icon} ${r.name.padEnd(18)} [${quota}]  ${r.reason}`);
  }
  const ok = rows.filter((r) => r.ok).length;
  console.log(`\n可用 ${ok} / ${rows.length}`);

  const cwd=path.resolve(flag("cwd",process.cwd()));
  let routing;
  try {
    routing=loadRoutingConfig(cwd);
  } catch (error) {
    console.log(`\nAgent 接力\n\n  配置读取失败：${error.message}（本次按默认配置只读检查）`);
    routing=defaultRoutingConfig();
  }
  const funding=(routing.fundingOrder || FUNDING_ORDER)
    .map(item=>({credits:"积分",subscription:"订阅",free:"免费",cash_balance:"现金余额",metered:"按量",unknown:"未知"}[item] || item));
  console.log("\nAgent 接力 · 只读\n");
  console.log(`  状态：${routing.enabled?"已启用":"已停用"} · 每个角色最多 ${routing.maxHopsPerRole} 次`);
  console.log(`  积分优先：${funding.join(" → ")}`);
  let inventory;
  try {
    inventory=await collectModelInventory({cwd,config:routing});
  } catch (error) {
    console.log(`  Magpie 库存：读取失败 · ${error.message}`);
  }
  if (inventory) {
    const candidates=Array.isArray(inventory.candidates)?inventory.candidates:[];
    const roleLabels={main:"主控",execute:"执行",verify:"验收",reflect:"复盘"};
    console.log(`  Magpie 网关：${inventory.gatewayReachable?"可读取":"不可用"} · 候选记录 ${candidates.length} 个`);
    for (const role of RELAY_ROLES) {
      const capable=candidates.filter(item=>Array.isArray(item.roleCapabilities)&&item.roleCapabilities.includes(role));
      const summary=capable.slice(0,5).map(item=>`${item.modelId||item.adapterId||item.candidateId} [${item.funding||"unknown"} / ${item.health||"unknown"}]`).join("、");
      console.log(`  ${roleLabels[role]}候选：${capable.length}${summary?` · ${summary}`:""}`);
    }
    for (const warning of Array.isArray(inventory.warnings)?inventory.warnings:[]) {
      console.log(`  库存提示：${warning}`);
    }
  }
  console.log("  实际调用：另行由用户在设置中显式触发；本次 doctor 不发起模型调用。");
}

function help() {
  console.log(`
AGIS v0.2.0 —— 任务契约 + 验收层 + 执行器路由的多 agent 编排器

用法：
  node agis.mjs run "<一句话目标>" [选项]
  node agis.mjs plan "<一句话目标>"     只拆任务，不执行
  node agis.mjs demo                    零成本演示（mock 执行器，含改派）
  node agis.mjs doctor                  体检：哪些 agent 现在真能调
  node agis.mjs web [--port 5180]       启动或确认身份后复用工作台
  node agis.mjs launch-check            仅检查 Node / Hermes 本机路径
  node agis.mjs runs                    看历史运行

选项：
  --cwd <路径>        工作目录（默认当前目录）
  --adapter <名字>    auto（默认）| claude | codex | qoder | dsh | mock
  --concurrency <n>   同时跑几个 worker（默认 2）
  --no-verify         跳过验收（不推荐，等于失去这一层的意义）

设计要点：
  1. worker 看不到主对话，所有上下文必须在任务契约里。
  2. 结果是结构化的，必须带证据；失败必须回答「卡在哪 / 改了什么 / 下次怎么办」。
  3. 验收由独立会话做，不信执行者的自述。
  4. 失败会带着失败上下文改派一次，最多两次尝试。
  5. Agent 接力只在余额不足后由主机执行，固定积分优先，每个角色最多一次。
`);
}

// ---------- 主流程 ----------

function mockTask(goal) {
  return {
    id: 't1', title: '模拟任务',
    goal: `${goal}\n这是本地零成本模拟，仅演示结构化结果与状态流转，不生成业务文件，不执行真实命令。`,
    acceptance: ['模拟返回结构化结果，不作真实验收'], allowedPaths: ['.'], adapterId: 'mock',
  };
}

async function run(goalFromArgs) {
  const goal = goalFromArgs || flag("goal", "");
  if (!goal) {
    console.error("缺少目标。用法：node agis.mjs run \"给项目补一份 README\"");
    process.exit(1);
  }
  const cwd = path.resolve(flag("cwd", process.cwd()));
  const adapter = flag("adapter", "auto");
  const concurrency = Math.max(1, Number(flag("concurrency", 2)) || 2);
  const mock = adapter === 'mock';
  const doVerify = !mock && !has("no-verify");
  if (mock) console.log('模拟模式：使用固定单任务计划，不调用真实规划器、模型或独立验收；结果不代表真实完成。');

  console.log(`\n目标：${goal}`);
  console.log(`目录：${cwd}`);
  console.log(`执行器：${adapter} · 并发：${concurrency} · 验收：${doVerify ? "开" : "关"}\n`);

  // 主流程只有一份，命令行和网页共用（见 src/pipeline.mjs）
  const { runCtx, tasks, results, verdicts } = await runPipeline({
    goal,
    cwd,
    adapter,
    concurrency,
    doVerify,
    ...(mock ? { taskPlan: [mockTask(goal)] } : {}),
    log: (line) => console.log(line),
  });

  const report = buildReport({ runCtx, goal, tasks, results, verdicts, cwd });
  fs.writeFileSync(path.join(runCtx.dir, "report.md"), report, "utf8");
  if (mock) {
    const metaFile = path.join(runCtx.dir, 'meta.json');
    writeJson(metaFile, { ...JSON.parse(fs.readFileSync(metaFile, 'utf8')), simulated: true });
  }
  console.log("\n⑤ 汇总\n");
  console.log(report);
  console.log(`\n产物目录：${runCtx.dir}`);
}


async function planOnly(goalFromArgs) {
  const goal = goalFromArgs || flag("goal", "");
  if (!goal) {
    console.error("缺少目标。");
    process.exit(1);
  }
  const cwd = path.resolve(flag("cwd", process.cwd()));
  const plan = flag('adapter', 'auto') === 'mock'
    ? { tasks: [makeTask({ ...mockTask(goal), cwd })], adapter: 'mock', simulated: true }
    : await planTask({ goal, cwd });
  console.log(JSON.stringify(plan, null, 2));
}

// ---------- 报告 ----------

export function buildReport({ runCtx, goal, tasks, results, verdicts, cwd }) {
  // 按原始任务分组：重试和接力都归入同一条任务线。
  const groups = new Map();
  for (const t of tasks) {
    const base = taskBaseId(t.id);
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(t);
  }

  const finalOk = (attempts) => {
    const last = attempts[attempts.length - 1];
    return last.status === TASK_STATUS.OK;
  };
  const okCount = [...groups.values()].filter(finalOk).length;
  const badCount = groups.size - okCount;

  const lines = [
    `# AGIS 运行报告`,
    "",
    `- 目标：${goal}`,
    `- 目录：${cwd}`,
    `- 运行 ID：${runCtx.id}`,
    `- 结果：${okCount} 通过 / ${badCount} 未通过（共 ${groups.size} 条任务）`,
    ...(tasks.some(t => t.adapterId === 'mock') ? ['- 模式：模拟结果，未生成业务文件，未做真实独立验收。'] : []),
    "",
  ];

  for (const [base, attempts] of groups) {
    const last = attempts[attempts.length - 1];
    const icon = last.status === TASK_STATUS.OK ? "✓" : "✗";
    const tried = attempts.length > 1 ? `（共尝试 ${attempts.length} 次）` : "";
    lines.push(`## ${icon} ${base} · ${attempts[0].title.replace(/（(?:改派|接力)）$/, "")}${tried}`);
    lines.push("");

    for (const t of attempts) {
      const r = results.get(t.id)?.result;
      const v = verdicts.get(t.id);
      if (attempts.length > 1) {
        lines.push(`### 第 ${t.attempt} 次 · ${t.id}`);
        lines.push("");
      }
      lines.push(`- 状态：\`${t.status}\` · 执行器：${t.adapterId || "?"}`);
      if (r) {
        lines.push(`- 摘要：${r.summary || "（无）"}`);
        const files = r.evidence?.changedFiles || [];
        if (files.length) lines.push(`- 改动：${files.map((f) => `\`${f}\``).join("、")}`);
        const cmds = r.evidence?.commands || [];
        if (cmds.length) lines.push(`- 命令：${cmds.map((c) => `\`${c}\``).join("、")}`);
        if (r.evidence?.notes) lines.push(`- 备注：${r.evidence.notes}`);
        if (r.failure) {
          lines.push(`- 卡在：${r.failure.blockedAt}`);
          lines.push(`- 已改：${r.failure.changed}`);
          lines.push(`- 下次：${r.failure.nextApproach}`);
        }
      }
      if (v) lines.push(`- 验收：**${v.verdict}** — ${v.reason}`);
      lines.push("");
    }
  }

  if (badCount) {
    lines.push("## 需要人看一眼的地方");
    lines.push("");
    for (const [base, attempts] of groups) {
      if (finalOk(attempts)) continue;
      const last = attempts[attempts.length - 1];
      const r = results.get(last.id)?.result;
      lines.push(`- ${base}（${last.title}）：${r?.failure?.nextApproach || "见上方详情"}`);
    }
  }
  return lines.join("\n");
}

// ---------- 演示 ----------

async function demo() {
  const cwd = path.resolve("demo-workspace");
  fs.mkdirSync(cwd, { recursive: true });

  const runCtx = createRun({ goal: "（演示）验证 AGIS 管路", adapter: "mock", concurrency: 2 });
  console.log(`\n═══ AGIS 演示 ${runCtx.id} ═══`);
  console.log("这个模式不联网、不花额度，只验证：契约校验 → 并行派发 → 验收 → 改派 → 汇总\n");

  const specs = [
    {
      id: "t1", title: "写一个说明文件",
      goal: "在 demo 目录下创建 notes.md，说明 AGIS 的用途和一条使用示例。",
      acceptance: ["notes.md 存在", "内容提到 AGIS"],
      allowedPaths: ["notes.md"],
    },
    {
      id: "t2", title: "写一个自检脚本",
      goal: "在 demo 目录下创建 check.mjs，打印 AGIS_OK。",
      acceptance: ["check.mjs 存在", "包含 AGIS_OK"],
      allowedPaths: ["check.mjs"],
    },
  ];

  const tasks = specs.map((s) => makeTask({ ...s, cwd }));
  writeJson(path.join(runCtx.dir, "plan.json"), tasks);
  console.log(`① 契约校验通过，共 ${tasks.length} 个任务`);
  for (const t of tasks) console.log(`   - ${t.id}  ${t.title}`);

  console.log("\n② 并行执行（mock）");
  // 演示改派：让 t2 第一次必定失败，看它会不会带着失败原因重派成功
  configureMock({ failFirstIds: ["t2"] });
  const results = await executeAll({
    tasks, adapter: "mock", concurrency: 2,
    log: (m) => console.log("   " + m),
  });

  console.log("\n③ 验收（mock 模式直接判，省额度）");
  const verdicts = new Map();
  for (const t of tasks) {
    const r = results.get(t.id).result;
    const v = r.status === TASK_STATUS.OK
      ? { verdict: "pass", reason: "模拟通过：仅演示状态流转，未核对真实文件", by: 'mock', simulated: true }
      : { verdict: "fail", reason: "模拟失败：执行者自报失败", by: 'mock', simulated: true };
    verdicts.set(t.id, v);
    console.log(`   ${v.verdict === "pass" ? "✓" : "✗"} ${t.id}：${v.reason}`);
  }

  // 改派演示：失败的任务带上失败原因再派一次
  const allTasks = [...tasks];
  const retries = planRetries(tasks, results, verdicts, {});
  if (retries.length) {
    console.log(`\n④ 改派 ${retries.length} 个失败任务`);
    for (const { original, retry } of retries) {
      console.log(`   ↻ ${original.id} → ${retry.id}（新任务里带了失败上下文）`);
      const rr = await executeAll({
        tasks: [retry], adapter: "mock", concurrency: 1,
        log: (m) => console.log("     " + m),
      });
      const r2 = rr.get(retry.id);
      results.set(retry.id, r2);
      allTasks.push(retry);
      const ok = r2.result.status === TASK_STATUS.OK;
      const v2 = ok
        ? { verdict: "pass", reason: "模拟改派通过，未做真实独立验收", by: 'mock', simulated: true }
        : { verdict: "fail", reason: "模拟改派后依然失败", by: 'mock', simulated: true };
      verdicts.set(retry.id, v2);
      console.log(`     ${ok ? "✓" : "✗"} ${v2.reason}`);
    }
  }

  for (const [id, r] of results) {
    writeJson(path.join(runCtx.dir, "tasks", `${id}.task.json`), r.task);
    writeJson(path.join(runCtx.dir, "tasks", `${id}.result.json`), r.result);
    writeJson(path.join(runCtx.dir, "tasks", `${id}.verify.json`), verdicts.get(id));
  }
  const report = buildReport({ runCtx, goal: "（演示）", tasks: allTasks, results, verdicts, cwd });
  fs.writeFileSync(path.join(runCtx.dir, "report.md"), report, "utf8");
  writeJson(path.join(runCtx.dir, 'meta.json'), { ...runCtx.meta, simulated: true, finishedAt: new Date().toISOString() });
  console.log("\n⑤ 汇总\n");
  console.log(report);
  console.log(`\n产物目录：${runCtx.dir}`);
}

function showRuns() {
  const runs = listRuns();
  if (!runs.length) {
    console.log("还没有运行记录。先跑一次：node agis.mjs demo");
    return;
  }
  for (const id of runs.slice(0, 20)) {
    const meta = path.join("runs", id, "meta.json");
    let line = id;
    try {
      const m = JSON.parse(fs.readFileSync(meta, "utf8"));
      line += `  ${m.adapter}  ${m.goal.slice(0, 40)}`;
    } catch {
      /* ignore */
    }
    console.log(line);
  }
}
