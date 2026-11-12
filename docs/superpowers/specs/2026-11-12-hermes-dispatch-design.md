# Hermes 主控与 AGIS 分发：架构修订

版本：0.2，2026-11-12；状态：依据用户明确澄清形成的开发设计，尚未实现。

## 1. 来源与适用顺序

用户澄清：AGIS 连接已有 Agent；Hermes 分配好任务，AGIS 分发下去。随后明确要求按此重新规划实施计划和任务清单。

本文件修订原《AGIS开发需求文档》的职责与主链路，作为后续实现的优先设计依据。未被本文件调整的FR/AC可靠性要求保留，原始需求、审查和已运行记录不改写。此修订不授权安装工具、修改Hermes profile、调用付费模型、提交、推送或部署。

## 2. 职责

| 参与者 | 必须负责 | 边界 |
|---|---|---|
| 用户 | 业务目标、授权范围、预算、重要取舍、采用 | 用户明确停止必须落实 |
| Hermes | 理解、拆解、选择Agent、依赖、验收角色、失败后下一步、最终汇总 | 在用户授权和主机规则内决策，不自行扩权 |
| AGIS | 能力目录、结构校验、授权核对、派发、状态/证据、停止、预算、独立验收条件、结果回传 | 不再额外调用规划模型重拆任务，不擅自替换执行者 |
| 已有Agent | 在自己的原生环境执行具体任务或检查 | 原生工具和内部模型行为仍受其自身权限控制，AGIS不宣称OS隔离 |

Hermes可选择已授权且可用的adapterId，不能选择原始命令行或凭证。执行身份与session来源由主机读取，不相信模型填写identityVerified。

失败后Hermes收到结构化原因，决定澄清、修改计划或请求有限重试；AGIS检查授权与剩余额度。旧管线隐式自动规划、自动挑选与writer改派不直接复用。唯一保留的自动换路例外是项目规则已有的主机余额接力：冻结候选、明确余额失败、每工作每角色最多1次，回传实际接力记录。

## 3. 目标架构

~~~mermaid
flowchart LR
  U[用户] --> H[已有原生Hermes会话]
  H --> P[AGIS工具入口]
  P --> D[契约校验与派发服务]
  D --> A[已有Agent适配器]
  A --> W[Codex或Claude等原生执行器]
  W --> E[结果与证据存储]
  E --> P
  P --> H
  D --> C[预算/写租约/停止]
  E --> V[验收与交付清单]
~~~

入口采用原生Hermes实际支持的工具扩展机制；具体是原生工具、MCP还是已有终端调用的受限CLI，须先只读核验。Gateway现有会话API本身不被假定支持动态注册工具。

三种接入方式取舍：

- 原生工具扩展：上下文与工具回执自然归属原会话，优先；须核验安装与会话加载行为。
- MCP工具服务：接口规范清晰，可复用；仅在当前Hermes确实支持且不需替换profile时采用。
- 既有terminal调用受限AGIS CLI：可作可行性验证/兼容入口；不把任意shell执行当正式授权方案。

决定在T-102给出本地证据。无法支持时只阻塞接入适配任务；协议和假传输测试可继续，但不得宣称已接上真实Hermes。

## 4. 正常链路

~~~mermaid
sequenceDiagram
  participant U as 用户
  participant H as 原Hermes会话
  participant G as AGIS工具
  participant D as AGIS主机
  participant W as 已有Agent
  U->>H: 目标与授权
  H->>G: capabilities
  G-->>H: 可用Agent/能力/限制/可信度
  H->>G: dispatch(明确任务与adapterId)
  G->>D: 校验归属/契约/预算/requestId
  D-->>G: taskId与accepted/rejected
  G-->>H: 调度回执，不是完成
  D->>W: 执行冻结契约
  W-->>D: 进度/产物/失败与证据
  H->>G: wait/status(taskId,cursor)
  G-->>H: 有界事件或终态结果
  H->>G: 安排独立验收任务
  G-->>H: 主机核验的验收结果
  H-->>U: 汇总结果、限制与待决
~~~

首版使用submit+有界wait/status的拉取结果方式，不在子任务结束时自动向Hermes发新prompt。wait超时返回running和游标，不取消子任务、不重新派发。结果可重读，但同一deliveryId/resultVersion不能触发重复业务动作。模型预算由正常Hermes回合管理，AGIS不添加无上限轮询提示循环。

若原生工具支持异步完成回执，后续在同一绑定调用内接入；不能通过创建新会话/替代AIAgent伪造原会话闭环。

## 5. 数据流与绑定

~~~mermaid
flowchart TD
  A[用户授权快照] --> B[Hermes分配方案]
  B --> C[结构化任务契约]
  A --> D[主机校验]
  C --> D
  D --> E[持久派发意图与预算预留]
  E --> F[原生Agent调用]
  F --> G[结构化结果/脱敏事件/产物hash]
  G --> H[原会话可读取的工具回执]
  G --> I[独立验收manifest]
  I --> J[用户确认采用事务]
~~~

绑定链：controllerWorkId → gatewayInstance/session/admission → dispatchRequestId → batchId/taskId/attemptId → adapter原生调用身份 → resultVersion/manifestHash。会话身份从可信工具上下文/本机凭据绑定，不能仅信任模型传来的sessionId。

普通聊天保持原生工具能力；只有经过AGIS入口的工作才归AGIS调度。Hermes直接使用其他工具的行为不被冒称已受AGIS管理。

## 6. 新增/修订需求

| ID | 需求 | 验收 |
|---|---|---|
| HD-01 | Hermes负责拆分/选Agent，AGIS只校验和派发 | 指定adapterId原样执行；缺失/未知/未授权则拒绝；无额外规划调用 |
| HD-02 | 原生会话获得可调用AGIS工具 | 真实工具call/result归同一会话，沿用原profile；工具不可用明确报告 |
| HD-03 | 结构化能力目录 | 安装、登录、真实可用、身份可信分项；只读目录不调用模型 |
| HD-04 | 任务契约与幂等 | 同ID同内容复用，不同内容冲突；路径/预算/规则/父工作归属先校验 |
| HD-05 | 现有Agent原生执行 | 使用现有适配器和原生配置；不重建Agent系统、不要求先更换模型 |
| HD-06 | 结果回到原Hermes会话 | 完成/失败/部分/未知均可查询；不创建新会话、不自动重发输入 |
| HD-07 | 主控协调与子任务互斥 | 父会话仅协调时不阻塞自己的子任务；冲突写实际串行；停止未知保留租约 |
| HD-08 | Hermes安排下一步、主机控制边界 | Hermes重试请求不超尝试与预算；禁止隐藏规划/默认auto改派；余额接力例外可审计 |
| HD-09 | 独立验收与交付 | 执行成功/验收通过/已采用分开；验收人独立且manifest不变 |
| HD-10 | UI展示完整调用链 | 原会话显示派给谁、原生任务ID、进度、验收和交付，不只展示最终一句话 |
| HD-11 | 本地与真实闭环分开验收 | 离线故障矩阵与真实原会话两Agent闭环分别有证据 |

## 7. 最小接口（目标协议v1）

Hermes可见工具仅提供capabilities、dispatch、status、wait、cancel；扩展操作必须逐项授权。工具名为目标设计，尚不是现有Hermes内置工具。

dispatch输入：protocolVersion、requestId、授权引用、tasks[{id,role:execute|verify,goal,adapterId,allowedPaths,acceptance,dependsOn,budgetMs,sourceTaskIds}]。workspaceRoot和parent归属由主机校验绑定，外部路径不能由模型随意指定。父级授权包含allowedAdapters、总预算、原验收与策略。

回执：accepted、batchId、taskIds、status、reasonCode；accepted不表示开始或成功。任务状态：queued/running/waiting_user/stopping/execution_unknown/succeeded/failed/cancelled；verificationStatus另列，不能合并。

结果：taskId/attemptId、adapterId及可核验原生身份、summary、artifacts、commands/exitCodes、failure{category,retryable}、needsUser、knownLimitations、manifestHash、cursor/resultVersion。

任务依赖必须存在且无环；验收任务引用实际sourceTaskIds和manifest，不能凭模型传入的“已验收”字段直接签发。首版遵循既有1–4任务与写串行上限；更大目标由Hermes分批，但预算和角色接力消耗沿controller工作累计，不能以分批重置。

## 8. 验收用例

| 用例 | 条件及预期 |
|---|---|
| HC-01 | Hermes指定Codex，主机只调Codex；无规划模型、auto选择或隐藏writer重试 |
| HC-02 | 同requestId重试和四个提交崩溃窗口，不重复业务派发；未知原生接收状态维持unknown |
| HC-03 | 错目录/越权Agent/篡改session或授权引用，在启动前拒绝 |
| HC-04 | 原会话工具wait拿到结果；超时仍可续读；不创建新prompt或会话 |
| HC-05 | 父会话等待子任务不死锁；父停止后不再发新子任务并停止所有实际绑定活动子任务 |
| HC-06 | 多个冲突写任务串行；读状态可用；cancel未知、Gateway断连、重启均不解锁未知执行 |
| HC-07 | 任一任务失败回传原原因；Hermes选择下一步，越预算或变更验收拒绝 |
| HC-08 | 余额接力0/1限制跨任务/批次/重启累计，不改变其他失败的处理 |
| HC-09 | 合成凭证不进入公开输出；跨站、伪Host、伪工具调用拒绝 |
| HC-10 | 独立验收不能修改成果并签pass，身份缺失提前阻断严格模式，采用漂移拒绝覆盖 |
| HC-11 | 在真实已有Hermes会话派给执行Agent与独立验收Agent，结果回到原会话并由Hermes汇总 |

## 9. 兼容与未决项

旧管线保留历史查询与现有入口，不自动迁移旧工作，也不把旧受限Hermes桥接换回默认主对话。抽取可复用的契约、进程、预算和证据代码，不把runPipeline整段作为新工具入口，因为其中仍有auto/规划/重试策略。

待核验：现有Hermes的原生工具/MCP加载方式、原生Agent可信身份与取消能力、真实验证预算和目录。首版不要求保持现有桌面窗口线程的自动化操作；优先使用已有CLI/API，若不支持接续原会话则如实记录“新原生调用”。AGIS不因Agent已安装就宣称可接管其任意已有聊天。

本版目标是原生Hermes→AGIS→已有Agent→原会话的真实最小闭环；旧FR要求按下面实施映射保留，桌面重启与长期稳定性后续单列，不先做成一套自主规划平台。
