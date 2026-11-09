// 任务契约的单元测试：这些是不依赖模型的纯逻辑，跑得快、值得守住。
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeResult, makeTask, renderTaskPrompt, TASK_STATUS, validateTask } from "../src/contract.mjs";

const goodSpec = {
  id: "t1",
  title: "写一个文件",
  goal: "在项目根目录创建 notes.md，写一句说明用途的话，至少二十个字符。",
  acceptance: ["notes.md 存在"],
  allowedPaths: ["notes.md"],
  cwd: process.cwd(),
};

test("合法任务能构造出来", () => {
  const t = makeTask(goodSpec);
  assert.equal(t.id, "t1");
  assert.equal(t.status, TASK_STATUS.PENDING);
  assert.equal(t.attempt, 1);
  assert.equal(t.budgetMs, 180000);
});

test("缺字段的任务直接拒绝", () => {
  assert.throws(() => makeTask({ ...goodSpec, id: "" }), /id 不合法/);
  assert.throws(() => makeTask({ ...goodSpec, title: "" }), /title 为空/);
  assert.throws(() => makeTask({ ...goodSpec, goal: "太短" }), /goal 太短/);
  assert.throws(() => makeTask({ ...goodSpec, acceptance: [] }), /acceptance 为空/);
  assert.throws(() => makeTask({ ...goodSpec, allowedPaths: [] }), /allowedPaths 为空/);
});

test("id 只允许小写字母数字和横线", () => {
  assert.throws(() => makeTask({ ...goodSpec, id: "T1" }), /id 不合法/);
  assert.throws(() => makeTask({ ...goodSpec, id: "t 1" }), /id 不合法/);
  assert.doesNotThrow(() => makeTask({ ...goodSpec, id: "task-01_x" }));
});

test("attempt 可以被指定", () => {
  const t = makeTask({ ...goodSpec, attempt: 2 });
  assert.equal(t.attempt, 2);
});

test("成功结果不带失败三件套", () => {
  const r = makeResult({ status: TASK_STATUS.OK, summary: "做完了", evidence: { changedFiles: ["a.md"] } });
  assert.equal(r.status, "ok");
  assert.equal(r.failure, null);
  assert.deepEqual(r.evidence.changedFiles, ["a.md"]);
});

test("失败但没有三件套时降级成可读记录，而不是静默通过", () => {
  const r = makeResult({ status: TASK_STATUS.FAILED, summary: "挂了" });
  assert.ok(r.failure);
  assert.equal(r.failure.blockedAt, "未提供失败原因");
});

test("失败三件套原样保留", () => {
  const r = makeResult({
    status: TASK_STATUS.FAILED,
    summary: "挂了",
    failure: { blockedAt: "第一步", changed: "改了 a", nextApproach: "换 b" },
  });
  assert.equal(r.failure.blockedAt, "第一步");
  assert.equal(r.failure.changed, "改了 a");
  assert.equal(r.failure.nextApproach, "换 b");
});

test("提示词里包含目标、验收标准和边界", () => {
  const t = makeTask(goodSpec);
  const p = renderTaskPrompt(t);
  assert.match(p, /notes\.md 存在/);
  assert.match(p, /只允许改动这些路径/);
  assert.match(p, /只输出这一段 JSON/);
});

test("validateTask 对合法任务返回 true", () => {
  assert.equal(validateTask(makeTask(goodSpec)), true);
});
