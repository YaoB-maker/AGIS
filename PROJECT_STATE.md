# AGIS 项目状态卡

- 当前阶段：T-105可信入口与脱敏完成，T-106原生适配器统一执行开发中；未启用真实Hermes工具。
- 用户来源：2026-11-12明确Hermes分配任务、AGIS连接已有Agent并派发回传，要求重规划实施计划和任务清单。
- 项目根目录：当前 AGIS 仓库。
- 基线提交：cba89e3c503c534aa7574b9a43311ba02242819d。
- 开发工作区：C:/Users/Windows/.codex/worktrees/agis-hermes-dispatch/AGIS（Codex管理）；开发分支codex/hermes-dispatch；原快照分支保留。
- 规则：AGENTS.md；SHA256 37AD45603C473C9BC2F9B89967079F72C8CF9633B72CC8D7EC105FB0F761038A。
- 需求基线：[架构修订v0.2](docs/superpowers/specs/2026-11-12-hermes-dispatch-design.md)优先；[原需求](docs/AGIS-开发需求文档-2026-11-11.md)未调整FR保留；[复审报告](docs/reviews/AGIS-项目复审与开发建议-2026-11-11.md)。
- 实施计划：[Hermes主控/AGIS分发](docs/superpowers/plans/2026-11-12-hermes-dispatch.md)；旧可靠交付顺序已替代。
- 当前任务：T-102至T-105已完成；当前T-106，根目录TODO是唯一开发状态源，旧编号不用于新实现。
- 技术栈：Node.js ESM、Python Hermes bridge、WebView2；不增加运行时依赖。
- 如何运行：node agis.mjs web --no-open；启动服务和真实模型验证不属于当前基线检查。
- 如何测试：npm test；当前完整570通过、0失败/取消/跳过，55.3秒。首次新工作区基线530/531，固定旧测试时钟后复验通过；日志.agis/hermes-dispatch-implementation-20261112/。
- 最近完成：T-102报告14项源码指纹与静态fixture；T-103新增14项测试，联合路由共25项通过；独立审查2项均RED→GREEN修复。
- 下一步：T-106统一已有Agent调用身份、原生配置继承和取消能力；dispatch API默认未绑定，返回503；应用token不等于工具授权。
- 待核验：Hermes工具/MCP加载和回执方式，Agent原生身份/取消能力；真实工具启用、模型预算、目录及OS重启窗口另列。
- 最新授权：用户要求先推送计划再开始工作；计划已推送22339dd。用户新增授权：每阶段测试复核通过后自动提交推送、汇报并连续开发；不据此扩大真实模型预算或修改Hermes配置。
- 最后更新：2026-11-12，Codex。
