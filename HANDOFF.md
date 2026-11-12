# AGIS 最新交接

更新：2026-11-12（Asia/Shanghai）。当前开发分支：`codex/hermes-dispatch`。

接续按顺序读 [项目规则](AGENTS.md)、[项目状态](PROJECT_STATE.md)、[唯一任务清单](TODO.md)、[本次交接快照](docs/handoffs/2026-11-12-codex-cwd-fix.md)。历史开发事实见 [DEVLOG](DEVLOG.md)。本入口不维护第二套任务状态。

最新进展：已定位 AGIS 下写执行 cwd 导致本机 Codex 原生受限沙箱拒绝启动的问题，新执行契约使用文件系统真实大小写。Windows 回归 RED→GREEN；定向 55/55、完整 725/725 通过；修正后实际 CLI 三种无模型策略请求全部通过。身份比较、权限、profile 和旧失败记录保持。

HC-11 仍 OPEN：本轮没有再调用真实模型，Claude 独立验收尚未运行。下一步须明确新的真实调用预算后完成 Hermes→Codex→Claude 原会话闭环。T-115 尚未完成。

代码基线 `23905caa33337c4c4a5971c9679cfe146a6d9f3d`。当前四处源/测试修改用两个补丁完整保存，见快照恢复说明；本机已应用，不要重复。不要从旧聊天目录的旧 TODO 重做任务。

GitHub 稳定入口：[当前分支交接](https://github.com/YaoB-maker/AGIS/blob/codex/hermes-dispatch/HANDOFF.md)。
