# AGIS 项目状态卡

- 当前阶段：M0 Hermes主控/AGIS分发重规划完成；文档已独立审查，产品未实现。
- 用户来源：2026-11-12明确Hermes分配任务、AGIS连接已有Agent并派发回传，要求重规划实施计划和任务清单。
- 项目根目录：当前 AGIS 仓库。
- 基线提交：cba89e3c503c534aa7574b9a43311ba02242819d。
- 当前分支：codex/snapshot-2026-11-11；实施前使用独立开发分支/工作区，保留快照。
- 规则：AGENTS.md；SHA256 37AD45603C473C9BC2F9B89967079F72C8CF9633B72CC8D7EC105FB0F761038A。
- 需求基线：[架构修订v0.2](docs/superpowers/specs/2026-11-12-hermes-dispatch-design.md)优先；[原需求](docs/AGIS-开发需求文档-2026-11-11.md)未调整FR保留；[复审报告](docs/reviews/AGIS-项目复审与开发建议-2026-11-11.md)。
- 实施计划：[Hermes主控/AGIS分发](docs/superpowers/plans/2026-11-12-hermes-dispatch.md)；旧可靠交付顺序已替代。
- 当前任务：T-101已完成；下一实施任务T-102，根目录TODO是唯一开发状态源，旧编号不用于新实现。
- 技术栈：Node.js ESM、Python Hermes bridge、WebView2；不增加运行时依赖。
- 如何运行：node agis.mjs web --no-open；启动服务和真实模型验证不属于当前基线检查。
- 如何测试：npm test；上一次本地基线531通过、0失败，54.6秒，证据 .agis/reliable-delivery-20261112/baseline.log。本轮仅改文档，未重复运行产品测试。
- 最近完成：T-101架构、计划及清单独立文档审查，无阻断项；接力依赖/链接/HTML正文检查通过，证据 .agis/hermes-dispatch-plan-20261112/review.md。
- 下一步：T-102只读核验原生Hermes工具接入；T-103冻结协议；随后先打通离线分发与回传。
- 待核验：Hermes工具/MCP加载和回执方式，Agent原生身份/取消能力；真实工具启用、模型预算、目录及OS重启窗口另列。
- 权限边界：本轮仅文档重规划；不安装工具、不改Hermes配置、不提交/推送、不调用真实模型。
- 最后更新：2026-11-12，Codex。
