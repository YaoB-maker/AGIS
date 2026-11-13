# 客户端 Agent 添加、自动检测与通用调用实施计划

> For agentic workers: 使用 superpowers:executing-plans 实施；真正独立且写范围不重叠时可使用 superpowers:subagent-driven-development。先读设计与当前规则。任务完成状态只更新根目录 TODO.md，本计划使用编号描述执行步骤，不另建一套完成清单。

**Goal:** 用户在客户端添加 Agent，AGIS 自动识别接口及能力，按冻结连接配置接受 Hermes 派发，并将结果与独立验收回到原会话。

**Architecture:** 连接档案数据化；发现、探测、协议驱动和任务调度分离。ACP stdio 优先，Codex app-server 与 Claude 结构化 CLI 补齐原生入口；Hermes 继续附着既有 Gateway。调度器不按品牌增加分支，不增加规划模型。

**Tech Stack:** Node >=20 ESM、Python bridge、JSON 本地状态、现有 Web/WebView2；首版不默认新增运行依赖。官方 SDK/ACP 桥接仅按 T-202确认的版本和配置启用，不隐式下载或安装。

**Spec:** [设计补充](../specs/2026-11-13-agent-connections-design.md)、[原 Hermes 主链路设计](../specs/2026-11-12-hermes-dispatch-design.md)、[原需求](../../AGIS-开发需求文档-2026-11-11.md)。接口事实见[调研记录](../../reviews/2026-11-13-agent-interface-research.md)。

日期：2026-11-13，北京时间。文档修订0.3。替代11月12日计划的执行顺序，历史记录不改写。当前仅 T-201文档交付；全部产品工作等待后续明确实施指令。

## Global Constraints

- 当前源码基线 22339ddf769c6bb0e02b4360ddece039227a5318；保留历史契约、运行结论、用户文件及旧入口。
- Hermes 理解、拆分和选人；AGIS 校验、派发、预算、停止与验收条件。原生 deadline=null，旧阶段和子调用的显式预算保留。
- 连接配置保存本工作台 .agis/；新增同协议 Agent 不改后端源码、不重启服务；导入只接受声明式 schemaVersion=1，不执行配置内代码。
- 探测不发 prompt、业务任务、tools/call、sampling，不自动安装。程序启动本身的副作用不能承诺为零。
- 安装、协议握手、认证、真实调用、验收分别记录；supported/unsupported/unverified 与证据等级分开。
- 使用原生配置和权限，不默认加 yolo/bypass，不改 Hermes 全局 cwd/profile/model；工具启用方案必须先具体可审查。
- 写任务串行；父协调状态不等于写租约；取消未知不解锁，不因断线重发未知任务。
- 接力仅在明确余额不足时，按冻结顺序每工作每角色最多1次，跨批次/重启累计，别名不得绕过限制。
- 当前授权只包含计划文档与 GitHub 发布。真实任务预算、测试目录和 OS 重启窗口在对应验收任务开始前落实；不因编写计划自动授权。

## Review Focus

1. 新增两个名称未知但协议相同的 Agent，应立即可用；不能在后端增加品牌白名单。T-208/210验证。
2. 帮助输出可伪造、程序有多个版本、认证缺失或超时；必须保留证据和区别状态，不标真实可用。T-202/204验证。
3. 探测配置可含凭证、命令参数或安装命令；检测只执行审查过的元数据步骤，不自动安装或发模型任务。T-203/204/209验证。
4. 运行中编辑/删除连接、二进制升级或同 Agent 多个别名；不能改变旧契约、丢失停止入口或重置接力。T-208/212/214验证。
5. 会话历史能加载但执行不可恢复、取消只有 ACK、事件缺口；保持 unknown 和租约，不能冒称完成或独立验收通过。T-205/206/207/214/215验证。

## 里程碑与退出

| 阶段 | 工作 | 退出条件 |
|---|---|---|
| M0 接口冻结 | T-201～202 | 设计审查、来源、本机版本、Hermes 工具方式和首版启动清单明确 |
| M1 客户端接入闭环 | T-203～210 | 客户端添加两个同协议本地 fixture，检测、保存、编辑、禁用和重启保留；源码/注册表无品牌新增 |
| M2 调度与原会话闭环 | T-211～213 | 原桥接 fake transport→两个本地执行/验收 stub→原会话工具回执，授权/预算/停止通过 |
| M3 可靠交付 | T-214～216 | 恢复、迁移、身份、manifest、采用与调用链展示完整；旧问题逐项关闭 |
| M4 本地综合验收 | T-217 | 全量本地回归、故障矩阵、性能/容量、独立审查通过 |
| M5 真实与环境验收 | T-218～219 | 客户端加入真实 Agent、原 Hermes 两 Agent 闭环、采用、连续任务及桌面/OS恢复分项有证据 |

先完成 M1 可独立演示的连接管理，再接入业务调度。A2A 完整远程执行、WorkBuddy 专用执行驱动、自动安装和驱动包市场属于后续扩展，不阻塞首版本地闭环。

## 文件职责与共享类型

| 目标文件 | 单一职责 |
|---|---|
| src/agents/connection-contract.mjs | 连接描述、探测报告及能力 schema 校验 |
| src/agents/connection-store.mjs | 修订、原子持久化、墓碑和迁移日志 |
| src/agents/discovery.mjs | 本机静态候选与声明式目录导入，不启动候选 |
| src/agents/probe.mjs | 探测计划、元数据请求、限流/上限、缓存失效 |
| src/agents/driver-registry.mjs | 按协议选择已实现驱动，不枚举品牌 |
| src/agents/drivers/acp.mjs | ACP stdio 生命周期与事件翻译 |
| src/agents/drivers/codex-app-server.mjs | Codex 原生 JSON-RPC 生命周期 |
| src/agents/drivers/claude-cli.mjs | Claude 公开结构化 CLI 输出和实际可用会话能力 |
| src/agents/registry.mjs | 动态公开目录、快照、角色资格；兼容旧 adapterId |
| src/web/agent-connections-api.mjs | 连接管理、发现、探测的本机可信入口 |
| src/web/agent-connections.js | Agent 管理交互与分项状态显示 |
| src/dispatch-contract.mjs、dispatch.mjs、dispatch-store.mjs | 已冻结动态连接的无模型派发与持久回执 |
| src/execution-leases.mjs | 跨新旧入口写租约和取消/恢复对账 |
| src/web/dispatch-api.mjs、tools/hermes-agis-tool.py | Hermes 工具入口与主机可信绑定；入口文件按 T-202已核验方式落实 |

共享数据类型以设计第5节为准：ConnectionDescriptor、ProbeReport、ConnectionSnapshot（描述+探测指纹+规则hash+冻结修订）、DriverSession（主机 ID+原生 ID）、Invocation（任务契约+归属+requestId）、ExecutionBinding（driverId/version+原生会话/回合+启动指纹+持久意图）、EventPage（events+cursor+gap+terminal）、CancelReceipt（requested/acknowledged/confirmed+evidence）。这些是目标契约，当前尚无实现。

各驱动统一输出设计第5节的事件，能力缺失返回稳定 reasonCode。启动和实际调用分别经过进程归属及 invokeAgent 预算钩子；探测声明 agentCall=false，但不得借此发送业务消息。凭证只经 host credential resolver 到传输层。

## T-201 计划、来源与独立文档审查

文件：本计划、设计补充、调研记录、根目录 TODO/PROJECT_STATE/DEVLOG、审查记录与 README导航。

输入：本轮用户要求及11月12日基线。输出：可审查计划和新任务映射，不输出产品实现。

1. 保存规则hash、范围与验收；将旧 TODO 原样归档到 docs/archive/2026-11-12-hermes-dispatch-todo.md。
2. 对齐 CN-01～16、HD/HC 与旧 R/FR；自查字段、函数名、依赖、来源和范围。
3. 独立只读审查并修正文档；运行接力检查、相对链接检查和 git diff --check。
4. 只将文档发布到 GitHub 独立分支，核对远端内容；产品任务保持未执行。

## T-202 核验本机接口并冻结首版连接清单

文件：docs/reviews/agent-connection-capabilities.md（新增）；现有 src/adapters/、native-hermes、Python bridge及本机安装源码只读。

输入：调研报告。输出：版本化 DriverProfile 清单（协议、入口、版本、参数、配置来源、支持/缺失能力、原生/桥接）和 Hermes 工具启用方案。

1. 核对实际被选中的二进制，尤其 Codex 内置/全局、Qoder旧版、DSH CLI/桌面和 TRAE IDE/CLI 的差别；仅元数据，不发业务任务。
2. 冻结 ACP v1 首版支持范围；Codex 以本机协议 schema 为准；Claude 不依赖未公开控制帧。桥接/SDK如需安装，列具体版本/依赖/配置差异，不自动安装。
3. 给出 Hermes 原 profile 下加载 AGIS 工具、原会话工具回执、取消传播的实际支持证据；不以 Gateway 存在代替工具可调用。
4. 形成逐项能力矩阵。未能确认的项明确 unverified；阻断依赖该项的实现/真实验收，不替换原生 Hermes。文档内容审查后更新 TODO。

## T-203 连接契约、持久目录与导入

文件：新增 connection-contract.mjs、connection-store.mjs、tests/agent-connections.test.mjs。

接口：validateConnection(input)→ConnectionDescriptor；createConnection(input)、updateConnection(id,expectedRevision,patch)、disableConnection(id,expectedRevision)、removeConnection(id,expectedRevision)、listConnections()。存储由 createConnectionStore({cwd}) 提供，只写 AGIS 状态目录。

1. 红测 schemaVersion错误、重复修订、中文/空格路径、含凭证导出、任意代码字段、并发编辑与墓碑历史引用；allowedRoles默认[]、用户修改递增修订；未知 driverId 可保存为未就绪连接，执行前必须拒绝。
2. 实现声明式schema、稳定ID、revision、原子替换及增量迁移；导入不执行内容，禁用/删除保留活动快照。
3. 运行 node --test tests/agent-connections.test.mjs，预期全部通过；审查通过后更新根TODO。

## T-204 静态发现与无模型探测

文件：新增 discovery.mjs、probe.mjs、tests/agent-discovery.test.mjs、agent-probe.test.mjs；复用 src/process.mjs。

接口：discoverCandidates({roots,pathEntries,catalog})→Candidate[]；planProbe(descriptor)→ProbePlan；runProbe(plan,{signal})→ProbeReport。候选目录提供启动元数据，不替代实测。

1. 红测扫描期间 spawn=0；同品牌多版本不合并；help伪装、无效JSON、迟到结果、未登录/超时/协议错误分别输出；模型消息和自动安装计数为0。
2. 实现有界队列：最多2个探测并发，每步最多5秒、单连接最多15秒，输出最多256KiB；超限保留结构化原因并清理本次已确认归属的探测进程。只执行 ProbePlan 中的元数据步骤。cancelProbe(probeId,owner)持久取消意图，进程结束后记cancelled并释放名额；不能确认结束时unknown并保留占用证据。
3. 缓存绑定描述/驱动/程序指纹；本机入口改变失效；远程元数据缓存最长10分钟。旧结果不得覆盖新修订；网络只读发现不授予执行资格。
4. 运行 node --test tests/agent-discovery.test.mjs tests/agent-probe.test.mjs；确认无 prompt/tools-call/sampling/安装请求，输出和证据脱敏。

## T-205 通用 ACP stdio 驱动

文件：新增 drivers/acp.mjs、tests/agent-acp.test.mjs、tests/fixtures/agents/acp-agent.mjs。

接口：实现统一 Driver 的 probe/open/start/read/respond/cancel/reconcile/close；initialize 协商 agentCapabilities/authMethods，session/new、session/prompt、session/update、session/request_permission、session/cancel 按固定协议版本映射。

1. 红测两个未内置品牌的 ACP fixture、新旧协议不匹配、未知能力、UTF-8拆包、长消息、权限回应代次、取消ACK后仍运行、能力缺失和进程异常退出。
2. 实现按能力分支的驱动，不按品牌分支；stdout仅协议，stderr只作脱敏诊断。session/load仅在声明支持时使用，不能视作执行恢复。
3. 运行 node --test tests/agent-acp.test.mjs tests/process-cancellation.test.mjs；确认同驱动两种 Agent、取消真实终态和已知进程清理。

## T-206 Codex app-server 原生驱动

文件：新增 drivers/codex-app-server.mjs、tests/agent-codex-rpc.test.mjs；适配 src/adapters/codex.mjs、process.mjs。

接口：统一 Driver；按 T-202协议映射 initialize、thread/start/resume、turn/start、审批请求、turn/interrupt和最终状态；不覆盖原生 model/provider/权限。

1. 红测错误版本、选错二进制、审批等待、事件 gap、终态错误、取消只有ACK、调用ID丢失和原生配置保持。
2. 使用本地 fake app-server 实现帧和状态翻译；持久化 thread/turn绑定。exec --json作为明确能力受限的兼容 profile，不冒充完整交互协议。
3. 运行 node --test tests/agent-codex-rpc.test.mjs tests/process-cancellation.test.mjs；模型调用仍为0。

## T-207 Claude 结构化 CLI 及能力受限兼容

文件：新增 drivers/claude-cli.mjs、tests/agent-claude-cli.test.mjs；适配 src/adapters/claude.mjs、process.mjs。

接口：统一 Driver，公开CLI的stream-json/result、明确session ID/resume及进程终态；未实现的 respond/reconcile 返回 capability_missing，不能伪造支持。

1. 红测 stream/result混淆、is_error/subtype失败、多个会话、退出0但结果失败、原生权限保持、当前默认bypass被移除及权限缺失时提前阻断。
2. 不添加 --bare、provider/model覆盖或默认bypass；保留原生设置。执行能力不够时使用 T-202已核验并已具备的 ACP桥接配置，或明确受限；不解析未公开控制帧。
3. 运行 node --test tests/agent-claude-cli.test.mjs tests/hermes.test.mjs；协议测试用假CLI，不假称真实账户或审批通过。

## T-208 动态目录、资格与工作快照

文件：新增 agents/registry.mjs、driver-registry.mjs、tests/agent-registry.test.mjs；修改 adapters/registry.mjs、model-routing.mjs。

接口：listAgentCapabilities(authContext)→PublicConnection[]；freezeConnection(id,revision,requirements)→ConnectionSnapshot；resolveDriver(driverId)→Driver。兼容 adapterId仅通过迁移别名映射到稳定connectionId。

1. 红测新增两个未知品牌无代码变更、目录即时更新、禁用/删除、旧ID迁移、版本指纹变化、同身份多别名、模型网关假冒执行器和严格验收身份缺失 writer=0；具备verify能力但allowedRoles未授权verify仍拒绝。
2. 只由用户保存数据扩展Agent名单；未知driver明确不可执行。目录不返回原始启动环境/凭证；工作冻结修订、能力、身份来源和路由。配额类型未知保留unknown，不猜计费。
3. 运行 node --test tests/agent-registry.test.mjs tests/model-routing.test.mjs tests/model-relay.test.mjs；运行中编辑不改变快照。

## T-209 连接管理与探测 API

文件：新增 web/agent-connections-api.mjs、web/request-guard.mjs、tests/agent-connections-http.test.mjs；修改 web/server.mjs、diagnostics.mjs。

接口：GET/POST /api/agent-connections，PATCH/DELETE /api/agent-connections/:id（expectedRevision）；POST /api/agent-discovery；POST /api/agent-connections/probe（已显示的候选描述及指纹）；GET /api/agent-probes/:probeId；POST /api/agent-probes/:probeId/cancel。探测可在保存前执行，报告绑定相同描述指纹；取消校验本次探测归属，重复取消返回原回执。

1. 红测跨站text/plain、伪Host/Origin、过期修订、探测进程上限、导入路径错误和所有字段合成凭证；未经信任请求 storeWrites=0、spawn=0；取消越权/幂等、进程未停及迟到结果不能覆盖新探测。
2. 统一守卫供连接/派发/旧写入口使用；合法WebView2及工具客户端有明确本机通道，凭证不放URL。重复probe请求复用运行中probeId，API不启动业务任务。
3. 运行 node --test tests/agent-connections-http.test.mjs tests/uploads-http.test.mjs tests/web-jobs.test.mjs。

## T-210 客户端添加、检测和管理

文件：新增 web/agent-connections.js、tests/agent-connections-ui.test.mjs；修改 web/ui.mjs、app.js、styles.mjs、desktop/必要桥接。

接口：消费T-209 API，不维护另一套Agent名单；显示探测计划、能力证据和每字段错误，保存前对比probe指纹。

1. 红测发现→选择→检测→认证提示→选择allowedRoles→保存，及命令/URL/导入入口；检测取消后确认资源释放、返回修改、重复点击、旧探测迟到、重名、禁用删除和服务重启。
2. 展示“已发现/接口已连接/需登录/能力受限/未验证真实任务”，支持键盘焦点、中文路径、375px窄屏和低高度；高级参数渐进展开，不要求用户编辑后端配置文件。
3. 运行 node --test tests/agent-connections-ui.test.mjs tests/ui-workspace.test.mjs tests/desktop-webview.test.mjs，并用本地fake Agent完成浏览器/WebView2添加冒烟；M1证据证明未改源码或重启服务即可新增。

## T-211 无模型派发契约与持久回执

文件：新增 dispatch-contract.mjs、dispatch.mjs、dispatch-store.mjs、tests/dispatch-contract.test.mjs、dispatch.test.mjs。

接口：submit(authContext,input)→DispatchReceipt；get/wait/cancel(authContext,id,cursor?)；respond(authContext,{taskId,attemptId,promptId,generation,responseId,answer})→ResponseAck；getResponse(authContext,taskId,responseId)→ResponseAck。主机补齐并校验nativeSessionId/nativeTurnId；任务输入使用connectionId/revision，兼容旧adapterId只经显式映射，不接受模型传启动参数。

1. 红测错目录/归属/连接修订/角色授权、依赖不存在/循环、超预算、同requestId冲突及派发四个崩溃窗口；plannerCalls=0、指定driverCalls=1。回应覆盖过期generation、跨任务/attempt、重复responseId、不同内容冲突和回执丢失，非法回应driver.respond=0。
2. 先持久意图/快照/预算预留再启动；调用T-208和Driver，复用底层契约取证，不直接调用含规划/auto/隐藏重试的整段runPipeline。
3. 运行 node --test tests/dispatch-contract.test.mjs tests/dispatch.test.mjs tests/contract.test.mjs；accepted与succeeded分开。

## T-212 父子调度、停止和累计预算

文件：新增 execution-leases.mjs、tests/dispatch-lifecycle.test.mjs；修改 jobs.mjs、agent-budget.mjs、model-relay.mjs、model-routing.mjs、pipeline.mjs、projects.mjs。

接口：acquireExecutionLease(snapshot,owner)、requestStop(controllerId)、reconcileLease(binding)；复用工作级invokeAgent和唯一relayDecision。

1. 红测父等子无死锁、跨新旧入口写串行、停止阻止新派发、未知取消不解锁、跨批/重启预算、别名和修改连接绕过0/1接力、非余额失败不接力。
2. 父协调与实际写租约分离；停止先持久化，再向实际绑定调用传播，确认身份后清理进程树，保留unknown和停止证据。
3. 运行 node --test tests/dispatch-lifecycle.test.mjs tests/agent-budget.test.mjs tests/model-relay-execution.test.mjs tests/cancellation-hardening.test.mjs。

## T-213 原 Hermes 工具入口与原会话结果回传

文件：新增 tools/hermes-agis-tool.py、web/dispatch-api.mjs、tests/hermes-dispatch-protocol.test.mjs；修改 native-hermes.mjs、tools/hermes-gateway.py。工具薄客户端实现方式遵守T-202已冻结结论，不能凭本计划假定动态工具注册。

接口：Hermes工具仍为capabilities/dispatch/status/wait/cancel；从可信主机上下文绑定controller/session/admission。另提供可信用户界面 POST /api/dispatch/:taskId/respond（T-211回应参数）、GET /api/dispatch/:taskId/responses/:responseId。权限回应仅接受当前用户界面身份及原生有效选项；Hermes只接收needsUser信息，不能代批权限。Hermes读取动态目录并按授权选择connectionId/revision。

1. 红测伪session/授权、结果丢失重读、wait超时、重复resultVersion、worker待用户、父取消传播；验证子任务回应路由到Driver.respond而非respondNative、重复/迟到回应和丢失回执可查询；新会话与自动prompt.submit调用数为0。
2. 使用真实Python薄客户端和fake transport走到两个本地stub并回原绑定；wait有界返回cursor，结果由原工具call/result取得，不由主Agent手工补prompt。
3. 运行 node --test tests/hermes-dispatch-protocol.test.mjs tests/native-hermes.test.mjs tests/native-workspace.test.mjs；真实工具启用配置及生效/撤销方式单列，不擅改profile。

## T-214 恢复、绑定与增量迁移

文件：新增 tests/agent-connections-recovery.test.mjs、dispatch-recovery.test.mjs；修改connection-store、probe、jobs、projects、chat-workspace、native-hermes和Python bridge。

接口：reconcileConnectionWork(binding)→结构化执行状态；resumeProbeCache(fingerprint)只恢复证据，不重新派发。

1. 红测cwd漂移submit=0、提交四窗口、stopping/pausing、事件gap/待决问题generation、回应发出但回执丢失后重启、Gateway实例变化、进程PID复用、二进制升级、旧schema损坏和迁移中断。
2. 首次迁移备份并逐项记账；损坏原件保留，局部限制；重启对账旧调用，查询不支持则unknown不重发。回退不覆盖后续用户文件和连接修订。
3. 运行 node --test tests/agent-connections-recovery.test.mjs tests/dispatch-recovery.test.mjs tests/projects-recovery.test.mjs tests/chat-workspace.test.mjs。

## T-215 独立验收、manifest和采用事务

文件：新增 tests/dispatch-verification.test.mjs；修改 verifier、pipeline、project-runtime、projects、project-workspaces及相关测试。

接口：签发验收绑定ConnectionSnapshot、contractRevision、resultVersion和manifestHash；用户采用绑定同一成果及源预检。

1. 红测同会话/别名/身份未知、所有验收模式修改业务文件、最终/恢复验收漂移、源冲突、采用写完但状态未落盘和重复请求。
2. 严格身份缺失在writer前阻断，不降低等级；验收前后文件不变；逐文件采用事务可对账，不冒称整体原子回滚。
3. 运行 node --test tests/dispatch-verification.test.mjs tests/project-final-independence.test.mjs tests/workspace-review.test.mjs tests/project-workspaces.test.mjs。

## T-216 调用链、模式说明和使用文档

文件：web/app.js、ui.mjs、projects.js、README.md、docs/AGIS-使用说明.md、desktop/；新增 tests/agent-call-chain-ui.test.mjs。

接口：UI仅从结构化目录、job和验收状态渲染；原会话→连接修订→子任务→原生ID→回执→验收→采用可追溯。

1. 红测普通回合完成/执行完成/验收通过/已采用四种语义、能力受限、过期探测、删除的历史Agent和未知费用；子任务提问卡显示来源/attempt/有效选项，输入明确选中目标，草稿与Hermes输入不混发，回应待确认和失效状态可见。
2. 更新原生/旧管线/动态派发的能力说明；巡检维持只读建议，经验保留候选来源；规则面板和工作快照同源。
3. 运行 node --test tests/agent-call-chain-ui.test.mjs tests/rules-ui.test.mjs tests/discovery-ui.test.mjs，并做键盘/窄屏/低高度浏览器冒烟。

## T-217 本地综合验收与独立代码审查

文件：tests/、docs/reviews/、TODO/DEVLOG/PROJECT_STATE；不重写历史证据。

1. 运行 npm test、真实Python薄客户端+fake transport协议测试、git diff --check及接力/链接检查；每条CN、HD/HC、旧R/FR建立关闭证据。
2. 测100次合成故障无重复派发/未知解锁/错误验收，至少100个合成事件UI更新P95≤1秒，无模型轻查询P95≤500ms；停止/回应接收≤1秒，健康Gateway对账目标≤10秒（涉及真实环境的指标留T-218/219）。
3. 覆盖探测上限、日志/事件/附件/历史分页截断、Node最低支持版本及当前版本、Windows10/11声明可验证范围、迁移回退和旧客户端协议不匹配。
4. 独立只读代码审查；失败按复现→修复→回归处理。只通过本地闭环不能标产品全面验收。

## T-218 客户端新增真实 Agent 与原会话闭环验收

文件：docs/reviews/真实验收报告；.agis/本轮独立证据，不提交凭证或运行状态。

前提：已明确实施与真实模型预算、临时项目、执行/验收可信身份，且T-217通过；工具启用方案可审查，用户现有profile配置保持。

1. 从客户端添加一个已安装且支持首版协议的新Agent，保存和重启核验；源代码和品牌注册表无改动，无服务重启才能生效的依赖。
2. 原Hermes会话真实派发执行Agent，收回结果，再安排可信独立验收Agent并汇总；包含一次澄清、受控取消或失败回传，身份和产物可核验。
3. 用户检查预览并确认采用，执行采用后核验及源冲突拒绝；报告实际/估算/未知费用，未通过的单项能力保留限制。

## T-219 桌面与系统恢复稳定性验收

文件：desktop/、docs/reviews/、.agis/本轮环境记录。

前提：T-218通过；OS重启窗口单独约定，不能自动重启用户电脑。

1. 连续5次真实小任务记录结果；WebView2测试添加/编辑/检测取消/重连、文件夹选择、输入回应、停止和采用冲突。
2. 在约定窗口验证Windows重启后的连接档案、父子工作和未知执行对账；关闭窗口、断网、Gateway变化分开记录。
3. 分项报告本地、真实模型、客户端、OS、性能和独立验收；未执行项保留限制，不以浏览器/API结果代替桌面验收。

## 需求与旧任务映射

| 需求/旧任务 | 新任务 |
|---|---|
| CN-01/02/03/04/05/16 | T-202/203/204/205/209/210 |
| CN-06/07/08/09/10 | T-203/205/206/207/208 |
| CN-11/12/13/14/15 | T-209/211/212/213/214/215/217/218/219 |
| HD-01/03/04/05，HC-01/02/03/07 | T-202/208/211 |
| HD-02/06/08，HC-04/11；旧T-102/108/109 | T-202/213/218 |
| HD-07，HC-05/06/08；旧T-107 | T-212/214 |
| HD-09/10/11，HC-09/10；旧T-111/112/113 | T-209/215/216/217 |
| 旧T-103/104/105/106/110 | T-203/205/206/207/208/209/211/214 |
| 旧T-114/115 | T-218/219 |
| FR-01/12/13/14，R-09 | T-208/216/217/219 |
| FR-02～06，R-01/03/07/08 | T-212/213/214 |
| FR-07/08，R-02/10/11 | T-208/215 |
| FR-09/10/11，R-04/05/06 | T-209/212 |
| FR-15 跨项目持续推进 | 后续新范围，当前仍写串行 |

## 执行、发布与回退

当前交付只包含文档。产品实施从T-202开始，使用隔离开发工作区，先冻结共享契约；T-205/206/207可在接口冻结后按不重叠文件并行，根状态由一个集成者维护。每项功能先观察失败回归，再实现、针对回归和审查后更新TODO；纯文档不编造TDD。

未来依赖安装、Agent工具启用和真实调用按当次明确授权执行。新增连接数据不等于授予其工作目录写权限；工作开始仍冻结授权范围与独立验收要求。回退只撤本版受控变化，不覆盖用户后续文件、不重新派发旧工作。

本轮文档发布到 codex/agent-connections-plan-20261113，不合并默认分支。GitHub Markdown为交付格式，Mermaid源码由GitHub渲染；本地未做浏览器图表渲染验收。
