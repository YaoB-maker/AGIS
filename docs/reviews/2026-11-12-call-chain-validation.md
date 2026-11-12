# T-112 完整调用链验证

日期：2026-11-12
任务：T-112 展示 Hermes 到 Agent 的完整调用链
结果：PASS（离线实现、接口、UI 与本地回归）；真实 Hermes 会话、真实模型和完整桌面交互尚未验收

## 结论

本轮把原会话、AGIS 派发、Agent 执行、独立验收和成果采用拆成五个独立状态层。上游成功不会自动提升下游状态：原生回合成功只显示“Hermes 回合完成”，任务执行成功只显示“Agent 已执行”，没有显式验收或采用记录时继续显示“待独立验收”或“未记录”。

页面提供只读调用链、能力目录和证据入口。普通聊天没有 AGIS 工具派发时不会生成虚构批次；派发状态无法读取时显示 `unavailable`。浏览器不能通过请求字段改变父工作归属，公开批次也不返回 owner、requestKey、inputHash 或完整 contract。

## 需求追踪

| 要求 | 本轮证据 |
|---|---|
| HD-10 | 展示原 Hermes 会话、派发批次、执行单位、原生调用 ID、Agent 会话 ID、进度、结果、验收与采用；状态来自结构化字段 |
| FR-01 / AC-01 | `GET /api/capabilities` 从同一结构返回 `native_chat`、`legacy_pipeline`、`project_goal` 的实际操作与限制；原生模式继续显示费用未知 |
| FR-12 / AC-12 | 原生回合完成、Agent 执行、独立验收和成果采用使用不同字段与文案；调用链支持刷新、窄屏、低高度和键盘可达结构 |
| FR-13 / AC-13 | 能力面板明确巡检扫描模型调用为 0、巡检和经验均不自动派发；候选经验不等同于已验证方法 |
| FR-14 / AC-14 | 身份接口增加协议版本、应用版本、构建标识、工作台根目录和启动实例；页面及 Windows/CLI 启动器拒绝错误或不兼容身份 |
| R-09 | 原生 `deadline=null` 显示为“外层无总时限”，不表示无限预算；原生回合完成不会显示为独立验收通过 |

## 调用链

1. `native_round`：读取 job 的结构化状态及 `native_session` 事件。
2. `dispatch`：主机按 controller work ID 查询派发批次，不使用浏览器传入的归属。
3. `agent_execution`：读取每个批次任务的状态、执行器、invocation、会话与进程退出证据。
4. `verification`：只采用显式 `verificationStatus` 或 linked verification 记录，执行成功不会提升为验收通过。
5. `adoption`：只采用显式 adoption 回执，验收通过不会自动等同于已采用。

普通聊天返回 `dispatch.status=not_recorded`，并说明没有记录原生工具派发。派发存储查询失败返回 `dispatch.status=unavailable`，不会回退为成功或空记录。

## 接口与界面

- 新增只读 `GET /api/call-chain/:id`，未知工作返回 404，其他方法返回 405。
- `GET /api/jobs`、`GET /api/conversation`、工作详情、停止、恢复及补充响应携带 `callChain`。
- 新增 `GET /api/capabilities`，统一说明当前模式、操作可用性、禁用原因、只读边界和五层状态含义。
- 页面把原生回合、派发、执行、验收、采用绘制为独立阶段，并提供批次、任务、调用 ID、会话 ID、命令、文件与证据引用。
- 页面合并响应时按 `sequence` 拒绝旧调用链覆盖新记录。
- 所有外部文本先转义；派发列表移除 owner、requestKey、inputHash 和完整 contract。

## 身份与写入门禁

`GET /api/identity` 现在返回 `protocolVersion`、`appVersion`、`buildId`、`workbenchRoot` 和 `startupInstance`。Windows 启动器与 CLI 只有在应用、协议、工作区、工作台根目录及必要身份字段匹配时才复用现有端口。

页面检测构建或启动实例变化后停止写操作并要求刷新。代码审查发现身份请求返回前存在短暂写入口竞态；已先补失败回归，再让页面初始保持不可提交，只有身份校验成功后才开放发送。对应定向 UI 文件 19/19 通过。

## 验证结果

- 最终全量 `npm test`：694/694 通过，0 失败、0 取消、0 跳过，100.006 秒。
- 受影响定向回归：Chat Workspace 12/12、Uploads UI 10/10、Discovery HTTP 3/3 通过。
- 覆盖调用链五层分离、普通聊天无伪批次、查询失败、旧序列拒绝、脱敏、能力目录、身份不兼容门禁、启动实例变化、窄屏/低高度、Windows 启动器核验和 WebView2 构建。
- 全量测试包括真实 Python 插件协议、fake transport、真实本地 HTTP 状态读取和本地子进程测试，不包含真实模型调用。

## 审查发现与处置

- 页面在身份核验完成前把写入视为可用。新增失败回归后，将初始身份状态改为未核验，发送入口保持禁用；校验成功后才恢复写操作。
- 既有浏览器测试默认按“身份已验证”运行。Chat Workspace 与 Uploads UI 夹具显式模拟身份成功，身份失败与核验中场景由独立回归覆盖。
- Discovery HTTP 一次随机端口运行触发外部 fetch 的 `bad port`，定向复跑与最终全量均通过，未修改生产端口逻辑。

## 未执行与限制

- 未调用真实模型，未启用或安装真实 Hermes 工具，未验证已有 Hermes 会话的热加载。
- 未执行完整交互式 WebView2 操作、浏览器窄屏真机检查、Windows 重启或 OS 级断线恢复。
- 当前调用链可以展示显式 linked verification/adoption 记录；真实原会话中的执行 Agent、独立验收 Agent、预览与采用闭环归 T-114。
- 合成故障矩阵、容量与延迟测量、迁移回退、Node 最低版本和独立代码审查归 T-113；桌面与 OS 稳定性归 T-115。
