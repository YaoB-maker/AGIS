// 编排主流程：规划 → 执行 → 验收 → 改派 → 落盘。
// 命令行和网页以前各写了一份，改一处漏一处（2026-11-09 的验收 bug 就是这么来的）。
// 现在只有这一份，两边都调它，区别只在怎么把进度说出去。

import fs from "node:fs";
import path from "node:path";
import { makeTask, TASK_STATUS } from "./contract.mjs";
import { planTask } from "./planner.mjs";
import { executeAll } from "./orchestrator.mjs";
import { verify } from "./verifier.mjs";
import { planRetries } from "./retry.mjs";
import { pickAdapter } from "./adapters/registry.mjs";
import { createRun, writeJson, writeRaw } from "./store.mjs";

/**
 * @param {object} p
 * @param {string} p.goal
 * @param {string} p.cwd
 * @param {string} [p.adapter]          执行器 id 或 "auto"
 * @param {number} [p.concurrency]
 * @param {boolean} [p.doVerify]
 * @param {string} [p.plannerAdapter]
 * @param {string} [p.verifierAdapter]
 * @param {(line:string)=>void} [p.log]       纯文本进度（命令行用）
 * @param {(ev:object)=>void} [p.emit]        结构化事件（网页用）
 * @returns {Promise<{runCtx, tasks, results, verdicts, summary}>}
 */
export async function runPipeline({
  goal,
  cwd,
  adapter = "auto",
  concurrency = 2,
  doVerify = true,
  plannerAdapter,
  verifierAdapter,
  log = () => {},
  emit = () => {},
}) {
  const say = (text) => {
    log(text);
    emit({ type: "log", text });
  };

  // 0) 选执行器
  let adapterId = adapter;
  if (adapterId === "auto") {
    const picked = await pickAdapter({ tag: "general" });
    adapterId = picked?.id || "claude";
    emit({ type: "status", text: `自动选择执行器：${adapterId}` });
  }

  const runCtx = createRun({ goal, adapter: adapterId, concurrency });

  // 每个任务一有结论就落盘，不等整批跑完
  const persist = (t, r) => {
    writeJson(path.join(runCtx.dir, "tasks", `${t.id}.task.json`), t);
    if (r) writeJson(path.join(runCtx.dir, "tasks", `${t.id}.result.json`), r);
  };

  // 1) 规划
  emit({ type: "status", text: "规划中…" });
  log("① 规划中……");
  const plan = await planTask({ goal, cwd, adapter: plannerAdapter });
  writeRaw(runCtx, "plan.raw.txt", JSON.stringify(plan, null, 2));
  if (plan.fallback) log("   ⚠ 规划器输出不可解析，退回单任务模式");

  const tasks = plan.tasks.map((t) => makeTask({ ...t, cwd }));
  writeJson(path.join(runCtx.dir, "plan.json"), tasks);
  log(`   拆出 ${tasks.length} 个任务：`);
  for (const t of tasks) log(`   - ${t.id}  ${t.title}`);
  emit({ type: "plan", runId: runCtx.id, tasks: tasks.map((t) => ({ id: t.id, title: t.title })) });

  // 2) 执行
  log(`\n② 执行中……（${adapterId}）`);
  const results = await executeAll({
    tasks,
    adapter: adapterId,
    concurrency,
    log: (m) => log("   " + m),
    onTaskStart: (t) => persist(t),
    onTaskDone: (t, r) => persist(t, r),
  });

  // 3) 验收
  const verdicts = new Map();
  if (doVerify) {
    log("\n③ 验收中……");
    for (const t of tasks) {
      const r = results.get(t.id);
      if (!r) continue;
      emit({ type: "status", text: `验收 ${t.id}…` });
      const v = await verify({ task: t, result: r.result, cwd, adapter: verifierAdapter });
      verdicts.set(t.id, v);
      if (r.result.status === TASK_STATUS.OK && v.verdict === "fail") {
        r.result.status = TASK_STATUS.REJECTED;
        t.status = TASK_STATUS.REJECTED;
      } else if (r.result.status === TASK_STATUS.TIMEOUT && v.verdict === "pass") {
        // 执行器超时，但产出经核实是对的：算完成
        r.result.status = TASK_STATUS.OK;
        t.status = TASK_STATUS.OK;
        log(`   （${t.id} 执行器超时，但验收通过，判为完成）`);
      } else if (r.result.status === TASK_STATUS.TIMEOUT && v.verdict === "fail") {
        r.result.status = TASK_STATUS.REJECTED;
        t.status = TASK_STATUS.REJECTED;
        log(`   （${t.id} 执行器超时且验收未过，判为失败）`);
      }
      log(`   ${v.verdict === "pass" ? "✓" : "✗"} ${t.id}：${v.reason}`);
      writeJson(path.join(runCtx.dir, "tasks", `${t.id}.verify.json`), v);
      persist(t, r.result);
    }
  }

  // 4) 改派一次
  const allTasks = [...tasks];
  if (doVerify) {
    const retries = planRetries(tasks, results, verdicts, {});
    if (retries.length) {
      log(`\n④ 改派 ${retries.length} 个失败任务（最多再试一次）`);
      for (const { original, retry } of retries) {
        log(`   ↻ ${original.id} → ${retry.id}`);
        emit({ type: "status", text: `改派 ${original.id} → ${retry.id}…` });
        const rr = await executeAll({
          tasks: [retry],
          adapter: adapterId,
          concurrency: 1,
          log: (m) => log("     " + m),
          onTaskStart: (t) => persist(t),
          onTaskDone: (t, r) => persist(t, r),
        });
        const r2 = rr.get(retry.id);
        if (!r2) continue;
        results.set(retry.id, r2);
        allTasks.push(retry);

        const v2 = await verify({ task: retry, result: r2.result, cwd, adapter: verifierAdapter });
        verdicts.set(retry.id, v2);
        // 改派后验收不过，同样要改判——否则汇总会把失败说成成功
        if (r2.result.status === TASK_STATUS.OK && v2.verdict === "fail") {
          r2.result.status = TASK_STATUS.REJECTED;
          retry.status = TASK_STATUS.REJECTED;
        } else if (r2.result.status === TASK_STATUS.TIMEOUT && v2.verdict === "pass") {
          r2.result.status = TASK_STATUS.OK;
          retry.status = TASK_STATUS.OK;
          log(`     （${retry.id} 执行器超时，但验收通过，判为完成）`);
        }
        log(`     ${v2.verdict === "pass" ? "✓" : "✗"} 改派后：${v2.reason}`);
        writeJson(path.join(runCtx.dir, "tasks", `${retry.id}.verify.json`), v2);
        persist(retry, r2.result);
      }
    }
  }

  // 5) 收尾
  writeJson(path.join(runCtx.dir, "meta.json"), {
    ...runCtx.meta,
    finishedAt: new Date().toISOString(),
  });

  const summary = buildSummary(allTasks, results, verdicts);
  return { runCtx, tasks: allTasks, results, verdicts, summary, adapter: adapterId };
}

/** 把结果压成一段人话。 */
export function buildSummary(tasks, results, verdicts) {
  const groups = new Map();
  for (const t of tasks) {
    const base = t.id.replace(/-r\d+$/, "");
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(t);
  }
  const lines = [];
  let ok = 0;
  let bad = 0;
  for (const [base, attempts] of groups) {
    const last = attempts[attempts.length - 1];
    const r = results.get(last.id)?.result;
    const v = verdicts.get(last.id);
    const good = last.status === TASK_STATUS.OK;
    if (good) ok++;
    else bad++;
    const icon = good ? "✓" : "✗";
    const tried = attempts.length > 1 ? `（第 ${attempts.length} 次才成）` : "";
    lines.push(`${icon} ${base} ${attempts[0].title.replace(/（改派）$/, "")}${tried}`);
    if (r?.summary) lines.push(`  ${r.summary}`);
    if (r?.failure) lines.push(`  卡在：${r.failure.blockedAt}`);
    if (v) lines.push(`  验收：${v.verdict} — ${v.reason}`);
  }
  const head = bad === 0 ? `全部做完了（${ok} 条）` : `做完 ${ok} 条，${bad} 条没成`;
  return `${head}\n\n${lines.join("\n")}`;
}
