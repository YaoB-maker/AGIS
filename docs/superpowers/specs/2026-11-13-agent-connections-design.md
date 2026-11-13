# 客户端 Agent 接入与自动检测：设计补充

版本：0.3（文档修订号，不是产品发布号）。日期：2026-11-13，北京时间。状态：实施计划依据；产品尚未实现。

## 1. 来源与适用顺序

用户本轮明确要求：先确认各 Agent 接口；未来接入更多 Agent；完成后必须在客户端添加，不能每次在后端注册；需要自动检测接口；先做实施计划并上传 GitHub。

本补充优先于[11月12日设计](2026-11-12-hermes-dispatch-design.md)中固定适配器目录及首批接入顺序；其 Hermes 分配、AGIS 校验派发、原会话回传，以及 HD-01～HD-11、HC-01～HC-11全部保留。[原需求](../../AGIS-开发需求文档-2026-11-11.md)中未被修订的 FR/AC 和 R-01～R-11仍须满足。

本轮授权为调研、编写与审查文档、发布文档到 GitHub。产品实现、依赖安装、修改 Agent 配置、真实模型调用和系统重启不由这份计划自动启动。开发状态只维护在[根目录 TODO](../../../TODO.md)。

## 2. 方案选择

| 方案 | 取舍 |
|---|---|
| 所有 Agent 强制使用 ACP | 可复用会话交互，但无法覆盖只有专用 API 的产品，第三方桥接也需版本和配置核验 |
| 每个 Agent 编写专属后端适配器 | 能保留原生能力，但新增 Agent 反复改代码，不满足客户端添加要求 |
| 统一连接档案和调用契约，优先 ACP，原生接口补齐 | 本计划采用；同协议新 Agent 只新增数据，独特协议复用或扩展驱动 |

首版执行驱动包含 ACP stdio、Codex app-server stdio、Claude 结构化 CLI。Hermes 主控保持现有 Gateway。MCP 用于向 Hermes 暴露 AGIS 工具；A2A 和 WorkBuddy 专用 API 保留发现与能力分类，完整远程执行列为后续扩展，不冒称本轮已兼容全部协议。

Claude CLI 的一次性结构化结果与流式事件先按实际能力映射；若无法用公开接口可靠回应权限，则标记不支持，不使用未公开控制协议。需要完整双向交互时，以经核验的 ACP 桥接或官方 Agent SDK 补充；其版本、依赖、原生配置等价性须在 T-202明确后才能启用。此限制不能通过默认 bypassPermissions 绕过。

## 3. 客户端流程

用户打开 Agent 管理，选择“本机已安装”“命令或程序”“服务地址”“导入连接描述”之一。界面先列发现候选；用户选择后显示将启动的程序、参数和连接目标，再点击“检测接口”。发现不是执行业务任务。

检测返回名称、程序版本、协议/版本、认证需求、各项能力和来源。用户可以改显示名、启用状态和授权角色，保存后立即进入动态目录。重新打开客户端和重启服务仍保留。后续可重新检测、编辑、禁用和删除；删除为保留历史引用的墓碑记录。

连接状态采用结构化值：discovered、probing、cancelling、cancelled、handshake_ok、auth_required、unreachable、protocol_mismatch、unsupported、unknown。安装证据、协议握手、登录/授权、真实任务结果分别显示。超时、未登录不归类为不支持。关闭检测窗口不等于取消；取消须通过probeId请求，已确认归属的探测进程结束后才释放并发名额并记cancelled，停止未确认则保留unknown和占用证据。迟到结果不能覆盖取消或新修订。

能力状态为 supported / unsupported / unverified；另存 evidenceLevel（declared / handshake / exercised）、source、checkedAt。默认不把自述能力当作实测。界面分别显示新会话、续聊、历史加载、断线重连、执行恢复、工作目录、图片、进度、提问回应、权限回应、取消请求、停止确认和可信身份来源。

## 4. 新需求与验收

| ID | 要求 | 可判定的验收 |
|---|---|---|
| CN-01 | 客户端增改、禁用、删除 Agent | 新增两个不同名称的标准 ACP Agent，不改源码、枚举或注册表，不重启服务即可列出；重启仍在 |
| CN-02 | 本机候选发现与手动补充 | PATH、声明的常见安装目录和导入描述得到候选；不在扫描阶段执行程序；中文、空格路径和多个版本可区分 |
| CN-03 | 协议自动检测 | 已知入口按有界探测计划完成元数据握手；ACP、Codex 原生和 Claude CLI 有各自明确识别规则；不明协议显示未知 |
| CN-04 | 探测与任务分离 | 记录探测请求；prompt、业务任务、tools/call、sampling 和自动安装次数均为0；启动程序仍如实标明可能有副作用 |
| CN-05 | 证据与能力分级 | 帮助文本仅识别候选；握手可声明支持；真实验证另存。认证缺失、超时、版本不兼容不混为“不支持” |
| CN-06 | 动态连接数据与版本 | 乐观并发更新；重名可区分；工作冻结 connectionId/revision、allowedRoles、驱动/协议版本、启动指纹；后续编辑不改运行中的契约 |
| CN-07 | 同协议通用驱动 | 不在调度器按品牌分支；同一个 ACP 驱动执行两种 Agent fixture；不增加模型规划调用 |
| CN-08 | 保留原生配置和权限 | 不覆盖 model/provider/profile，不自动增加 yolo/bypass；新增原生调用和接续既有会话分别标注 |
| CN-09 | 未知及受限能力可解释 | 无结构化结果、cwd、停止或严格验收身份时按工作需求提前拒绝；没有接口的 GUI 不自动变成可调用 Agent |
| CN-10 | 正确区分调用对象 | 执行 Agent、MCP 工具服务、模型网关分别登记；MCP Client 不等于可被调用的 Agent；Magpie 不自动获得执行角色 |
| CN-11 | 会话与停止闭环 | 历史加载不冒称执行恢复；取消意图、确认和进程终止分别记录，未知不释放冲突写租约；子任务问题绑定实际调用并可回应、查回执和恢复 |
| CN-12 | Hermes 使用动态目录 | 只选已授权 connectionId/revision；AGIS 不自动选人；结果回同一原会话；更新连接不改变冻结接力候选 |
| CN-13 | 连接管理入口可信 | CRUD、探测、导入和任务入口共用本机会话守卫；凭证引用不进入模型目录、日志或导出描述 |
| CN-14 | 迁移与程序变更 | 旧适配器转为内置连接档案，旧 ID 可查；程序版本/指纹或驱动变化使旧探测失效，新任务需重检，活动工作按原绑定对账 |
| CN-15 | 本地、真实、桌面分项验收 | 离线双 Agent fixture、新增真实 Agent、独立验收、客户端/OS 场景各有证据，不相互代替 |
| CN-16 | 可扩展但不执行描述内代码 | 首版只导入 schemaVersion=1 的声明式配置；未知 driverId 显示需要驱动；不从描述执行 JS、安装包或任意模板代码 |

## 5. 数据与接口边界

ConnectionDescriptor v1：schemaVersion、id、revision、displayName、kind（agent/tool_service/model_provider）、enabled、allowedRoles（execute/verify的子集）、driverId、driverVersion、transport、launch（executable、args、envRefs）或 endpoint、profileRef、capabilities、probeEvidence、createdAt、updatedAt、deletedAt。allowedRoles默认[]，由用户在客户端明确选择；与驱动声明的capabilities分开，实际可用资格取授权、能力及工作契约的交集。模型/工具服务的allowedRoles必须为空。原始密钥不进入 descriptor；envRefs/credentialRef 由主机解析，公开目录只给引用存在状态。

修改allowedRoles递增revision；工作冻结开始时的授权与能力。收回角色授权、禁用或删除阻止尚未开始的新派发，当前实际调用不被自动中断。旧适配器迁移不会把roleCapabilities声明自动升级成用户授权；既有运行保留原契约，新模式需明确角色授权。

启动参数仅来自用户保存或受信任目录导入的连接档案；Hermes 只提供 connectionId/revision，不提供命令、环境变量、URL 或凭证。显示名与稳定 ID 分离；别名不能绕过同一原生身份检查或工作级接力上限。

ProbeReport v1：probeId、connectionId、descriptorFingerprint、driverVersion、status、protocol、protocolVersion、agentInfo、authMethods、capabilities、evidence、reasonCode、checkedAt。agentInfo 是对端声明，不自动变成 identityVerified。指纹包括规范化入口、参数、profile 引用、驱动版本、程序版本/可得的本机文件指纹；远程描述缓存有有限有效期，任务前检查连接修订与认证范围。

Driver 接口：probe(descriptor, context)、open(snapshot, context)、start(session, invocation)、read(handle, cursor)、respond(handle, requestId, answer)、cancel(handle)、reconcile(binding)、close(session)。context 含 signal、事件输出、凭证解析和主机预算钩子；driver 不自行选 Agent、改任务范围或业务重试。

统一事件：session、progress、message_delta、tool、user_request、user_settled、usage、terminal、gap。主机绑定 nativeSessionId/nativeTurnId、请求 generation 和终态证据；单纯 stdout 关闭或自然语言“完成”不能签发业务成功。read 返回有界事件与游标，结果可重读。

子任务回应经主机respond入口绑定taskId、attemptId、nativeSessionId/nativeTurnId、promptId、generation和responseId，不能借用仅回应Hermes的respondNative。用户在来源明确的子任务卡片回答；权限选项仅来自仍有效的原生请求，由可信用户界面提交，Hermes不能替用户批准。主机先持久回应意图；同responseId同内容复用回执，不同内容冲突，回执丢失先查询/对账，不盲目重发。重启后重建未决问题及回应状态，旧代次拒绝。

持久数据位于本工作台 .agis/agent-connections/：connections.json、probes/、migration/；包含 schemaVersion、原子替换和逐项迁移日志。不向被选业务目录写入连接配置。凭证沿用已有原生认证或独立主机凭证存储，不复制用户 Agent 密钥。

新增连接在未来工作使用；禁用/删除阻止新派发，不自动中断当前工作。活动引用保留原快照和驱动可用性；程序内容漂移不能静默继续调用另一版本，转为需要核查。旧记录只读兼容，不升级成新验收通过。

## 6. 自动检测的范围

发现先做静态元数据；随后只对用户选定候选运行计划中列出的版本/帮助检查和协议元数据请求。每一步有超时、输出上限、进程归属、脱敏和原因码。探测失败不尝试任意启动参数组合，不调用模型猜测并执行命令。

ACP 通过 initialize 协商；Codex 使用 app-server 原生初始化及协议 schema；Claude 的帮助/版本只能确认结构化 CLI 入口，缺少无模型能力握手的项保持 unverified。MCP 按其版本做发现并读取工具目录，A2A 可读取 Agent Card；首版仅识别分类，发现这些协议不授予执行资格。

目录项和握手都不证明可执行文件可信、账户有额度或业务结果正确。下载/安装不属于探测；首版目录只能提示已安装位置或安装说明，不自动执行 npx --yes 获取新版本。

## 7. 调度、恢复与验收

沿用原生 deadline=null，子任务显式预算、1～4任务首版上限、冲突写串行。父协调状态与实际写租约分离。每个派发先持久化意图、连接快照和预算预留；同请求同内容复用，不同内容冲突。

预算和角色余额接力沿 controller 工作累计；候选冻结 connectionId/revision 与可核验原生身份，重复别名不增加接力次数。只有明确余额不足才能按冻结顺序接力；认证、网络、探测失败、超时、验收失败不触发接力。

父停止向所有实际绑定子调用传播，未知停止保持租约；服务/网关重启先对账，不重新提交未知任务。事件缺口读取权威快照；无查询能力则保留 unknown，不伪造恢复成功。

独立验收和采用继续绑定 contractRevision、产物 hash 和不可变 manifest；验收器修改业务文件不可签 pass。声明 execute/verify 不等于身份独立，别名、同一会话和身份不明不能绕过严格模式。验收、执行成功、用户采用分开显示。

## 8. 组件与架构

~~~mermaid
flowchart LR
  U[客户端添加与检测] --> C[连接API与持久目录]
  C --> P[候选发现及元数据探测]
  P --> D[协议驱动]
  H[原生Hermes Gateway会话] --> T[AGIS工具入口]
  T --> R[动态能力目录与无模型派发]
  C --> R
  R --> D
  D --> A[已有Agent原生调用]
  A --> E[事件与结果证据]
  E --> T
  E --> V[独立验收与成果采用]
~~~

~~~mermaid
sequenceDiagram
  participant U as 客户端用户
  participant C as 连接API
  participant P as 检测器
  participant A as Agent接口
  U->>C: 添加入口并请求检测
  C->>P: 冻结探测计划
  P->>A: 版本/协议元数据
  A-->>P: 能力或结构化错误
  P-->>U: 来源、能力、认证和限制
  U->>C: 保存连接修订
  C-->>U: 动态目录立即更新
~~~

~~~mermaid
flowchart TD
  C[连接修订] --> S[任务冻结快照]
  E[检测证据] --> S
  U[用户范围与预算] --> S
  S --> I[持久派发意图]
  I --> N[原生会话与回合]
  N --> R[结构化结果]
  R --> M[验收manifest]
  M --> A[采用事务]
~~~

## 9. 范围与后续

本轮计划覆盖客户端连接管理、静态发现、有界元数据探测、三个首版驱动、动态目录及原 Hermes 分发回传闭环；现有可靠性交付要求保留。通过两个不同 ACP fixture 证明新增同协议 Agent 不改后端，而不是靠增加品牌枚举凑覆盖。

后续扩展为完整 A2A 远程执行、WorkBuddy 官方 API 专用执行驱动、可安装驱动包及 Agent 安装管理。它们不是当前真实闭环的前置条件。WorkBuddy 的 cwd、取消和可信终态未证实时保持只读连接信息，不作为写任务执行器。

下一实施入口 T-202：把[调研证据](../../reviews/2026-11-13-agent-interface-research.md)中的上游能力逐项核对到本机版本，冻结启动清单、协议版本和 Hermes 工具加载方式。工期在该核验和首个 ACP 离线闭环后估算，不以任务数量直接换算完成率。
