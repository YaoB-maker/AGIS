// 改派、解析、验收判定的单元测试：全都不依赖模型。
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeTask } from "../src/contract.mjs";
import { buildRetryTask, planRetries, RETRY_LIMITS } from "../src/retry.mjs";
import { extractResult } from "../src/orchestrator.mjs";
import { parsePlan } from "../src/planner.mjs";
import { parseVerdict } from "../src/verifier.mjs";

const spec = {
  id: "t1",
  title: "写文件",
  goal: "在项目根目录创建 notes.md，写一句说明用途的话，至少二十个字符。",
  acceptance: ["notes.md 存在"],
  allowedPaths: ["notes.md"],
  cwd: process.cwd(),
};

test("改派任务会带上次的失败三件套", () => {
  const task = makeTask(spec);
  const result = {
    status: "failed",
    summary: "没写成",
    failure: { blockedAt: "权限不足", changed: "无", nextApproach: "换目录" },
  };
  const retry = buildRetryTask(task, result, {});
  assert.equal(retry.id, "t1-r1");
  assert.equal(retry.attempt, 2);
  assert.match(retry.goal, /权限不足/);
  assert.match(retry.goal, /换目录/);
  assert.match(retry.goal, /不要重复上次卡住的那条路/);
});

test("超过尝试上限就不再改派", () => {
  const task = makeTask({ ...spec, attempt: RETRY_LIMITS.MAX_ATTEMPTS });
  const result = { status: "failed", summary: "x", failure: { blockedAt: "a", changed: "b", nextApproach: "c" } };
  assert.equal(buildRetryTask(task, result, {}), null);
});

test("重试保留主控为任务选择的执行器", () => {
  const task = makeTask(spec);
  task.adapterId = 'qoder';
  const retry = buildRetryTask(task, {status:'failed',summary:'失败',failure:{blockedAt:'x',changed:'无',nextApproach:'重试'}}, {});
  assert.equal(retry.adapterId, 'qoder');
});

test("成功的任务不进入改派列表", () => {
  const task = makeTask(spec);
  const results = new Map([["t1", { task, result: { status: "ok", summary: "done" } }]]);
  const verdicts = new Map([["t1", { verdict: "pass", reason: "好" }]]);
  assert.deepEqual(planRetries([task], results, verdicts, {}), []);
});

test("验收 failure 会进改派列表", () => {
  const task = makeTask(spec);
  const results = new Map([["t1", { task, result: { status: "ok", summary: "说做完了" } }]]);
  const verdicts = new Map([["t1", { verdict: "fail", reason: "文件没生成" }]]);
  const retries = planRetries([task], results, verdicts, {});
  assert.equal(retries.length, 1);
  assert.equal(retries[0].retry.id, "t1-r1");
});

test("worker 没按格式交差时判失败，而不是成功", () => {
  const r = extractResult({ ok: true, text: "我觉得做完了", durationMs: 10 });
  assert.equal(r.status, "failed");
  assert.equal(r.failure.blockedAt, "交差格式不合规");
});

test("worker 按格式交差时正常解析", () => {
  const r = extractResult({
    ok: true,
    text: '{"status":"ok","summary":"写好了","evidence":{"changedFiles":["notes.md"]}}',
    durationMs: 10,
  });
  assert.equal(r.status, "ok");
  assert.deepEqual(r.evidence.changedFiles, ["notes.md"]);
});

test("执行器异常时降级为失败", () => {
  const r = extractResult({ ok: false, text: "", error: "执行器异常：找不到可执行文件" });
  assert.equal(r.status, "failed");
  assert.match(r.summary, /找不到可执行文件/);
});

test("规划器输出能从代码围栏里挖出来", () => {
  const p = parsePlan('说明文字\n```json\n{"tasks":[{"id":"t1","title":"a","goal":"g","acceptance":["x"],"allowedPaths":["."]}]}\n```');
  assert.equal(p.tasks.length, 1);
  assert.equal(p.tasks[0].id, "t1");
});

test("规划器输出缺 tasks 时返回 null", () => {
  assert.equal(parsePlan("{}"), null);
  assert.equal(parsePlan("完全不是 JSON"), null);
});

test("验收结论能解析通过和拒绝", () => {
  assert.deepEqual(parseVerdict('{"verdict":"pass","reason":"好"}'), { verdict: "pass", reason: "好" });
  assert.deepEqual(parseVerdict('{"verdict":"fail","reason":"不行"}'), { verdict: "fail", reason: "不行" });
});

test("验收结论格式不对时返回 null", () => {
  assert.equal(parseVerdict("我觉得还行"), null);
  assert.equal(parseVerdict('{"verdict":"maybe"}'), null);
});
