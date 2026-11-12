# AGIS 交接：规范执行目录修复

日期：2026-11-12（Asia/Shanghai）。分支 `codex/hermes-dispatch`，代码基线 `23905caa33337c4c4a5971c9679cfe146a6d9f3d`；当前进度以 [TODO](../../TODO.md) 为准。

## 本轮结果

T-114 的无模型定位已完成：同一目录仅大小写不同，原生 Codex 三种策略下的小写 cwd 稳定失败，native 规范 cwd 稳定成功。最小修复为 dispatch-contract.mjs 新契约根路径改用 fs.realpathSync.native；比较键与旧记录保持。Windows 回归 RED→GREEN，定向 55/55、完整 725/725 通过；修正后真实 prepareDispatch 输出的 cwd 经实际 CLI 三组无模型请求全部通过。独立代码审查无阻断。

细节和限制见 [验证报告](../reviews/2026-11-12-codex-cwd-validation.md)。本轮模型/Agent 调用 0；没有修改权限、profile、配置或原账本。原 r3 仍是真实失败，HC-11 仍 OPEN；未重放或修补其文件产物。

## 恢复当前工作副本

本次只发布检查过的交接材料，四个源/测试文件仍未直接提交。新克隆可用两个已审查补丁恢复到本次被测试的状态：

1. [此前候选参数补丁](2026-11-12-codex-sandbox-candidate.patch)：src/adapters/codex.mjs 与 tests/process-cancellation.test.mjs；单独使用不足以解决故障。
2. [本轮 cwd 修复补丁](2026-11-12-codex-cwd-fix.patch)：src/dispatch-contract.mjs 与 tests/dispatch-contract.test.mjs；SHA-256 `b42d0f4ea93259bb3cbcf1c801333f4f10539f7718311b5e7b2397df1a9dd4f0`。

本机这四个修改已存在，不要重复应用或覆盖其他改动。干净新克隆的离线恢复：

```powershell
git status --short
git apply --check docs/handoffs/2026-11-12-codex-sandbox-candidate.patch
git apply docs/handoffs/2026-11-12-codex-sandbox-candidate.patch
git apply --check docs/handoffs/2026-11-12-codex-cwd-fix.patch
git apply docs/handoffs/2026-11-12-codex-cwd-fix.patch
node --test tests/dispatch-contract.test.mjs tests/dispatch.test.mjs tests/native-dispatch-host.test.mjs tests/native-tool-bindings.test.mjs
npm test
```

本地原始对照/日志未上传，其他电脑需按报告自行复核其适用性，不把当前机器的通过推广为全部环境通过。旧聊天目录仍是旧快照，实际开发工作区是 C:/Users/Windows/.codex/worktrees/agis-hermes-dispatch/AGIS。

## 接下来

下一验收目标是新的真实两 Agent 闭环：Hermes 原会话一次派发 Codex 执行、Claude 独立验收、回传 manifest 和最终结论。原 r3 授权已执行封存，本轮“继续”按无模型诊断和局部修复执行，没有新的外部 Agent 调用授权；须在明确新预算后才能真实重测。T-115 仍依赖 HC-11。

用户已授权每阶段交接提交推送当前开发分支；不扩展到新模型预算、修改原生权限、合并默认分支或部署。开始接续先读 [HANDOFF](../../HANDOFF.md)、[规则](../../AGENTS.md)、[状态](../../PROJECT_STATE.md)、[TODO](../../TODO.md) 与 [日志](../../DEVLOG.md)。
