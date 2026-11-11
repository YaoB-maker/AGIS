import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { resolveValidationAudit } from "../src/validation-audit.mjs";

test("验证脚本的审计目录必须在只读样本之外", () => {
  const root = path.resolve("D:/agis");
  const config = resolveValidationAudit([
    "--cwd", "sample", "--python", "venv/python.exe", "--audit", ".agis/review-audit",
  ], root);
  assert.equal(config.cwd, path.join(root, "sample"));
  assert.equal(config.python, path.join(root, "venv/python.exe"));
  assert.equal(config.audit, path.join(root, ".agis/review-audit"));
  assert.equal(config.output, "validation-results");
  for (const args of [
    ["--cwd", "sample", "--python", "venv/python.exe"],
    ["--cwd", "sample", "--python", "venv/python.exe", "--audit", "sample/.agis/validation"],
    ["--cwd", "sample", "--python", "venv/python.exe", "--audit", "sample"],
    ["--cwd", "sample", "--python", "venv/python.exe", "--audit", "sample/nested/../outside"],
  ]) assert.throws(() => resolveValidationAudit(args, root), /Required|--audit must be outside/);
  assert.doesNotThrow(() => resolveValidationAudit([
    "--cwd", "sample", "--python", "venv/python.exe", "--audit", "sample-outside",
  ], root));
});
