# AGIS 项目状态卡

- 当前阶段：T-109离线结果回传完成，准备T-110恢复与目录核验；未启用真实Hermes工具。
- 用户来源：2026-11-12明确Hermes分配任务、AGIS连接已有Agent并派发回传，要求重规划实施计划和任务清单。
- 项目根目录：当前 AGIS 仓库。
- 基线提交：cba89e3c503c534aa7574b9a43311ba02242819d。
- 开发工作区：C:/Users/Windows/.codex/worktrees/agis-hermes-dispatch/AGIS（Codex管理）；开发分支codex/hermes-dispatch；原快照分支保留。
- 规则：AGENTS.md；SHA256 37AD45603C473C9BC2F9B89967079F72C8CF9633B72CC8D7EC105FB0F761038A。
- 需求基线：[架构修订v0.2](docs/superpowers/specs/2026-11-12-hermes-dispatch-design.md)优先；[原需求](docs/AGIS-开发需求文档-2026-11-11.md)未调整FR保留；[复审报告](docs/reviews/AGIS-项目复审与开发建议-2026-11-11.md)。
- 实施计划：[Hermes主控/AGIS分发](docs/superpowers/plans/2026-11-12-hermes-dispatch.md)；旧可靠交付顺序已替代。
- 当前任务：T-102至T-109已完成本地开发验收；下一任务T-110，根目录TODO是唯一开发状态源，旧编号不用于新实现。
- 技术栈：Node.js ESM、Python Hermes bridge、WebView2；不增加运行时依赖。
- 如何运行：node agis.mjs web --no-open；启动服务和真实模型验证不属于当前基线检查。
- 如何测试：npm test；当前完整632通过、0失败/取消/跳过，54.2秒。首次新工作区基线530/531，固定旧测试时钟后复验通过；日志.agis/hermes-dispatch-implementation-20261112/。
- 最近完成：T-102报告14项源码指纹与静态fixture；T-103新增14项测试，联合路由共25项通过；独立审查2项均RED→GREEN修复。
- 下一步：T-110重启恢复、实际cwd核验、初始问题快照原admission筛选；dispatch API默认未绑定503。严格真实调用无可信身份时提前阻断，不降级。
- 待核验：Hermes工具/MCP加载和回执方式，Agent原生身份/取消能力；真实工具启用、模型预算、目录及OS重启窗口另列。
- 最新授权：用户要求先推送计划再开始工作；计划已推送22339dd。用户新增授权：每阶段测试复核通过后自动提交推送、汇报并连续开发；不据此扩大真实模型预算或修改Hermes配置。
- 最后更新：2026-11-12，Codex。

## 2026-11-12 — T-107完成

- 共享持久父子租约覆盖jobs、dispatch和旧projects；父等子不自锁，写串行，停止/关闭等待子清理，unknown跨重启保留门禁。
- 角色接力0/1工作级持久累计；显式任务重试保留原契约、最多2次；清理超支阻止后续已排队任务。
- 两份独立审查提出停止写盘、父提前结束、累计超支及进程观察缺陷，新增失败回归后修复。最后一次委派复审因Agent额度未完成，主Agent复核修复与完整回归。
- 完整614/614通过，62.3秒；证据docs/reviews/2026-11-12-parent-child-dispatch-validation.md。没有真实模型/外部配置变更，下一T-108。

## 2026-11-12 — T-108离线协议完成

- 原生Python插件注册五种AGIS工具；每次读取Hermes主机context，标准工具return回执，不建替代Agent/prompt。受保护HTTP校验冻结source与实时Gateway authority。
- 独立审查撤销竞态、陈旧usage两项均RED→GREEN并复核。真实Python客户端到本机HTTP测试通过，完整620/620，53.7秒。
- 生产verifyCurrent未接线、真实binding未签发、未安装/启用插件，默认503；已有会话热加载未验证，不称真实集成完成。见docs/hermes-native-tools.md及本阶段审查证据。下一T-109。

## 2026-11-12 — T-109结果与代次完成

- 终态resultVersion/resultId稳定，有界wait/事件cursor、replayGap、结构化worker waiting_user，未引入自动重派或prompt。
- 事件/契约总字节限制及超长结果预览引用；持久完整已脱敏结果不丢，不将预览作完整验收。真实Python经真实dispatch状态服务读取长中文/部分失败/重复回执，无模型。
- 原生问题opaque ID绑定安全整数代次，旧request/settled不可复活；回应携带冻结代次，Python拒绝旧答零RPC。gap先核原admission receipt再恢复同session snapshot。
- 最终632/632通过，54.2秒；Python纯协议11项、Node问题13项；独立审查修复已复核。证据docs/reviews/2026-11-12-result-return-validation.md。
- T-110仍需关闭初始重启snapshot.prompts的原admission筛选及实际cwd/unknown恢复。未启用真实Hermes工具或模型。
