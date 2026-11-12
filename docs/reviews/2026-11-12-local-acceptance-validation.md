# T-113 本地综合验收

日期：2026-11-12
任务：T-113 完成本地闭环、故障矩阵和独立审查
结果：PASS（离线本地验收）；真实 Hermes 会话、真实模型、完整桌面和 Windows 重启未执行

## 结论

T-113 的本地验收范围已经完成。派发幂等、未知执行门禁、停止与恢复、目录与回执绑定、累计预算、凭据脱敏、独立验收、成果采用、调用链容量和兼容查询均有可重复的结构化测试。100 次合成故障循环未出现重复业务派发、未确认执行释放或执行成功自动升级验收。

当前声明的 Node 最低支持版本是 `20.19.5`，该版本完整测试通过。Node 20.3.0、20.4.0 和 20.11.0 的完整或受影响回归未通过，失败集中在测试运行器的 MockTimers API 差异；因此不把更低版本宣传为已验证基线。

调用链只返回最新 100 个派发批次，所有历史批次仍参与总体状态聚合。100 批容量夹具的本地 HTTP P95 在 Node 20.19.5 全量回归中分别为 jobs `17.578ms`、call-chain `16.757ms`、capabilities `14.808ms`。真实 Chrome 156 中，100 个合成事件从脚本接收至下一帧任务完成，P95 为 `17.9ms`，最大 `18.7ms`。

## 验证基线

- 分支：`codex/hermes-dispatch`
- 等价全量：Node `20.19.5`，705/705 通过，0 失败、0 取消、0 跳过，`111552.9997ms`
- 当前运行环境全量：Node `24.19.0`，705/705 通过，0 失败、0 取消、0 跳过，`128391.1568ms`
- 定向综合回归：57/57 通过；独立复审补充的四个容量/状态文件最终 40/40 通过
- Python 原生工具协议：11/11 通过
- Python 原生恢复协议：15/15 通过
- 真实 Chrome：Chrome/156，Windows x64；无模型本地测试服务；100 个合成 DOM 更新
- 本轮没有调用真实模型，没有启用或修改真实 Hermes profile，没有执行 Windows 重启

全量测试覆盖已有 HTTP、桌面构建、项目阶段管线、真实本地子进程、真实 Python 客户端到本地 HTTP fake transport，以及新增的故障、容量和查询测试。真实 Hermes Gateway、WebView2 交互和 OS 崩溃恢复仍在 T-114/T-115。

## 故障与闭环矩阵

| 场景 | 结果 | 证据 |
|---|---|---|
| 100 次合成故障循环 | 同 requestId 只执行一次；重复读取不重派；未知执行保持门禁；执行失败或成功均不自动升级验收 | `tests/local-acceptance.test.mjs` |
| 损坏迁移 manifest | 失败关闭，原元数据字节保留 | `tests/recovery-backup.test.mjs` |
| 备份写入失败 | 不发布成功标记，可重试，首次尝试数据保留 | `tests/recovery-backup.test.mjs` |
| stopping、等待用户、重启未知 | 实际清理或权威终态前不解锁；原生无时限等待用户不触发额外超时 | `tests/jobs-policy.test.mjs`、`tests/native-recovery.test.mjs` |
| 同请求重试 | 不重复创建批次或执行；冲突 requestId 拒绝 | `tests/dispatch.test.mjs`、`tests/local-acceptance.test.mjs` |
| 验收边界 | `succeeded`、任务 `ok` 或原生回合完成都不能生成验收 `pass` | `tests/call-chain.test.mjs`、`tests/local-acceptance.test.mjs` |
| 旧 pass/adopted 覆盖新失败 | 禁止；失败和未记录状态优先 | `tests/call-chain.test.mjs` |
| 查询失败 | 显示 `unavailable`，不回退为空成功 | `tests/call-chain.test.mjs` |

## HC 追踪

| 要求 | 本地证据 | 状态 |
|---|---|---|
| HC-01 Hermes 指定 Agent，主机直接调用 | 显式适配器契约、`plannerCalls=0`、指定 adapter 计数和原生派发测试 | CLOSED（离线） |
| HC-02 requestId 幂等与接收未知 | 四提交窗口、重复读取、重启 unknown 门禁、100 次故障循环 | CLOSED（离线/fake transport） |
| HC-03 错目录、越权 Agent、伪 session/授权 | cwd mismatch、宿主 context 冻结、adapter/path/authorization 漂移拒绝 | CLOSED（离线） |
| HC-04 结果回原调用链、wait 可续读 | 有界 wait、事件 cursor、replayGap、稳定 resultVersion、原 admission 恢复 | CLOSED（Python fake transport） |
| HC-05 父子并发、停止传播 | 父等子不自锁、write lease、父停止后无新子任务、清理后释放 | CLOSED（离线） |
| HC-06 串行写与未知执行门禁 | jobs/dispatch/projects 共享租约；cancel unknown、断线和恢复不自动解锁 | CLOSED（离线） |
| HC-07 失败回传且不越权继续 | 失败原因结构化；预算和原验收冻结；无隐式重规划或超预算重试 | CLOSED（离线） |
| HC-08 余额接力累计 0/1 | 跨任务、批次和重启使用持久工作级计数；非余额失败不触发 | CLOSED（离线） |
| HC-09 凭证与请求边界 | 合成凭证不进入摘要、公开事件和运行记录；跨站、伪 Host、伪工具调用拒绝 | CLOSED（离线/fake transport） |
| HC-10 独立验收与采用不变性 | 验收前后 manifest；验收器改业务文件即失败；身份预检；源漂移拒绝覆盖 | CLOSED（离线） |
| HC-11 真实原 Hermes 会话闭环 | 未启用真实工具、未调用真实执行/验收 Agent | OPEN，归 T-114 |

## 旧风险追踪

| 风险 | 本地关闭证据 | 状态 |
|---|---|---|
| R-01 停止未确认或重启后失去写互斥 | 持久租约、unknown gate、恢复对账、jobs/dispatch/projects 共用门禁 | CLOSED（离线） |
| R-02 验收器改成果仍签发通过 | identity/session/阶段/最终/恢复验收统一执行前后 manifest | CLOSED（离线） |
| R-03 接续会话未核对工作目录 | `chat-workspace` 与会话绑定；cwd mismatch 拒绝，不修改全局 Hermes cwd | CLOSED（离线） |
| R-04 审批/澄清绕过脱敏 | 公开事件白名单；私有值与公开视图分离；合成凭证回归 | CLOSED（离线） |
| R-05 本机写接口接受跨来源请求 | Host、Origin、应用 token、媒体类型和本机 endpoint 统一守卫 | CLOSED（离线） |
| R-06 验收接力绕过角色上限 | 所有角色使用同一持久接力决策，0/1 上限跨任务和批次累计 | CLOSED（离线） |
| R-07 stopping 崩溃窗口 | 保留停止意图；有存活或未知执行时继续占用租约 | CLOSED（离线恢复） |
| R-08 事件缺口丢未决审批/澄清 | gap 后读取原 admission snapshot，按问题代次去重和结算 | CLOSED（Python fake transport） |
| R-09 规范、产品与入口漂移 | 统一能力目录和五层状态；原生无总时限但模型费用未知；完成不等于验收 | CLOSED |
| R-10 严格验收缺少主机执行身份 | writer 前取得绑定 invocation 的主机证明；缺证明 writer=0 | CLOSED（离线） |
| R-11 采用完成但目标未保存 | 预写 adoption intent；三个落盘窗口按原 requestId、hash、workspace 对账 | CLOSED（离线） |

“CLOSED（离线）”表示当前仓库内的结构、协议和故障回归已经覆盖；不等于真实 Hermes、真实 Agent 身份和真实桌面环境已经验收。

## 容量边界

| 对象 | 上界与行为 |
|---|---|
| 单次派发 | 1–4 个任务；wire contract 最大 256KB；超过时拒绝而不是裁掉验收 |
| 派发事件 | 每批保留最近 200 条且最多 256KB；旧批事件可显示 replayGap，持久原文不被公开读取过程覆盖 |
| 单批 wire view | 最大约 1.5MB；大结果使用 64KB 阈值和 hash/byteLength 引用 |
| 调用链查询 | 最新 100 批、约 1.2MB 批次视图；更早批次仍聚合 dispatch/execution/verification/adoption 状态 |
| HTTP jobs 容量夹具 | 100 批展开数据响应小于 2MB |
| 后续 Agent 建议 | 至少 100 个事件显示更新 P95 不超过 1 秒；无模型查询 P95 不超过 500ms |
| 项目目标 | 最多 16 个阶段、1000 次调用、24 小时累计活动时间；目标事件保留 200 条 |
| 附件 | 单文件最大 20MB，每次最多 8 个 |
| 只读巡检 | 最近 50 个运行/200 个工作；候选库最多 200 条，达到上限明确报告部分完成 |

服务层缓存只在具有 `getControllerView()` 派发摘要时启用，签名包含 job 状态、最后事件、派发 sequence、批次计数和四层聚合摘要。旧服务只提供 `listByController()` 时不做调用链缓存，避免批次对象内部变化被陈旧结果掩盖。

## 性能证据

无模型本地 HTTP：

- 每端点 34 次、总计 102 次请求
- `/api/jobs` P95：`17.578ms`
- `/api/call-chain/:id` P95：`16.757ms`
- `/api/capabilities` P95：`14.808ms`
- 100 批历史、`batchCount=101`、`batchesOmitted=1`

真实浏览器：

- 环境：Chrome 156，Windows x64
- 动作：依次调用实际页面的 `receiveEvent()` 100 次，每次等待 `requestAnimationFrame` 后的下一任务
- P50：`16.6ms`
- P95：`17.9ms`
- 最大：`18.7ms`
- 第 100 条文本确认出现在 `#chat-log` DOM

以上浏览器结果只覆盖本地页面事件到下一帧链路；不包含真实 Hermes 网络、模型推理、WebView2 或桌面轮询端到端时延。

## Node 最低版本

`package.json` 的 `engines.node` 从未经验证的 `>=20` 收紧为 `>=20.19.5`。

| 版本 | 结果 | 结论 |
|---|---|---|
| 20.3.0 | 当时套件 699/703；`t.mock.timers` 尚不可用，另有并发 HTTP 偶发失败 | 不作为支持基线 |
| 20.4.0 | 当时套件 699/703；MockTimers `Date` 选项不兼容 | 不作为支持基线 |
| 20.11.0 | 受影响方向测试 16/18；MockTimers 清理定时器触发空引用 | 不作为支持基线 |
| 20.19.5 | 最终 705/705，全部通过 | 当前声明的最低已验证版本 |

这里声明的是完整工程测试能够通过的保守最低版本，不推断 20.11.0 与 20.19.5 之间每个补丁版本都必然不可运行。

## 迁移与回退

恢复迁移只备份 AGIS 元数据，不复制业务输出、模型配置或凭证。备份文件完成后不可覆盖；再次运行迁移不会用旧备份覆盖新活动元数据。manifest 损坏时失败关闭，原文件保留；备份失败不发布完成标记并允许重试。

本版没有自动回退器，也不承诺“一键恢复”。回退是人工审查流程：停止写入、核对迁移清单与后续用户改动、逐文件处理冲突；任何已有目标文件冲突都必须拒绝覆盖。`rollback remains manual and never overwrites later user or metadata changes` 测试验证产品策略和冲突门禁，不把“没有自动恢复”描述为已完成的自动回滚能力。

## 独立审查处置

多轮独立只读审查先后发现：

1. 旧批次显式 `verification=pass` 或 `adoption=adopted` 可以覆盖后续失败。
2. 缺失、`unknown`、`incomplete` 或未识别的 adoption 状态可被较早的 `adopted` 掩盖。
3. 容量只截断输出，查询层仍物化全部历史。
4. HTTP 性能混合端点和无历史数据，缓存摘要变化也缺少回归。
5. UI P95 只是脚本微基准。
6. `engines >=20` 未验证最低版本。
7. 回退测试没有说明产品只支持人工审查。
8. 调用链缓存命中可以绕过持久化故障和服务关闭门禁。
9. 未识别的新 adoption 状态会按字典序被解释成成功。

当前处置：

- 全批次先聚合状态，记录只提供证据；旧 pass/adopted 不能覆盖后续失败或未记录。
- 缺失 adoption 归一为 `not_recorded`；任何未识别状态归一为 `unknown`。顶部显式 adopted 仍受批次显式 unknown/incomplete/failed 阻断。
- 容量下沉到 `getControllerView()`，只完整物化最新最多 100 批并设置视图预算。
- 性能改为按端点、100 批历史测试，并增加响应字节上限。
- 增加真实 Chrome 事件到下一帧测量，同时保留 VM 微基准并明确命名。
- 以 Node 20.19.5 全量通过作为保守最低版本。
- 把人工回退和冲突拒绝作为明确产品策略写入本证据。
- 兼容 fallback 查询禁用调用链缓存，`getControllerView()` 返回快照；缓存摘要变化、写盘故障和服务关闭均有回归。
- 缓存命中前先执行服务门禁；页面把 `generatedAt` 标为生成时间，避免把缓存构建时间误称读取时间。

最终只读复审未发现剩余 Critical 或 Important 阻断。

## 未执行与限制

- 未启用真实 Hermes 插件，未签发真实 binding，未验证已有 Hermes 会话热加载。
- 未调用真实模型或真实执行/验收 Agent，未核算真实费用。
- 未完成真实 Gateway 网络时延、真实 WebView2 桌面点击流程和 Windows 10/11 重启。
- 100 次故障是结构化合成循环，不包含 OS 进程崩溃、断电或网络断开注入。
- 真实连续 5 次小任务、目录选择、断线恢复和停止/采用冲突归 T-115。

T-113 可以关闭本地实现与离线验收。HC-11 和完整 v0.2 环境退出条件仍依赖 T-114、T-115。
