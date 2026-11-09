// 执行器：把 N 份任务按并发上限派出去，收回来时先把 JSON 挖出来。
// 这里刻意不做重试——重试是主 agent 的判断，不是管线的默认动作。
//
// 两条硬约束（2026-11-09 修）：
//   1. 任何异常都不能让任务停在 running。执行器抛错也要落成结构化失败。
//   2. 每个任务一有结论就回调出去落盘，不等整批跑完。

import { makeResult, renderTaskPrompt, TASK_STATUS } from "./contract.mjs";
import { getAdapter } from "./adapters/registry.mjs";
import { runMock } from "./adapters/mock.mjs";
import { checkBoundary, snapshot } from "./guard.mjs";

/**
 * @param {object} p
 * @param {object[]} p.tasks
 * @param {string} p.adapter
 * @param {number} p.concurrency
 * @param {(msg:string)=>void} [p.log]
 * @param {(task:object)=>void} [p.onTaskStart]  任务开跑时回调（用于落 running 状态）
 * @param {(task:object, result:object)=>void} [p.onTaskDone] 任务一有结论就回调
 */
export async function executeAll({
  tasks,
  adapter,
  concurrency,
  log = () => {},
  onTaskStart,
  onTaskDone,
  enforceBoundary = true,
}) {
  const results = new Map();
  const queue = [...tasks];
  const running = new Set();

  // 回调抛错不能拖垮主流程
  const safeCall = (fn, ...args) => {
    if (typeof fn !== "function") return;
    try {
      fn(...args);
    } catch (e) {
      log(`⚠ 回调失败：${e.message}`);
    }
  };

  async function runOne(task) {
    const adapterId = task.adapterId || adapter;
    task.status = TASK_STATUS.RUNNING;
    task.adapterId = adapterId;
    log(`▶ 开始 ${task.id}（${task.title}）→ ${adapterId}`);
    safeCall(onTaskStart, task);

    // 执行前拍快照——用来事后核对 worker 有没有越界改文件
    let before = null;
    if (enforceBoundary && adapterId !== "mock") {
      try {
        before = snapshot(task.cwd);
      } catch {
        before = null;
      }
    }

    let res;
    try {
      if (adapterId === "mock") {
        res = await runMock({ task });
      } else {
        const ad = getAdapter(adapterId);
        res = await ad.run({
          prompt: renderTaskPrompt(task),
          cwd: task.cwd,
          timeoutMs: task.budgetMs,
        });
      }
    } catch (e) {
      // 未知执行器、适配器内部抛错、spawn 失败——一律转成结构化失败
      res = {
        ok: false,
        text: "",
        raw: null,
        durationMs: 0,
        error: `执行器异常：${e && e.message ? e.message : String(e)}`,
      };
    }

    if (!res || typeof res !== "object") {
      res = { ok: false, text: "", raw: null, durationMs: 0, error: "执行器没有返回结果对象" };
    }

    const parsed = extractResult(res);
    const result = makeResult({
      status: parsed.status,
      summary: parsed.summary,
      evidence: parsed.evidence,
      failure: parsed.failure,
      durationMs: Number(res.durationMs) || 0,
    });

    // 越界取证：worker 说改了 A，实际动了 B，这里能抓出来
    // 同时处理「超时但有产出」：活可能已经干完了，只是进程没退出，不能直接判失败
    if (before) {
      try {
        const after = snapshot(task.cwd);
        const boundary = checkBoundary(before, after, task.allowedPaths);
        result.evidence = result.evidence || { changedFiles: [], commands: [], notes: "" };
        result.evidence.observedChanges = boundary.inside.concat(boundary.outside);

        const isTimeout = result.status === TASK_STATUS.FAILED && /超时/.test(String(res.error || ""));
        if (isTimeout && boundary.inside.length > 0) {
          // 超时但确实产出了东西 → 交给验收判定，别在这里一棍子打死
          result.status = TASK_STATUS.TIMEOUT;
          result.summary = `执行器超时（${Math.round(task.budgetMs / 1000)}s），但已产生 ${boundary.inside.length} 处改动，交验收判定`;
          result.failure = {
            blockedAt: "执行器没有正常退出",
            changed: boundary.inside.slice(0, 8).join("、"),
            nextApproach: "验收通过即视为完成；不通过再改派",
          };
        }

        if (boundary.outside.length) {
          const note = `越界改动 ${boundary.outside.length} 处：${boundary.outside.slice(0, 5).join("、")}`;
          result.evidence.notes = result.evidence.notes
            ? `${result.evidence.notes}；${note}`
            : note;
          result.boundaryViolation = boundary.outside;
          // 违约就是违约：原本说成功也要降级
          if (result.status === TASK_STATUS.OK) {
            result.status = TASK_STATUS.FAILED;
            result.failure = {
              blockedAt: "改动了允许范围之外的文件",
              changed: boundary.outside.slice(0, 8).join("、"),
              nextApproach: "把允许路径放宽，或让 worker 只在边界内改",
            };
          }
        }
      } catch (e) {
        log(`⚠ 边界检查失败（不影响结果）：${e.message}`);
      }
    }

    task.status = result.status;
    results.set(task.id, { task, result, raw: String(res.text || "").slice(0, 4000) });
    safeCall(onTaskDone, task, result);

    const icon = result.status === TASK_STATUS.OK ? "✓" : "✗";
    log(`${icon} ${task.id} 结束：${result.status}（${((Number(res.durationMs) || 0) / 1000).toFixed(1)}s）`);
    return result;
  }

  await new Promise((resolve) => {
    const pump = () => {
      if (!queue.length && !running.size) return resolve();
      while (queue.length && running.size < concurrency) {
        const task = queue.shift();
        const p = runOne(task).finally(() => {
          running.delete(p);
          pump();
        });
        running.add(p);
      }
    };
    pump();
  });

  return results;
}

/** 从 worker 的输出里取结果 JSON。取不到就当失败处理——绝不当成功。 */
export function extractResult(res) {
  const text = String((res && res.text) || "");
  if (!res || (!res.ok && !text)) {
    return {
      status: TASK_STATUS.FAILED,
      summary: (res && res.error) || "执行器没有返回任何内容",
      evidence: {},
      failure: {
        blockedAt: (res && res.error) || "执行器异常",
        changed: "未知",
        nextApproach: "检查执行器是否可用后重派",
      },
    };
  }

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      if (obj && (obj.status === "ok" || obj.status === "failed")) {
        return obj;
      }
    } catch {
      /* 落到下面 */
    }
  }
  // 没按格式交差：算失败，但把原文留一句给上级判断
  return {
    status: TASK_STATUS.FAILED,
    summary: "执行器没有按契约交回 JSON",
    evidence: { notes: text.slice(0, 300) },
    failure: {
      blockedAt: "交差格式不合规",
      changed: "未知（需要人看一眼 raw 输出）",
      nextApproach: "在提示词里再强调一次只输出 JSON，或换执行器重派",
    },
  };
}
