# Hermes 主控 / AGIS 分发实施计划

> 使用 ai-doc-driven-dev 与 writing-plans：先审查设计、再实施，测试与独立审查通过后更新唯一TODO。此文件只定义步骤，开发状态以根目录TODO.md为准。

版本0.2，2026-11-12。替代旧 reliable-delivery 实施顺序；旧方案保留为历史，不能同时执行。

Goal: 原生Hermes分配任务，AGIS调用已有Agent，结果作为工具回执回到原Hermes会话，由Hermes继续决策与汇总。

Architecture: 新增薄工具入口与无模型派发服务，复用契约校验、原生适配器、进程、预算和证据；不再在AGIS内部多加一层规划。以已有Gateway/profile为主控，主机只落实授权、调度与可核验事实。

Tech Stack: Node>=20 ESM、Python bridge、JSON状态、WebView2；不默认新增运行依赖。

Spec: [架构修订](../specs/2026-11-12-hermes-dispatch-design.md)优先；[原需求](../../AGIS-开发需求文档-2026-11-11.md)未变要求仍有效。

## Global Constraints

- 现有任务/日志/契约保留，提交基线cba89e3；不更改旧运行结论。
- 原生deadline=null；子任务、尝试、调用预算及余额接力沿主工作累计。
- Hermes选已授权Agent；AGIS拒绝非法选择，不静默auto替换或调用规划模型。
- 默认冲突写任务串行；父协调状态与真实文件写租约分开，避免父等子死锁。
- 不改Hermes全局cwd、profile、模型或权限；工具安装/加载变化先给具体方案，再按当前授权执行。
- 本轮仅重规划，不实施、不提交/推送/部署、不调用模型或重启Gateway。

## Review Focus

1. Gateway事件转发不能被误认为工具注册；入口必须以真实支持能力为依据。
2. 普通父工作busy门禁不能拒绝自己授权的子任务；父停止不能只杀bridge留下子任务。
3. wait/工具超时不代表子任务失败，断线恢复不能重复dispatch；结果不靠新prompt注入。
4. 模型伪造session/权限/执行身份必须被主机拒绝；不可从自然语言“完成”提升状态。
5. 旧管线复用不能带回自动规划/选人/无限重试或重置分批预算。

## 里程碑与退出

| 阶段 | 任务 | 退出 |
|---|---|---|
| M0 对齐与核验 | T-101/102/103 | 主链路、接入证据、协议冻结；不宣称真实接入 |
| M1 离线最小闭环 | T-104/105/106/107/108/109 | 原生桥接fake transport派到本地stub，再回原会话绑定；关键授权/互斥/脱敏场景通过 |
| M2 可信交付 | T-110/111/112 | 重启恢复、验收manifest、采用和UI完整；关闭旧问题 |
| M3 本地验收 | T-113 | 完整回归、协议/故障/迁移/独立审查通过 |
| M4 真实验收 | T-114 | 用户现有Hermes真实调用已有执行/验收Agent，原会话收到结果；预算明确 |
| M5 环境稳定性 | T-115 | 桌面/选择器/OS重启、连续任务与非功能分项通过 |

先给本地主链路闭环，再做全面可靠性；HTTP信任、契约边界、脱敏、停止和预算不能延期到可运行工具对外启用之后。

## T-102 接入核验

文件：tools/hermes-gateway.py、src/native-hermes.mjs、现有Hermes工具加载入口（只读）、docs/reviews/hermes-dispatch-capabilities.md。

只读检查现有安装版本支持原生工具/MCP/terminal哪种入口、会话加载方式、工具回执和取消协议；仅输出不含凭证的能力证据与推荐方式。无需安装或真实模型调用。不能证明支持时将T-108标阻塞，记录最小补充配置方案，不退回受限AIAgent。

## T-103 协议与适配器契约

文件：目标src/dispatch-contract.mjs、src/adapters/registry.mjs、tests/dispatch-contract.test.mjs。

先设计capabilities/dispatch/status/wait/cancel的输入输出与授权上下文来源。将HD-01至HD-11和HC-01至HC-11映射到字段和错误码，明确工具回执上限/截断引用、路径、批次依赖、幂等指纹、预算归属。验收员独立性不能由模型设置。

实施时先写未知Agent、错误归属、循环依赖、超预算测试并观察失败，再最小实现；最后运行契约/任务范围回归。能力目录只读，不探测付费调用。

## T-104 无模型派发服务

文件：目标src/dispatch.mjs、src/dispatch-store.mjs、tests/dispatch.test.mjs。

Consumes: T-103契约、既有prepareTaskPlan和adapter.run。Produces: submit(授权上下文,input)、get/wait/cancel(同归属身份,id,cursor)。

每个新意图先持久化再派发；同ID同内容复用，不同内容冲突；保存controller/batch/task/attempt绑定。指定adapterId必须直达该适配器，禁止调用planTask、pickAdapter和额外Hermes。直接复用底层执行与取证函数；不能直接调用含默认自动策略的runPipeline。

红测：HC-01/02/03/07和计数断言plannerCalls=0、指定adapterCalls=1。实现后验证状态、错误和超时结果，不把accepted当succeeded。

## T-105 可信入口与公开事件

文件：目标src/web/dispatch-api.mjs、src/web/server.mjs、src/diagnostics.mjs、src/native-hermes.mjs、对应测试。

HTTP写入口核验Host/Origin/内容类型/本机会话标记；工具客户端用显式受限身份，不仅信任模型session字段。WebView2/CLI调用需有合法通道，不用URL传凭证。

先复现跨站text/plain与native_request合成凭证；实现统一守卫和字段白名单；验证HC-09及旧HTTP/附件/桌面兼容。只读GET和能力目录不创建模型工作。

## T-106 现有Agent执行适配

文件：src/adapters/registry.mjs、codex.mjs、claude.mjs、src/process.mjs、对应测试。

现有run({task,cwd,signal,...})包为统一执行接口；启动前提供显式身份可信度与可取消/可接续能力，输出原生调用ID、结构化结果和证据。首批Codex与Claude；其余按能力降级，不改原生model/provider/profile。

不强制接管现有GUI窗口；若原生工具仅能创建新调用，应明确显示新调用。缺少身份时严格验收提前阻断，不能信任模型自报。

红测：原生配置保持、错误退出/长stderr脱敏、真实子进程取消、未知身份writer调用0；以本地假CLI验证，不发真实模型。

## T-107 父子调度与工作级预算

文件：src/jobs.mjs、目标src/execution-leases.mjs、src/dispatch.mjs、src/agent-budget.mjs、src/model-relay.mjs、src/model-routing.mjs、src/pipeline.mjs与相关测试。

父协调占位不等于写租约；同父授权的子任务可调度，多个实际冲突写串行。父自身工具可能写文件时不能宣称硬隔离；首版派发期间以主控协议要求不并发直接写，并在能力说明披露边界。

父停止先持久停止意图，阻止后续派发，按绑定取消子任务；未知退出继续占租约。清理结束前不放行冲突工作。旧项目入口同用互斥机制。

预算预留、角色接力次数沿controller累计跨批次/阶段/重启。Hermes业务重试须显式请求、范围与标准不变；无隐式writer重跑。余额例外只调公共relayDecision。

红测：HC-05/06/07/08，父等子无死锁、未知取消不解锁、0/1接力、跨批预算不能重置。

## T-108 原生Hermes工具接入

文件：T-102确定的目标tools/hermes-agis-tool.py或等价薄客户端、tools/hermes-gateway.py、src/native-hermes.mjs、协议测试。

依赖T-102证明可行的工具方式，及T-104至T-107的服务/守卫/适配器。将可信当前会话上下文映射为capabilities/dispatch/status/wait/cancel，不由桥接重新规划。

真实Python工具代码+fake Gateway/transport测试调用与回执；证明工具结果归同一session/admission，不创建替代Agent、不修改默认权限、不自动prompt.submit结果。不支持热加载就记录需明确启用的配置和生效条件，不擅自修改。

## T-109 结果回传与Hermes续决策

文件：工具薄客户端、src/dispatch.mjs、src/native-hermes.mjs、对应测试。

有界wait返回running/cursor或终态resultVersion，工具响应丢失时可status重读。事件按序去重，replay_gap查询权威快照，审批/澄清保留generation。既有会话支持能力之外不自造自动唤醒。

红测HC-04：dispatch后wait超时、断线、重复result读取、部分成功、worker等待用户和错误结果，都能回原工具调用链；零新增Hermes会话/自动prompt。Hermes是否再派发属于其决策，不由AGIS兜底重拆。

## T-110 重启恢复与目录绑定

文件：src/jobs.mjs、src/projects.mjs、src/chat-workspace.mjs、src/native-hermes.mjs、tools/hermes-gateway.py及测试。

恢复controller与子工作关系；核验实际cwd、持久session/admission、存活进程及input意图，四个崩溃窗口不重复提交。包含stopping/pausing/unknown和Gateway重启实例变化。没权威证据保持unknown，不自动重放。

首次增量迁移备份元数据并留清单，损坏原件保留、局部限制；回退不覆盖用户文件。红测HC-02/03/06及旧R-01/03/07/08。

## T-111 Hermes安排验收与成果采用

文件：src/verifier.mjs、src/pipeline.mjs、src/project-runtime.mjs、src/projects.mjs、src/project-workspaces.mjs及测试。

Hermes分配verify角色并引用实际执行任务；主机检查独立性、验收标准、manifest完整及前后业务文件不变。主机可以拒绝不独立候选，但不擅自选替代验收员。

交付签发绑定manifestHash/contractRevision；采用前持久requestId与事务意图，源冲突拒绝，写源完成/goal未保存窗口重启对账。红测HC-10、R-02/10/11，不降验收等级、不因身份不足重跑writer。

## T-112 调用链UI与能力说明

文件：src/web/app.js、ui.mjs、server.mjs、projects.js、README.md、相关文档与测试。

显示父Hermes会话→派发批次→Agent任务→回传→验收→采用；状态直接来自结构字段。原生完成、Agent执行完成、验收通过、已采用分开；普通聊天保留。提供原生ID、预算未知、限制和证据链接。

规则/能力说明同步FR-01，巡检/经验现有FR-13维持只读建议和候选标记，不能自动派新业务。桌面身份构建信息保持FR-14兼容；窄屏/键盘/低高度本地冒烟。

## T-113 本地综合验收

运行npm test、真实Python工具+fake传输协议测试、接力结构与链接检查、git diff --check、独立代码审查。HC-01至HC-10及旧R-01至R-11逐项有证据；不可将离线闭环写成真实Hermes接入。

需求第6节本地适用项：100次合成故障循环、至少100事件P95、无模型API P95、容量边界、Node最低支持版本、迁移失败及回退。真实Gateway时延与桌面/OS测量归T-114/115。

## T-114 原会话真实闭环

前提：用户确认现有Hermes工具启用方案、调用预算、执行/验收可信身份和临时测试目录。无此授权只做离线。

真实已有Hermes读取能力、明确派给执行Agent、等待拿回结果、安排独立验收Agent、收到验收并汇总。核验同一原session与完整绑定，加入一次澄清、失败回传或受控取消。不允许主Agent手工替代分发/回传来补认成功。

退出HC-11：真实工具call/result与外部Agent进程、成果、独立验收均对应；实际/估算/未知费用分开记录。两个Agent可串行，不要求跨项目并行。

## T-115 环境稳定性

真实小任务连续5次、WebView2/文件夹选择、断线刷新、停止未知、Windows重启恢复和采用冲突。OS重启单独约定窗口；未执行项明示。本项完成前不能宣称整版v0.2全面验收。

## 旧需求与问题映射

| 原要求 | 新任务 |
|---|---|
| FR-01 / R-09 规则与模式 | T-103/107/112 |
| FR-02至06 / R-01/03/07/08 | T-107/108/109/110 |
| FR-07/08 / R-02/10/11 | T-106/111 |
| FR-09 / R-06 | T-107 |
| FR-10/11 / R-04/05 | T-105 |
| FR-12/13/14 | T-112/113/115 |
| FR-15 跨项目持续推进 | 后续新范围，不属于本轮最小闭环 |

## 执行说明

本计划交付的是重规划；下一轮从T-102核验开始，再按依赖实施，不能从旧T-002或旧runPipeline自动规划继续。任务事实与验证证据更新TODO/DEVLOG/PROJECT_STATE，不复用旧完成钩。
