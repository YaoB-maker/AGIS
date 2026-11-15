# AGIS 开发日志

## 2026-11-13 — T-115部分验收：WebView2与断线恢复

- 独立host运行开发分支，身份workspace/workbenchRoot与host一致；WebView2 smoke通过窗口可见、标题、无Node require、上传/布局入口、托盘隐藏恢复，版本157.0.4341.46。
- 同host停服不可达后恢复，workspace与运行数保持0、运行列表一致，无重复派发；恢复/停止/采用冲突定向测试54/54通过。
- 5次mock连续任务仅作生命周期证据，均退出0且运行目录独立；真实小任务、目录选择器实际交互、真实停止/采用冲突和Windows重启仍未执行，T-115保持OPEN。
- 服务停止，陈旧锁在PID确认退出后删除，connection.json不存在，cleanup-proof封存。首次错误cwd smoke和断线前无效快照保留为限制。

## 2026-11-13 — HC-11 r2真实pass回执与T-114关闭

- r1在Codex完成测试后因系统Temp权限绕路与clone未fetch的空转耗尽300秒预算，Claude未启动。保留r1失败账本，不重派。
- 新独立host/授权冻结r2：两任务各450000ms、maxCalls=2；任务说明预写Temp/TMP重定向与禁止git show。Codex在预算内真实运行27/27并只新增r2取证文件，Claude只读核对本轮证据、主机基线及源码后签发pass。
- 批次`5a54e697-8778-455a-9b00-c3e8c7e25be1`终态succeeded、verificationStatus=pass，evidenceRef SHA256 `e6a28aab9a2b9a00d6b8497f510554aeef0ba0dfa67b59e803da3dcd5d52f3dd`；同一Hermes会话完成派发/等待/查询/成功汇总，调用账本2/2、350078/900000ms。
- T-114关闭，下一阶段T-115。未记录成果采用；验收者未重跑测试或进行浏览器交互，进程树完整退出及模型/账户身份未独立确认。

## 2026-11-12 — Codex — T-001

- 用户要求：使用 ai-doc-driven-dev，按现有需求推进开发。
- 已读取当前项目规则、技能、需求文档与当前Git状态；工作区起始干净，分支为已保存的快照。
- 规则hash、基线提交与范围登记在 PROJECT_STATE.md；仅补缺的三份接力文件，不重做立项。
- 方案：保留现有技术栈，先完成v0.2可靠交付；跨项目扩展不进入当前实现。
- 裁定：按canonical规则串行写，原生deadline=null，默认严格验收，不自动降低独立性要求。
- 不适用TDD：本次文档补齐；替代证据为内容/一致性审查、链接检查与接力检查器。
- 基线npm test已启动，日志 .agis/reliable-delivery-20261112/baseline.log；结束前不记通过。
- 计划与工作区执行方式待确认；不执行新的提交、推送、真实模型请求或操作系统重启。

## 2026-11-12 — Codex — T-001复核

- 本轮npm test：531通过，0失败/取消/跳过，54.6秒。
- 接力检查：10项任务，结构通过；不代表业务验收。
- 独立审查提出三项：幂等四窗口、非功能测量分工、迁移备份和失败处理；全部补入T-003/T-004/T-009计划。
- HTML由Markdown生成，核对正文一致；未进行浏览器渲染验收。
- 文档任务完成，不表示产品修复完成；计划待用户确认再实现。

## 2026-11-12 — Codex — T-101 主链路重规划

- 用户纠正职责：Hermes拆分与选Agent，AGIS负责连接、校验派发和结果回传。用户明确要求重规划实施计划和任务清单。
- 新增架构修订与Hermes分发计划；原需求增加修订导航，旧计划标记已替代，不改写旧完成证据。
- 当前代码核验：src/main-agent.mjs已有dispatch决策与管线调用；默认src/web/chat.mjs走native-hermes；tools/hermes-gateway.py只有会话/事件桥接，不能据此认定存在工具注册。
- 方案：优先核验原生工具接入；薄工具调用无模型派发服务，通过有界wait/status回到原会话。AGIS不得增加一层隐式规划/auto选人；余额接力保留主机冻结规则例外。
- 父子协调状态与写租约分开，避免父工作busy把自己的子任务阻死；不宣称可控制Hermes绕过AGIS的直接工具写入。
- 旧待办保存到 .agis/hermes-dispatch-plan-20261112/previous-todo.md；新编号T-101至T-115，旧T-001保留历史完成。
- 迁移映射：旧T-002→T-105；T-003→T-108/109/110；T-004→T-107/110；T-005→T-107；T-006/007→T-106/111；T-008→T-112；T-009→T-113；T-010→T-114/115。
- 本轮仅文档，不适用TDD；以独立内容审查、依赖与链接检查替代。此前531项本地通过不是新主链路实现证据；不重复产品测试。
- HTML为同版Markdown文本视图；架构修订包含三类Mermaid源码，未声称浏览器渲染通过。

## 2026-11-12 — Codex — T-101复核完成

- 独立只读审阅review_dispatch_replan确认无实质阻断：职责、依赖、原会话回传、父子租约、预算和旧问题覆盖一致。
- 接力检查器退出0：16项，含历史T-001及新增T-101至T-115；无未知依赖或循环。
- 链接检查无缺失；11项HD需求与11项HC验收存在；两份计划HTML正文与Markdown一致。
- git diff --check通过，仅既有LF/CRLF提示。只改文档，不重复产品测试，不宣称派发功能已实现。
- 下一实施入口T-102：核验已有Hermes真实工具扩展能力；本轮重规划结束，没有安装、模型请求、提交或推送。

## 2026-11-12 — Codex — 推送后开始T-102/T-103

- 用户明确先推送再开始；计划与便携审查证据已推送22339ddf769c6bb0e02b4360ddece039227a5318，已核对远端一致。
- 创建Codex管理的独立工作区agis-hermes-dispatch，基线22339dd；无凭证/运行状态复制。
- T-102：原Hermes只读源码确认原生Python插件register_tool与主机kwargs；当前工具加载需next session生效，未验证已有会话热加载。session/task/cwd不等于admission，后续主机必须补冻结绑定，不能由模型提供。
- T-103：新增纯prepareDispatch与只读dispatchCapabilities；指定Agent、父会话归属、范围、DAG、预算及原验收保留，禁止伪造context/identity字段和auto选择。不调用规划器或模型。
- 首次RED为缺失模块；12测试GREEN。独立审查发现goal对象强转与外部manifest未冻结，新增2项观察RED后修复；联合路由测试25/25通过。
- 新工作区旧基线530/531，失败因路由fixture SOON=2026-11-12已过期，生产代码正确排除。将测试选择器时钟固定2026-11-10，未改生产排序/过期逻辑；全套复验另行记录。
- 当前代码为内部契约库，不是可调用的Hermes插件/网络入口。T-104尚未实现，不将本地测试称真实Agent闭环。

## 2026-11-12 — Codex — T-103完整回归

- npm test完整结束：545通过、0失败/取消/跳过，56.0秒；日志final-regression.log。
- node --check和git diff --check通过；接力检查16任务通过。
- 当前产品改动仅派发协议库及其测试；T-104服务仍未实现。开发分支codex/hermes-dispatch，代码未提交/推送；已推送计划仍为22339dd。

## 2026-11-12 — 持续交付授权

- 用户明确授权：每完成一个阶段，自测复核后提交并推送GitHub，汇报后继续，无需逐次等待确认。
- 已完成T-102/T-103先按该授权保存；后续阶段沿当前开发分支推进，保留原快照。真实模型预算及外部Hermes配置变更仍按具体范围核实。

## 2026-11-12 — T-104完成

- 新增dispatch内部服务与原子持久状态/独占锁；指定适配器、DAG串行、同requestId复用、有界wait、取消后等待清理、重启unknown不自动重放。
- 16项服务测试RED→GREEN；独立审查3项（原生抛错误释放、stale锁回收竞态、实际时间少记）均新增失败回归后修复；另补未执行任务预留释放和timeout状态。
- 针对30/30；npm test完整561/561通过，57.3秒。代码/接力记录检查通过。无真实模型调用。
- 本阶段仍为内部可信context服务，未启用HTTP和Hermes插件；停止/租约尚未与旧jobs/projects统一，留T-107。
- 当前接受批次的调用额度采用保守预留计数，取消未启动任务不宣称实际模型调用；真实费用未知。

## 2026-11-12 — T-105完成

- 统一生产默认请求守卫，合法网页/CLI/C#先bootstrap；无Origin仍须token，二进制上传单列媒体类型。未按fake Agent绕过守卫。
- dispatch API独立tool credential解析主机context；默认未启用503。公开原生事件白名单脱敏，私有审批值与公开显示分离。
- 独立审查提出重启旧token问题，Node/浏览器各RED→GREEN；仅明确unauthorized_write可重试一次，其他错误不重放。
- 完整回归570/570，55.3秒，包括C#桌面构建。无真实模型或Hermes安装/配置变更。按阶段授权提交推送后继续T-106。

## 2026-11-12 — T-106完成

- 统一已有原生调用，严格身份绑定本次invocationId，未知身份提前阻断；session模式仅明确冻结后允许，不冒称验收通过。
- 新Claude路径不加bypassPermissions；Codex模型/provider配置不改；主机UUID与真实CLI session/pid区分。普通parent退出不证明整树退出。
- 独立审查resolver取消缺陷先RED再修复；另修不可变任务快照及退出证据语义。
- 定向50通过，完整579/579，55.6秒；无真实模型/配置修改。按阶段规则推送后继续T-107。

## 2026-11-12 — T-107 父子租约与累计预算

- 按用户持续交付授权推进；共享协调父与串行writer，贯通原生jobs、dispatch及旧projects，未知执行保持门禁。
- 停止写盘失败仍发送取消；父提前结束后关闭仍等待子实际清理；超时清理按实际耗时收费并阻止预算不足的排队调用。
- 接力按工作角色持久0/1累计、继续链继承；任务同ID跨批保留原契约与最多2次尝试。
- 独立审查发现及项目接入故障均补RED→GREEN；完整npm test 614通过，0失败/取消/跳过，62.3秒。
- 证据：docs/reviews/2026-11-12-parent-child-dispatch-validation.md。无真实模型、Hermes配置修改或OS重启；下一T-108。

## 2026-11-12 — T-108 原生工具协议

- 交付Hermes原生插件包、主机binding和HTTP工具入口，无新增依赖。来源逐调用读取，session/admission/epoch/generation漂移拒绝，不从模型参数授权。
- 独立审查两项（撤销竞态、冻结usage）先复现后修复并复核。定向26通过，完整620通过，0失败/取消/跳过，53.7秒。
- 证据docs/reviews/2026-11-12-native-tools-validation.md。未配置真实resolver、未安装/启用Hermes插件、未调用模型；默认503保持。推送后继续T-109。

## 2026-11-12 — T-109 结果读取与问题代次

- 回执稳定终态版本、事件缺口和权威快照；显式after的wait可进度返回，不重派、不取消。
- 新旧长事件均有界wire view；超长结果明确预览与持久引用，原标准不裁，原脱敏证据保留。
- Node/Python严格问题代次绑定，旧答拒绝，gap恢复先核原admission。主审发现低代次乱序、gap跨回合风险，均先RED再修；独立审查长输出及旧记录边界也已修复复核。
- 完整632通过，0失败/取消/跳过，54.2秒；Python协议11项、Node原生13项。证据docs/reviews/2026-11-12-result-return-validation.md。
- 未接真实模型；初始重启快照admission筛选留T-110即刻处理，不称整体真实接通。

## 2026-11-12 — T-110 原生恢复与目录/回执绑定

- 新增首次恢复前JSON元数据备份；损坏记录和旧run/goal元数据保留原字节，业务输出、模型配置与凭据不纳入，失败可重试且完成备份不覆盖后续活动文件。
- 重启恢复冻结并核对原session、admission、cwd、Gateway实例、authority epoch和execution generation；inspect只读，stop_existing只取消原admission，不创建替代会话或提交新prompt。
- unknown父租约只在无children与writer且主机取得权威terminal证据后对账；持久化失败仍传播abort，stopping/pausing及未结清阶段租约保守保持unknown，不自动重放。
- 初始快照问题只从当前admission恢复，旧代次/其他admission/缺代次证据不能获得回应授权；损坏工作记录保留并只读展示，公开model标签脱敏。
- 定向恢复/协议测试91/91通过；最终npm test 664通过，0失败/取消/跳过，63.085秒。证据docs/reviews/2026-11-12-native-recovery-validation.md。
- 未调用真实模型、未修改或启用Hermes配置、未执行Windows重启；真实Gateway与已有会话工具加载仍留T-114/T-115。下一T-111。

## 2026-11-12 — T-111 独立验收与采用对账

- identity/session、阶段、最终与恢复验收统一记录验收前后manifest、冻结contractHash及变化文件；验收器改动业务文件时拒绝pass。
- 严格identity在执行前要求主机返回绑定实际invocationId的observation/provider/account/model证明，缺少证明时writer=0；离线fake adapter通过显式测试身份夹具验证，没有放宽生产策略。
- delivery绑定成果hash、manifestHash、contractHash与contractRevision；最终验收期间checkpoint漂移不签发，UI采用确认同时校验三项绑定。
- adoption在源写入前持久化requestId、交付/manifest/修订和租约意图。代码审查又发现两个未覆盖窗口：目标已adopted且writer未释放，以及writer已释放但父租约未关闭；均先补RED后让legacy adoption对账接受“无writer或绑定unknown writer”，且仍要求原请求、hash和workspace证明。
- waiting中的adoption intent会阻止edit/plan/stop等改写，避免清掉原对账链；只允许原请求继续采用。
- 定向143/143通过；最终npm test 676/676通过，0失败/取消/跳过，97.348秒。证据docs/reviews/2026-11-12-independent-verification-validation.md。
- 未调用真实模型、未修改/启用Hermes配置、未做真实OS崩溃或Windows重启；真实适配器严格身份接线和原会话闭环仍待T-114，下一T-112。

## 2026-11-12 — T-112 完整调用链

- 新增原生回合、派发、Agent执行、独立验收和成果采用五层只读视图；各层状态直接使用结构字段，执行成功不会自动显示验收通过，验收通过也不会自动显示已采用。
- 新增 `/api/call-chain/:id` 与 `/api/capabilities`；工作列表、会话、详情、停止、恢复和补充响应均携带调用链。普通聊天不伪批次，查询失败显示 unavailable，公开批次不暴露 owner、requestKey、inputHash 和完整 contract。
- 页面显示批次、任务、原生调用/会话 ID、进程退出、结果、manifest、采用请求和证据引用；支持窄屏、低高度、键盘可达结构和旧 sequence 拒绝。
- identity增加协议、应用版本、构建、工作台根目录与启动实例；页面、Windows启动器和CLI在身份变化时拒绝复用或写入，旧页面明确要求刷新。
- 代码审查发现身份核验返回前存在短暂提交窗口，先补失败回归，再将初始状态改为未核验，校验成功后才开放写操作；所有既有浏览器夹具显式区分已核验测试态。
- 最终npm test 694/694通过，0失败/取消/跳过，100.006秒；定向UI、Chat Workspace、Uploads UI和Discovery HTTP均通过。证据docs/reviews/2026-11-12-call-chain-validation.md。
- 未调用真实模型、未启用Hermes工具、未做完整WebView2交互或Windows重启；真实闭环与OS稳定性分别留T-114/T-115，下一T-113。

## 2026-11-12 — T-113 本地综合验收

- 调用链状态改为全批次聚合，旧显式`pass`/`adopted`不能覆盖后续失败或`not_recorded`；查询层`getControllerView()`只物化最新最多100批和约1.2MB视图，全部历史仍参与总体状态计算，并返回快照。
- 服务缓存仅在存在派发摘要时启用，签名包含job、最后事件、派发sequence和四层聚合摘要；旧`listByController()` fallback每次重建，防止批次内部变化被陈旧缓存掩盖。
- 100次合成故障循环验证同requestId单次执行、重复读取不重派、未知执行门禁和验收状态边界；损坏manifest、备份失败与停止清理恢复保持失败关闭。
- 100批历史无模型HTTP P95为jobs 17.578ms、call-chain 16.757ms、capabilities 14.808ms，响应小于2MB；真实Chrome 156的100事件到下一帧P95为17.9ms，最大18.7ms。
- Node 20.3.0、20.4.0、20.11.0均未通过当时测试基线；`engines`收紧为`>=20.19.5`，该版本最终705/705通过，0失败/取消/跳过，111.553秒。Python协议11/11和15/15通过。
- 迁移仅备份元数据，损坏记录失败关闭；本版不提供自动回退，回退须人工审查且冲突必须拒绝覆盖。多轮独立复审发现的旧状态误升、缺失/未知adoption、缓存门禁和未识别状态fail-open均已修复并形成回归，最终无剩余Critical/Important。
- T-113证据docs/reviews/2026-11-12-local-acceptance-validation.md。未调用真实模型、未启用Hermes工具、未做WebView2或Windows重启；HC-11和完整环境退出条件仍归T-114/T-115。

## 2026-11-12 — T-114 插件安装阶段

- 用户明确授权安装后，将仓库 `tools/hermes-agis-plugin` 的 `__init__.py` 和 `plugin.yaml` 安装到现有默认 Hermes profile 的 `plugins/agis-dispatch`，并把 `agis-dispatch` 仅追加到 `plugins.enabled`；安装前 `config.yaml` 已备份。
- 文件复制后逐个核对 SHA-256。Hermes 自带 Python 的插件管理器强制发现后返回 `agis-dispatch: enabled=true, tools=5, error=null`；`agis_capabilities`、`agis_dispatch`、`agis_status`、`agis_wait`、`agis_cancel` 均注册在独立 `agis` toolset。
- 对本机已运行的 Gateway 执行 no-model `reload-plugins`，激活摘要把 5 个工具列为 next-session deferred；随后创建不带 prompt 的验证会话，其 `enabled_toolsets` 已包含 `agis`，证明新会话可继承工具定义。未把新验证会话冒充为原业务会话。
- 当前没有签发真实 admission 对应的 `connection.json`，AGIS 正式启动入口也未创建 dispatch service/authority resolver；工具 handler 仍会失败关闭。没有提交 prompt、调用模型、执行 Agent 或声称 HC-11 通过。
- 证据：docs/reviews/2026-11-12-agis-plugin-install-validation.md。下一步接生产 binding，之后需要用户针对模型预算、测试目录和执行/验收身份作真实闭环授权。

## 2026-11-12 — T-114 生产绑定与逐次授权校验

- `startServer` 在真实监听端口确定后创建生产 dispatch runtime，把 dispatch service、native bindings、host 和 admission 专用 `connection.json` 串到同一条启动链路；服务关闭时统一撤销并清理。
- 原生 job 从真实回调冻结 `sessionId/taskId/sessionKey/workspaceRoot/profile`，在父租约和 AbortSignal 身份下预置 binding；admission 回执到达后再 provisioning。成功、失败、中断、取消和停止路径都会撤销 host 与连接。
- 新增 authority verifier：每次工具请求都重新 inspect 当前 Gateway admission，核对原 job、会话来源、目录、profile、instance、epoch 和 execution generation；模型自报、终态 job、来源漂移和旧缓存均失败关闭。
- 修复 Windows 目录大小写、父租约/AbortSignal 在 `structuredClone` 中丢身份，以及连接文件删除失败时内存 binding 未撤销的问题。
- 原生/分发定向回归 87/87 通过；完整 `npm test` 715/715 通过，0 失败/取消/跳过，70.230 秒。
- 对真实本机 Gateway 执行 no-model 探测：instance `7d317a59df324a02aeb3db0cb0c0d8f0`，profile `default`，`enabled_toolsets` 含 `agis`，`yolo=false`，未覆盖模型或工具，`prompt_submitted=false`。
- 默认 `nativeAuthorizationForJob` 的 `allowedAdapters` 仍为空，真实派发必须由明确授权策略提供可用 adapter、目录、预算和验收范围。本轮没有调用真实模型、执行 Agent 或独立验收 Agent，HC-11 保持 OPEN。
- 证据：docs/reviews/2026-11-12-native-dispatch-host-validation.md。

## 2026-11-12 — T-114 授权文件与独立验收闭环

- 新增 `src/native-authorization-policy.mjs`：默认读取工作台 `.agis/native-dispatch-authorization.json`，也可由 `AGIS_NATIVE_AUTHORIZATION_FILE` 指定绝对路径；默认缺失保持空授权，显式缺失启动失败。策略严格校验、冻结并生成稳定 SHA-256，每个父工作取得独立克隆。
- `execute` 任务增加主机执行前后manifest和路径边界检查；`verify` 任务使用独立只读提示词，必须引用来源manifest、保持成果不变并返回可解析 verdict。验收器改文件、无verdict、执行失败或后续成果漂移都不能签发通过。
- 批次新增结构化`verificationStatus`、`verification`和`evidenceRef`；调用链视图与页面显示任务manifest、前后hash、完整性和变化文件。
- 新增行为先取得4项预期RED，修复后定向回归45/45；派发、授权、生产server、原生提示词与调用链联合定向72/72通过。
- 首次完整回归为722/723，唯一失败是本次未修改的settings URL指纹用例；该用例单独连续5轮通过，第二次完整回归723/723通过，0失败/取消/跳过，61.212秒。单次波动已保留在审查报告中。
- 本阶段没有调用真实模型或真实Agent，HC-11仍未完成。用户已选择`codex`执行、`claude`独立验收；下一步提交推送本阶段后，用最小工作区完成原Hermes会话真实工具闭环。

## 2026-11-12 — T-114 接续离线复核

- 当前聊天用户要求继续。先发现聊天目录是旧快照，随后核对实际开发工作区codex/hermes-dispatch、HEAD 9eaca79及原中断聊天；没有重复实施T-102至T-113。
- 保留两项已有未提交修改：Codex调用的两个exclude-temp配置参数及对应测试。本轮没有更改产品源码。
- 读取原两批真实失败：9bb83730-c899-4667-b70f-663b74149157、36e09a43-42a8-4aa6-bfcd-699094f3a330；t1均task_budget_exhausted、Claude因dependency_failed未启动，两个原账本callsUsed均2。没有把原生主回合终态提升为独立验收通过。
- 实际bundled CLI为0.167.0-alpha.4.1，非PATH npm 0.167.2。无模型stdio app-server仅initialize/config/read/command/exec，不创建聊天或回合，证实两个参数生效且可写固定标记；基线同样通过，不能据此声称原split-roots/apply_patch故障已修复。
- 本轮定向23/23、完整npm test 724/724通过，0失败/取消/跳过，Node v24.19.0，72.4255275秒；Python、真实模型与Agent、完整桌面和Windows重启未执行。
- HC-11保持OPEN。未重置旧预算，真实新一轮需明确新增最多2次调用：codex执行1、claude验收1，范围仍hello.txt。未新增模型调用，未提交、推送、改Hermes配置或重启Gateway。
- 证据：docs/reviews/2026-11-12-hc11-continuation-validation.md；无模型探针及完整日志位于.agis/hermes-dispatch-continuation-20261112/。
## 2026-11-12 — T-114 / HC-11 r3 明确授权真实测试

- 用户批准新一轮Codex执行1次、Claude验收1次，各最多180000ms，仅hello.txt。冻结新契约、规则正文与两个字节hash、授权、独立host/workspace；不改旧两批失败账本。
- 使用实施worktree HEAD 9eaca79及已有未提交exclude参数，真实生产CLI监听本机5201，附着现有Gateway/default profile；无fake executor、权限提升、模型/profile覆盖或Gateway重启。
- job b82cfaa0-a997-4b8f-8858-ca3d7682accc，batch 1bf2a7ef-4c1b-49c4-bb17-edc3f5cf1030：一次dispatch、两次wait；Codex PID25052约62.5秒业务failed、进程exit0，Claude dependency_failed未启动。实际Codex1次、Claude0次，账本按两任务预留callsUsed=2；未再次派发或退回重试。
- 原生Codex rollout直接证明两个exclude均true，但exec_command仍返回unelevated restricted-token sandbox不能enforce split writable root sets。候选参数不足，具体触发根规则尚未定位，不宣称升级或更换模式可修复。
- hello.txt不存在，工作区为空，完整前后manifest相同、changedFiles=[]。原Hermes同会话明确回传失败，原admission只读inspect为terminal/completed；原生回合正常完成不提升验收状态。
- 核实5201停止、直接Codex PID退出、短期connection.json撤销；treeExitConfirmed=false保留。8个冻结关键源码hash未漂移，本轮不重复724项离线产品套件，未执行完整桌面/OS恢复。
- 独立只读复核与主Agent原始证据复核一致，可登记真实失败回传完成；HC-11、T-114与依赖的T-115仍未完成。未新增调用、改原生配置、提交或推送。
- 证据docs/reviews/2026-11-12-hc11-real-r3-validation.md；原聊天工作区.agis/hc11-authorized-20261112-r3为运行证据，开发工作区同名目录为归档副本。下一步仅无模型对齐完整权限策略，不能据当前证据重复付费试错。

## 2026-11-12 — GitHub 交接检查点

- 用户明确要求每次交接上传 GitHub，防止额度中断丢失上下文；将频率、内容和远端核对要求写入 AGENTS.md。
- 新增根 HANDOFF 入口与日期快照，索引现行规则、状态、TODO、日志及 r3 真实失败证据；T-114/HC-11 继续 OPEN。
- 本次只发布文档与明确标注不足的候选补丁，不直接暂存两处源文件；新克隆可按补丁恢复，本机已应用且不应重复。代码基线 9eaca790078ea70cc2fcbefdcf10c3829d87c902。
- 不调用模型、不改原生权限或 profile、不合并默认分支、不部署；发布后核对远端分支提交。


## 2026-11-12 — T-114 规范执行cwd修复

- 用户要求继续，从最新交接恢复，先冻结无模型诊断，再为已定位缺陷建立局部修复契约；无新增真实模型调用。
- actual CLI、同物理目录和同命令，三种策略lowercase全部split-roots拒绝，native真实拼写全部退出0，再次lowercase仍失败。目录stat身份相同，业务工作区保持空。
- 定位host/bindings比较键下写经普通realpathSync进入task.cwd/prompt。仅dispatch-contract新root改用fs.realpathSync.native；旧owner、bindings、契约和预算不变。
- Windows真实目录测试先RED，再GREEN；定向55/55、完整725/725通过，92.8099894s。修正prepareDispatch产出cwd经actual CLI三组无模型请求均通过。独立cwd_fix_review只读审查无阻断。
- HC-11/T-114不打完成钩：原r3保留失败、未重跑真实两Agent；Claude、成果采用、桌面与OS仍待核验。
- 本次仅交接发布；两个源文件和测试改动作为2026-11-12-codex-cwd-fix.patch保存，连同此前候选参数补丁可恢复本机四个未提交改动。更新HANDOFF/状态/TODO/日志，按用户授权推送开发分支。


## 2026-11-12 — HC-11 r4

用户批准新2项调用；审批额度失败未启动，随后沿原路径恢复。一次真实派发，Codex1次、Claude0次；规范cwd已生效，命令启动成功，但.NET写法受限而业务失败，原文件不存在。独立诊断目录标准Set-Content无模型写入12字节通过。没有扩权、修改profile或追加模型调用。HC-11保持OPEN，交接docs/handoffs/2026-11-12-hc11-r4.md。

## 2026-11-12 — 下一阶段实施计划

根据 r4 回执、验收设计及原生派发代码编写[实施计划](docs/superpowers/plans/2026-11-12-hc11-next-steps.md)，明确用户可见结果、离线验证、真实验收证据和 T-115 顺序。T-114 / HC-11 保持 OPEN。本阶段仅更新计划与交接，未调用真实 Agent 或启动服务。

## 2026-11-12 — 计划实施、r5与verdict保留修复

Windows Codex执行说明经RED/GREEN验证，57/57及726/726通过。用户要求按计划开始，单次派发Codex1次、Claude1次，各180秒，仅hello.txt。文件精确12字节，验收期无变化，Claude原始响应pass；AGIS因makeResult归一化丢弃verdict/reason记录failed，Hermes同一发起会话回传失败。

保留旧批次，新增默认入口5项回归复现后修复executeAll，只给成功verify任务保留合法结论和字符串reason。相关93/93、完整731/731通过，原始响应无模型回放通过，独立审查无阻断。服务停止，账本封存，未追加真实调用。源/测试改动以两份新增恢复补丁发布，交接见[本轮快照](docs/handoffs/2026-11-12-hc11-r5.md)。

## 2026-11-12 — 复用真实回执完成修复交付检查

用户指出反复试跑与确认带来打断。复用r5实际产物及回执，经默认派发服务、原生适配器、执行器归一化、主机manifest、原生工具API处理函数和JSON返回得到pass，重开持久化存储后结果及evidenceRef一致，调用链视图显示pass。新增模型调用0，原r5状态文件SHA256保持不变。产品代码未改动，沿用此前731项测试证据。

已交付本轮修复，HC-11保持OPEN。剩余真实成功回执并入下一项已授权的实际任务采集，范围与预算在该任务开始时冻结，既有样例和旧账本保留。见[交付记录](docs/handoffs/2026-11-12-hc11-delivery.md)。

## 2026-11-13 — 派发设置真实任务与验收fail封存

- 用户确认两步计划后实施：主机侧按工作区派发设置（store/API/提交时快照/job级授权）先落地，clone定向22/22、开发树完整738/738通过（基线731+新增7）。
- 服务从clone代码以host为工作台根目录启动（5204端口）；preflight确认Gateway就绪、无残留connection.json。
- 真实链路：Hermes取得legacy授权→派批次ec0507f7→Codex实现succeeded（仅4个授权UI文件）→Claude验收verdict=fail——node --test被其权限门控拦截，无独立测试证据；静态核对无缺陷，按“证据不足判fail”如实返回并完整落账。
- 主机侧复核4个测试文件27/27通过；执行者自称29/29，按复核计数登记差异。UI改动抽查无越界。
- 失败判定完整落账验证了r5归一化修复；HC-11仍OPEN。服务停止、connection.json/陈旧锁/空.tmp-tests清理，cleanup-proof封存。
- 自动审批曾拦截提交（理由：项目规则“未获明确要求不提交或推送”）；用户随后明确批准，本轮改动连同文档提交推送。详见docs/handoffs/2026-11-13-dispatch-settings.md。

## 2026-11-15 — T-115浏览器保存与隔离验收

- 未改产品代码；独立host真实Chrome→HTTP→磁盘验证空授权保存、刷新保留、工作区隔离、两页版本冲突拒绝，落盘revision=2/maxCalls=2、Agent/路径为空；项目文件与jobs均0。
- WebView2可读取真实控件，截图通道失败；系统选择器有真实进程但无可操作窗口，未计通过。自动审批拒绝启用codex/docs后，仅继续空授权检查。
- 0模型调用，未重跑既有测试；服务/客户端/选择器停止，5206无监听，旧新host陈旧锁核对PID后清理。保留主工作目录其他工作改动。
- T-115仍OPEN，5次真实任务须明确新范围/预算，Windows重启须约定窗口；按已有授权提交推送本轮交接。详见docs/handoffs/2026-11-15-t115-browser-checkpoint.md。



## 2026-11-15 — T-115真实任务批次接力

用户确认五份隔离文档由Codex执行、Claude只读验收，10次/每次5分钟/累计50分钟，0自动重试；代码基线7f52c59。当前pass并原会话成功结束2/5，主机账本{"calls": 8, "activeMs": 1073293, "reservedMs": 600000}；独立5207 host仍运行，接手先检查原job，禁止重发。产物未采用、未写回开发树；T-115其他桌面/OS项目仍OPEN。见docs/handoffs/2026-11-15-t115-real-sequence.md。
