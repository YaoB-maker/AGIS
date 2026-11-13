# Agent 接口调研与本机边界

日期：2026-11-13，北京时间。范围：本项目已列Agent、本机无模型元数据和官方文档；不是实际模型、权限往返或业务验收报告。

## 方法与当前事实

读取 src/adapters/registry.mjs、各adapter、src/process.mjs、native-hermes和Python Gateway bridge；只读核对已安装命令的位置、版本/帮助及必要的安装源码。官方网页在本轮实际读取。未安装依赖、修改原生配置、发送业务prompt或探测本地模型服务。

本机版本只作为2026-11-13的定位证据，不作为未来兼容承诺。帮助支持、协议握手成功、实际模型可用和独立验收是不同证据层。

| 对象 | AGIS当前实现 | 本机元数据/正式接口 | 实施限制 |
|---|---|---|---|
| Hermes | native-hermes→hermes-gateway.py→已有Gateway；会话创建/接续、回执/取消及提问回应 | 安装源码describe为v0.22.5 canary/e82bf01；有ACP入口、Gateway和MCP相关方法/源码 | ACP默认工具集有平台差异；不替换主控Gateway。工具真正加载到原会话仍需T-202证据 |
| Codex | exec非交互stdin，当前主要解析文本 | PATH 0.167.2；adapter优先桌面内置0.167.0-alpha.4.1；help有exec --json、app-server和resume | 实际选中版本必须记录；原生app-server比纯文本承载更多事件/审批。未验证真实执行 |
| Claude Code | -p --output-format json；当前默认permissionMode存在bypassPermissions | 当前adapter二进制2.1.318；正式CLI支持stream-json、session/resume，另有Agent SDK | 新路径不默认增加bypass；CLI不具备的双向权限能力保持缺失，不能借SDK默认行为覆盖原配置 |
| Qoder | qodercli -p及权限模式，stdout收集 | 本机1.1.65帮助支持结构化格式、session/resume；官方有ACP及SDK | 本机帮助未显示--acp；官网支持不等于旧版已就绪；官网命令qoder与本机qodercli须分辨 |
| DeepSeek Harness | npx --yes @deepseek-ai/dsh headless，过滤文本 | 缓存CLI 0.2.1-rc.5，桌面0.2.2-rc.1；正式headless JSON、ACP和SDK | 首版选择固定本机程序，探测不经npx下载；不假定CLI复用桌面profile和执行中恢复 |
| TRAE | registry中失败占位 | 本机TRAE CN 3.4.18 IDE；未发现traecli。官方CLI2.0有exec --json与ACP | “无程序化接口”过时；IDE安装不证明CLI已安装或账户可用 |
| WorkBuddy | registry中失败占位 | 本机安装记录5.9.3；无PATH命令。官方Local Assistant API与Cloud Task/ACP通道 | 正式API需应用/OAuth/scopes；Local API的cwd、取消与严格终态本轮未确认，先不赋写执行角色 |
| Magpie | /v1/chat/completions，stream:false，读取文本 | 本机文件元数据0.1.3536；官方定位模型网关 | 当前通道没有Agent工具执行循环、cwd或文件会话；HTTP abort不证明上游执行/计费已停止 |

Mock仅用于离线测试，不列为真实Agent接入证明。registry中已安装、quota或角色声明不构成运行身份/余额证据。

## 已读取的官方来源

- Hermes：[程序化集成](https://hermes-agent.nousresearch.com/docs/developer-guide/programmatic-integration)、[ACP](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp)、[MCP](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp)。安装源码还有gateway/session_local_mcp.py及共享Gateway契约；这些证明存在实现入口，不证明已对AGIS启用。
- Codex：[app-server](https://learn.chatgpt.com/docs/app-server)、[非交互模式](https://learn.chatgpt.com/docs/non-interactive-mode)、[SDK](https://learn.chatgpt.com/docs/codex-sdk)。协议和发行能力以本机版本schema核对，不把线上最新功能直接写为本机通过。
- Claude：[程序化运行](https://code.claude.com/docs/en/headless)、[Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview)、[权限](https://code.claude.com/docs/en/agent-sdk/permissions)。SDK和CLI的配置加载/权限差异需显式核验。
- Qoder：[CLI](https://docs.qoder.com/cli/cli-reference)、[ACP](https://docs.qoder.com/cli/acp)、[SDK](https://docs.qoder.com/cli/sdk/overview)。
- DSH：[CLI](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md)、[help](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.md)、[SDK server](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/server/README.md)。
- TRAE：[CLI2.0](https://docs.trae.cn/cli_get-started-with-trae-cli-2)、[CLI参数](https://docs.trae.cn/cli_command-line-parameters)、[ACP](https://docs.trae.cn/cli_agent-client-protocol)。
- WorkBuddy：[Open API](https://open.workbuddy.cn/en/docs/openapi)、[第三方应用](https://open.workbuddy.cn/en/docs/third-party-app)。Local Assistant API有在线状态、POST消息和GET增量消息；经云端授权，不是本地CLI。CodeBuddy Code的CLI文档不作为WorkBuddy桌面CLI证据。
- Magpie：[集成](https://github.com/yetone/magpie/blob/main/docs/integrating.md)、[参考](https://github.com/yetone/magpie/blob/main/docs/reference.md)。其ACP集成项借助OpenCode，不表示模型网关本身变成执行Agent。

## 通用发现与协议结论

| 协议 | 检测入口 | 确认范围与限制 |
|---|---|---|
| ACP | 已知命令启动后initialize | 协商版本、能力和认证；loadSession可选，历史加载不等于恢复正在执行的工具。首版固定v1，v2仍是Draft |
| Codex app-server | 已知原生程序初始化及schema | 有原生线程/回合、事件、审批与中断；不是ACP，应用需保留原生驱动或经已核验桥接 |
| Claude CLI | 版本/help与公开结构化输出 | 无模型帮助只提供线索；未握手/实测的能力保持unverified。SDK/ACP桥接另核验 |
| A2A | 已知域名的/.well-known/agent-card.json | 返回接口、技能及认证；适合远程独立任务，不自动提供本机进程/权限管理；首版只发现分类 |
| MCP | 按版本发现及tools/list | 旧版initialize，2026-07-28有server/discover；工具目录不自动证明某工具是Agent；首版主要用于Hermes→AGIS工具入口 |

依据：[ACP初始化](https://agentclientprotocol.com/protocol/v1/initialization)、[协议边界](https://agentclientprotocol.com/get-started/related-protocols)、[transport](https://agentclientprotocol.com/protocol/v1/transports)、[Agent目录](https://agentclientprotocol.com/get-started/agents)、[Registry格式](https://github.com/agentclientprotocol/registry/blob/main/FORMAT.md)、[A2A发现](https://a2a-protocol.org/latest/topics/agent-discovery/)、[MCP发现](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)。

ACP目录列有Codex/Claude的桥接路径；目录收录、帮助输出和握手均不等于Windows发行包已安装、进程可信、额度可用或成果通过验收。连接档案需要保留原生/桥接来源和版本。

元数据请求可以不发送prompt、task或tools/call；启动选定程序仍可能联网/写文件。自动发现从路径/URL/目录项开始，不能对任意GUI凭空生成API。未知协议保留unknown，不通过反复猜命令或真实试运行来识别。

结论：采用客户端数据化连接、协议驱动和分项能力证据；复用同协议驱动扩展Agent，特殊协议保留明确接入边界。该结论用于计划，不是产品验收通过。
