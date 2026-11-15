# T-115 五项真实任务接力（2026-11-15）

用户回复“继续”，确认上一轮公开提案：仅修改隔离副本中的五份文档，Codex执行、Claude只读独立验收；最多10次外部Agent调用、每次300000ms、累计3000000ms，最多5个Hermes原生工作回合，0自动重试/换Agent/新增预算。成果采用未授权，Windows重启未授权。

## 当前结果

已取得独立验收pass并在原Hermes会话成功结束：**2/5**。已保存实际invocation启动回执：**6**（运行中的任务可能尚未保存完整invocation，不能把此数当成实时进程数）。主机账本：`{"calls": 8, "activeMs": 1073293, "reservedMs": 600000}`；calls账本包含排队任务的预占/记账，不等于此刻实际已启动的Agent数。T-115整体仍OPEN。

| 序号 | 执行者唯一可写路径 | 原生工作状态 | 批次独立验收 | job |
| --- | --- | --- | --- | --- |
| 1 | `README.md` | `succeeded` | `not_verified` | `551ad28b-2fa0-4fae-8946-8bbaccfcd15b` |
| 2 | `docs/hermes-native-tools.md` | `succeeded` | `pass` | `da59ba89-070b-4436-8f7e-64881261b1c7` |
| 3 | `docs/desktop.md` | `succeeded` | `pass` | `074cf9f4-0b38-4124-9c0c-8e235a167f83` |
| 4 | `docs/AGIS-使用说明.md` | `running` | `not_verified` | `82aba32c-2195-4d41-ac11-c127db5de17f` |
| 5 | `docs/daily-workspace.md` | `not_submitted` | `not_verified` | `—` |

产品代码基线：`7f52c593807762d2612e2655f995849727aa1a33`；开发分支`codex/hermes-dispatch`。本轮产品源码未改。隔离副本为主工作目录下的`.agis/t115-real-20261115/project`，独立host为同目录下`host`，从开发worktree的真实服务入口启动。冻结规则SHA256：`bb77abf4d69c6aaf112e273c7a1fa9bfa6b834d148373e0ac545aa31cfeec0ea`。

## 授权与验证边界

- 每工作授权2次、600000ms；主会话连续五次工作沿用相同工作区绑定。续接脚本在新工作前检查上一原工作终态、累计调用和时间预留，不自动补跑。
- 执行任务allowedPaths只包含该行文档。验收任务允许读取这五份文档、AGENTS.md、src、desktop/webview、launch-agis.ps1、launch-desktop.cmd、package.json和r2/浏览器交接证据；这些引用只读。主机保存执行前后及验收前后manifest并签发结构化verification/evidenceRef。
- 原生适配器使用既有配置与权限、`verificationPolicy=session`；模型/账户身份和进程树完整退出没有独立确认，不扩大为identity级证明。Hermes内部模型调用/费用不在外部Agent账本中，不能把10次称为全部模型成本。
- 只做文档内容、事实、链接与写入范围验收；无需重跑npm test。系统目录选择器/取消、启用Agent的完整浏览器设置交互、真实停止/采用冲突及Windows重启仍须分别验收。
- 副本从Git提交归档生成，没有复制未提交.env/凭证或原生配置。Windows tar曾解出中文乱码；尚无契约和模型调用时，仅清掉该临时副本，改用Python解UTF-8 ZIP后核验五个目标文件，未把准备失败计为真实任务。

## 证据与恢复

运行证据位于主工作目录`.agis/t115-real-20261115/`：`contract.json`、`rules-snapshot.md`、`baseline-doc-hashes.json`、`identity.json`、`request-N.json`、`attempt-N.json`、`job-N.json`、`summary-N.json`。结构化批次原记录在`host/.agis/dispatch/state.json`，不提交Git、不回显工具token。

状态：**独立5207 host仍运行，接手先检查原job，禁止重发**。恢复先读原`job-N.json`和`summary-N.json`，运行`node .agis/t115-real-20261115/run.mjs status N`；attempt存在即禁止再次submit同一N。除下述已记录的第1项方法调整外，只有前一原job完成、原批次pass及账本预算足够，才执行`submit N+1`。摘要不得改写真实批次或验收结论。


## 第1项未验收与后续操作说明

第1项Codex执行成功，只改README.md；Claude在300000ms内未完成，reason=task_budget_exhausted，verificationStatus=not_verified，写入0，进程与进程树退出均已确认，原Hermes会话已汇报该未验收结果。CLI日志实际有6次Read、56次Bash和21条工具权限错误：文档可读，但Git/Bash差异检查多次被门控。stderr的unrecognized_model提示本身不足以证明配置/认证是根因；主机未更改模型或权限。

原contract/request-1和失败批次保留不改、不重试第1项。execution-method-amendment.json仅补充后四项操作方法，request-N-readonly.json追加禁止Git/Bash、使用原生Read/Grep、由AGIS manifest取证范围的说明；原目标、标准、角色、路径和预算不变。五项文档互无业务依赖，第1项原job及进程已终态、无预留/未知执行后继续另一项任务2；后续如再遇未解释的验收失败，不盲目重复剩余调用。


原开发worktree与主工作目录既有改动保持。隔离副本成果未采用、未复制回开发树；本次GitHub检查点只保存交接文档。系统选择器等T-115其他项目仍OPEN。

主控操作方式补充：第4、5项的request-N-tools-only.json进一步要求Hermes只使用5个AGIS回执工具，不自行调用terminal/read_file/search_files或重复做文件检查；保留原请求及哈希，未改原生配置、任务标准、路径或预算。见controller-method-amendment.json。
