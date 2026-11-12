# AGIS 最新交接

更新：2026-11-12（Asia/Shanghai）。当前开发分支：`codex/hermes-dispatch`。

接续工作请先读本文件，再按顺序读 [项目规则](AGENTS.md)、[项目状态](PROJECT_STATE.md)、[唯一任务清单](TODO.md) 和 [本次交接快照](docs/handoffs/2026-11-12-hc11-r3.md)。历史开发事实见 [DEVLOG.md](DEVLOG.md)。本入口不维护第二套可勾选任务状态。

当前停在 T-114：真实 Hermes 已完成一次派发与失败回传；Codex 原生 Windows 受限沙箱拒绝启动命令，`hello.txt` 未生成，Claude 未启动，HC-11 仍 OPEN。T-115 依赖它，尚未完成。

代码基线为 `9eaca790078ea70cc2fcbefdcf10c3829d87c902`。本机已有两处未提交候选修改；本次只发布交接文档，并用 [候选补丁](docs/handoffs/2026-11-12-codex-sandbox-candidate.patch) 保存源码与测试差异。该补丁已经实测为不足以解决故障。新克隆接手时按快照说明恢复，本机不要重复应用。

下一步是无模型对齐真实 `permission_profile` 与探针，定位沙箱兼容性。r3 授权已执行并封存，没有新的真实调用授权。此前提出的“先稳定单项目交付、连续 5 次真实任务后再扩大范围”仍是建议，不能据此启动新功能。

GitHub 交接地址：[当前分支的本文件](https://github.com/YaoB-maker/AGIS/blob/codex/hermes-dispatch/HANDOFF.md)。以提交历史确定最新检查点，不能把旧快照目录当作最新开发工作区。
