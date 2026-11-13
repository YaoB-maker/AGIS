# AGIS 项目状态卡

- 当前阶段：客户端 Agent 添加/自动检测/通用调用计划已完成独立文档审查并发布GitHub；产品未实施。
- 用户来源：2026-11-13要求确认各 Agent 接口、未来从客户端添加并自动检测；明确要求先做实施计划并上传 GitHub。
- 项目根目录：当前 AGIS 仓库；状态、连接档案及运行证据仍只存本工作台。
- 源码/文档基线：22339ddf769c6bb0e02b4360ddece039227a5318；此前产品快照cba89e3保留。
- 本地分支：codex/snapshot-2026-11-11；.git写入受限，未切换本地分支。文档已发布分支：codex/agent-connections-plan-20261113（首发39b9e23）；本地文档与远端核对，未创建本地提交，实现另建隔离工作区。
- 规则：AGENTS.md；SHA256 37AD45603C473C9BC2F9B89967079F72C8CF9633B72CC8D7EC105FB0F761038A。
- 需求依据：[客户端接入设计补充](docs/superpowers/specs/2026-11-13-agent-connections-design.md)优先；[11月12日设计](docs/superpowers/specs/2026-11-12-hermes-dispatch-design.md)的Hermes职责、HD/HC和[原需求](docs/AGIS-开发需求文档-2026-11-11.md)未修订FR保留。
- 当前计划：[客户端接入实施计划](docs/superpowers/plans/2026-11-13-agent-connections.md)；[接口调研](docs/reviews/2026-11-13-agent-interface-research.md)区分官方能力、本机版本与未实测项。
- 任务状态源：TODO.md；T-201文档工作REVIEWED，下一实施入口T-202；旧清单原样存docs/archive/2026-11-12-hermes-dispatch-todo.md，不追认旧任务完成。
- 目标架构：客户端管理连接数据；ACP stdio优先，Codex原生RPC及Claude结构化CLI补齐；Hermes主控继续现有Gateway。MCP工具方向与模型网关分类分开。
- 技术栈：Node>=20 ESM、Python bridge、JSON、WebView2；首版不默认新增运行依赖，安装/启用方案需具体核验。
- 如何运行：node agis.mjs web --no-open；本轮不启动/重启服务或Gateway。
- 验证基线：历史最近npm test记录531通过、0失败（2026-11-12，54.6秒）；本轮仅文档，不复跑产品测试，不作为新功能证据。
- 本轮验证：独立文档审查三项问题已补齐并复核关闭；接力21任务、链接/覆盖9文件/24相对链接/16CN/19新任务及格式检查通过；GitHub首发9份文件逐份精确比对通过。证据见docs/reviews/2026-11-13-agent-connections-planning-review.md。
- 下一步：后续明确开始实施时从T-202核验首版协议、实际程序版本、能力和原Hermes工具加载开始。本轮不启动产品实现。
- 真实验证条件：模型预算、临时目录、可信执行/验收身份和具体工具启用方式落实；OS重启单独约定窗口。A2A/WorkBuddy完整执行和自动安装为后续扩展。
- 当前授权：编写、审查计划文档并上传GitHub；不等于产品实现、安装依赖、修改原生Agent配置、真实模型调用或部署授权。
- 最后更新：2026-11-13，北京时间，Codex。
