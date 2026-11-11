// 路径边界守卫的单元测试：这是「契约真的生效」的底线。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkBoundary, diffSnapshots, isAllowed, snapshot } from "../src/guard.mjs";

test("前缀匹配：目录本身和它下面的文件都算允许", () => {
  assert.equal(isAllowed("src/a.mjs", ["src"]), true);
  assert.equal(isAllowed("src/deep/b.mjs", ["src"]), true);
  assert.equal(isAllowed("src", ["src"]), true);
});

test("前缀不跨目录边：src2 不被 src 放行", () => {
  assert.equal(isAllowed("src2/a.mjs", ["src"]), false);
  assert.equal(isAllowed("other/b.mjs", ["src"]), false);
});

test('"." 和 "*" 表示全允许', () => {
  assert.equal(isAllowed("anything/at/all.txt", ["."]), true);
  assert.equal(isAllowed("anything", ["*"]), true);
});

test("支持简单通配符", () => {
  assert.equal(isAllowed("src/a.test.mjs", ["src/*.mjs"]), true);
  assert.equal(isAllowed("src/sub/a.mjs", ["src/*.mjs"]), false);
});

test("反斜杠路径也认", () => {
  assert.equal(isAllowed("src\\win.mjs", ["src"]), true);
});

test("快照能比对出新增、修改、删除", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agis-guard-"));
  try {
    fs.writeFileSync(path.join(dir, "keep.txt"), "v1");
    fs.writeFileSync(path.join(dir, "gone.txt"), "v1");
    const before = snapshot(dir);

    fs.writeFileSync(path.join(dir, "keep.txt"), "v2-much-longer");
    fs.writeFileSync(path.join(dir, "new.txt"), "x");
    fs.unlinkSync(path.join(dir, "gone.txt"));
    const after = snapshot(dir);

    const d = diffSnapshots(before, after);
    assert.deepEqual(d.added, ["new.txt"]);
    assert.deepEqual(d.modified, ["keep.txt"]);
    assert.deepEqual(d.removed, ["gone.txt"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("越界改动会被单列出来", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agis-guard-"));
  try {
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "ok.txt"), "v1");
    const before = snapshot(dir);

    fs.writeFileSync(path.join(dir, "src", "ok.txt"), "v2");
    fs.writeFileSync(path.join(dir, "outside.txt"), "x");

    const r = checkBoundary(before, snapshot(dir), ["src"]);
    assert.deepEqual(r.inside, ["src/ok.txt"]);
    assert.deepEqual(r.outside, ["outside.txt"]);
    assert.equal(r.changed, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("没有改动时两边都空", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agis-guard-"));
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "x");
    const r = checkBoundary(snapshot(dir), snapshot(dir), ["a.txt"]);
    assert.deepEqual(r.outside, []);
    assert.deepEqual(r.inside, []);
    assert.equal(r.changed, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("边界快照覆盖构建目录，内部证据保持排除，截断明确标记不完整", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agis-guard-"));
  try {
    for (const name of [".agis", "runs", "dist", "build"]) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, "before.txt"), "before");
    }
    const before = snapshot(dir);
    for (const name of [".agis", "runs", "dist", "build"]) {
      fs.writeFileSync(path.join(dir, name, "before.txt"), "after");
    }
    const after = snapshot(dir);
    const boundary = checkBoundary(before, after, ["out.txt"]);
    assert.equal(before.complete, true);
    assert.equal(after.complete, true);
    assert.deepEqual(boundary.outside, [
      "build/before.txt",
      "dist/before.txt",
    ]);

    const capped = snapshot(dir, { maxFiles: 1 });
    assert.equal(capped.complete, false);
    assert.match(capped.incompleteReason, /maxFiles/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
