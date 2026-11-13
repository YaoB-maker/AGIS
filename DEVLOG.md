# AGIS 开发日志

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

## 2026-11-13 — Codex — T-201 客户端接入计划

- 用户明确新增要求：未来Agent由客户端添加，并自动检测接口；要求先编写实施计划及上传GitHub，未要求产品实现。
- 已核对各现有adapter、必要安装元数据和官方协议资料；来源及本机版本存接口调研报告。TRAE/WorkBuddy旧“不存在接口”描述需要更正，Magpie当前是模型通道。
- 新设计采用连接档案数据化、无模型探测、ACP优先/原生补齐、逐项能力证据；同协议新增不改后端为明确验收。A2A和WorkBuddy完整执行后续扩展，首版只发现分类。
- 旧TODO原样归档到docs/archive/2026-11-12-hermes-dispatch-todo.md，T-001/T-101文档完成事实保留；新T-201至219，映射在当前计划，不重写旧运行或验收结论。
- 文档任务不适用TDD；将进行内容/一致性、独立只读审查、接力/链接/格式及远端内容核对。未运行产品测试或真实模型。
- Git CLI网络读取遇Windows schannel SEC_E_NO_CREDENTIALS；本地新分支创建因.git只读失败。GitHub连接器已能读取原基线，文档将通过连接器发布独立分支；本地分支和原远端快照保持。
- 规则hash、范围及发布验收已保存.agis/agent-connections-plan-20261113/scope.json，不含凭证。当前文档待审查，尚未上传。

## 2026-11-13 — Codex — T-201 文档复核

- 独立审查review_connection_plan提出子任务回应入口、probe取消API、角色授权持久字段三项问题；已补齐设计、各任务接口/测试与根TODO，定向复核确认文档层关闭，无剩余实质缺口。
- 明确allowedRoles默认空、与能力和工作契约取交集；用户权限回应绑定实际子调用；检测取消须确认进程结束才释放资源，旧结果不覆盖新修订。
- 接力检查21任务结构通过；本地文档检查9文件、24相对链接、16CN、19新任务通过，旧TODO与22339dd归档一致；git diff --check退出0，仅换行提示。
- 未运行产品测试、真实协议握手/模型或桌面验证。当前文档REVIEWED，GitHub发布仍待执行，不将其记为已完成。

## 2026-11-13 — Codex — T-201 GitHub发布

- 已按用户明确要求通过GitHub连接器发布独立分支codex/agent-connections-plan-20261113，首发39b9e23b0d6655d37966236bd2f65b82f85d00f3，父提交22339dd；9份文件均为计划、依据、审查和接力文档。
- 首发逐份fetch_file核对9/9内容与本地精确一致；本条及根任务/状态/审查记录随后补记发布事实。最终核对记录保存在.agis/agent-connections-plan-20261113/publication.json。
- T-201仅文档REVIEWED；T-202至219全部未执行。未改产品源码、未安装/改原生配置、未调用真实模型、未部署或合并默认分支。本地.git只读，文档未创建本地提交；后续产品实施另建隔离工作区。

## 2026-11-13 — Codex — 本地逐项实施授权

- 用户追加要求：之后做本地todolist，先不传云端，按列表实施，完成一项勾掉一项。沿用根TODO作为唯一状态源，不复制清单；从T-202开始，后续代码和进度不推送。
- 前一计划发布已收尾：fa695b024977b547897cb0d2e614c692457316eb，9/9文档远端精确一致；该发布发生在本地实施阶段之前。
- Ruling: 受管worktree已创建但写入被当前沙箱拒绝，且工具拒绝归档当前primary checkout；原checkout在允许写入范围，按using-git-worktrees回退规则显式在原目录实施，不修改Git历史/上传。所有命令明确workdir，暂不使用不可写worktree。
- 规则hash、范围和验收记录在.agis/agent-connections-implementation-20261113/scope.json；仅本地保存，无凭证。
- 初次npm test在沙箱启动测试子进程时spawn EPERM，尚无业务测试结论；已在允许本地子进程的执行环境重跑基线。T-202同时核验原生工具/协议/身份来源，不调用模型。

## 2026-11-13 — Codex — T-202完成 / T-203开始

- 用户说明PDF请求为误发，继续AGIS；未读取PDF。环境更新后受管worktree已具写权限，恢复在agent-connections-local隔离工作树实施；只接回本轮文档及固定日期测试修复，不复制凭证或原运行状态。
- 基线首次530/531：旧排序测试SOON日期过期。固定测试helper参考时间后针对11/11、全量531/531通过（71.4秒）；生产model-routing无改动。
- T-202报告列实际程序/版本/hash和schema、Claude权限回应缺失、Hermes gui/ACP工具与权限差异。独立文档复核REVIEWED；原生插件可追加工具但缺公共可信admission，真实写调用保持闸门，不伪装接入。
- T-203先写9条存储/授权/导入/并发/损坏保护测试，首次因目标模块不存在RED；随后开始最小实现。后续进度仅本地。

## 2026-11-13 — Codex — T-203完成、T-204进行中

- T-203独立只读审查发现3项问题，均补失败回归后修复；针对14/14，完整543/543通过（52.4秒）。共享writeJson仅扩展原异常清理范围，不改数据格式或正常写入行为。T-203已勾选，证据见连接存储验证记录。
- Ruling: schema v1校验/原件保留在T-203，实际旧schema转换、迁移日志与崩溃锁恢复集中到T-214，避免重复实现；本项不宣称这些恢复能力已完成。
- T-204静态发现先RED再GREEN，3/3通过；保留多个安装版本、去重和缺失路径处理，扫描不执行候选。协议探测、取消与缓存尚未完成，整项不勾选。所有改动仅本地，无提交、推送或模型调用。

## 2026-11-13 — 当前实现快照上传授权

- 用户最新明确要求“上传云端”，授权本次将当前代码、测试、文档和TODO发布到GitHub独立分支codex/agent-connections-implementation-20261113；替代此前仅本地要求中关于本次上传的限制。
- 当前快照T-203完整回归543/543，随后新增静态发现专项3/3；T-204仍进行中，不声称全部探测或产品验收完成。上传不包含.agis、runs、凭证或本机schema产物，不合并默认分支。

## 2026-11-13 — 10Router分析、T-204完成

- 拆解已安装10Router 1.7.1的桌面壳、本地服务、协议/流量适配、探测、存储、凭证、记录与更新流程；结论见docs/reviews/2026-11-13-10router-runtime-analysis.md。只采用运行时分层和边界原则，不采用全局MITM或集中接管登录态。
- T-204先以缺失probe.mjs形成RED，随后实现有界stdio/HTTP元数据探测、持久取消、进程树复核、结构化证据与指纹缓存。Windows taskkill等待期间定时器仍可执行的问题以直接终止子进程加整树复核关闭。
- HTTP探测拒绝重定向；最终报告持久化实际结果；排队取消不启动；程序文件变化即时使缓存失效。
- T-204专项21/21、扩展探测边界9/9、完整回归553/553通过。真实协议会话、客户端入口、真实Agent任务与桌面恢复仍未验证。

## 2026-11-13 — T-204独立审查修复、T-205 ACP驱动完成

- 独立审查将T-204退回：任意launch.args可执行安装或业务参数、探测继承完整环境、任意protocol字符串或非零退出可冒充握手、HTTP先整包读取、无活动探测伪造取消确认、Windows detached后代逃逸、计划未先校验契约和缓存身份未核对。
- T-204逐项补失败回归并修复：探测只接受白名单启动元数据与系统环境；结构化握手绑定允许的协议和成功退出；HTTP流式限额；网络失败稳定原因；取消意图单次消费；报告身份校验；进程树取消增加detached后代证据。
- Windows进程树清理改为单次PowerShell事务：先冻结根与完整后代PID，再终止并复核同一快照。完整回归中旧的三阶段启动使超时取消达到4093ms并越过4000ms保护线；修复后定向超时约1.45秒，后代仍未存活。
- T-205实现ACP stdio initialize、session/new、session/prompt、session/update、session/request_permission与session/cancel映射。同一驱动运行两个未知品牌fake Agent；权限回应绑定原生request ID、prompt ID和generation；取消只返回ACK，进程异常退出产生interrupted/process_exited。
- 验证：发现与探测19/19、进程取消12/12、ACP 7/7；最终完整npm test 570/570，0失败/取消/跳过，54182ms。仅证明本地fake Agent与组件行为，不证明真实ACP Agent、Codex/Claude原生入口、客户端或桌面闭环。
- T-204、T-205已在TODO勾选；下一实施入口为T-206 Codex app-server原生驱动。本轮未调用真实模型、未安装Agent、未修改原生配置，未合并默认分支。

## 2026-11-13 — T-206 Codex app-server原生驱动完成

- 新增Codex app-server驱动及本地fake进程，先以12项协议测试覆盖原生线程/回合、消息增量、命令/文件/权限审批、原生resolved、严格终态、事件游标、UTF-8与帧限额。
- 协议只发送app-server原生JSONL，不附加`jsonrpc`；`initialize`成功后才发`initialized`。`thread/start`只传`cwd`，`thread/resume`只传`threadId`与`cwd`，`turn/start`只传`threadId`与`input`，不覆盖原生model/provider/sandbox/approval配置。
- 三类审批绑定原生request ID、promptId、generation和thread/turn；权限回应必须是被请求权限的子集。取消请求的ACK只表示请求已送达，只有原生`turn/completed(status=interrupted)`才确认停止。
- 实现审查发现初始化RPC超时曾错误传给`spawnManaged`进程生命周期，可能导致握手成功后长任务仍被终止；已拆分手握超时与进程生命周期，并补长任务回归。
- 验证：Codex app-server协议12/12、进程取消联合12/12；完整`npm test`582/582，0失败/取消/跳过，约57.5秒。测试运行于允许本地子进程的环境；未调用真实Codex模型、未创建真实原生thread、未修改原生配置。
- T-206已在TODO勾选；下一实施入口为T-207 Claude结构化CLI与明确能力降级。本轮不合并默认分支。

## 2026-11-13 — T-207 Claude结构化CLI驱动完成

- 新增Claude一次性CLI驱动和本地fake CLI，先以缺失驱动形成RED，再覆盖stream事件、最终result、原生session ID、续聊、工具事件、usage、权限拒绝、取消与能力降级。
- CLI固定使用公开`-p --output-format stream-json --verbose --include-partial-messages`；续聊只传`--resume`。连接描述不能覆盖permission、model、settings、tools、MCP或system prompt。
- `result`只决定候选结果，最终终态必须结合真实进程退出。退出0的失败result为failed，成功result不能掩盖非零退出，缺result和异常退出分别unknown/interrupted。
- 纯CLI没有已验证的逐次审批回应和运行中查询，`respond`明确`capability_missing`，运行中`reconcile`保留unknown；不把权限拒绝、停止请求或自然语言完成当成成功。
- 旧Claude适配器移除默认`bypassPermissions`，显式permissionMode及已有`AGIS_PERMISSION_MODE`仍兼容。
- 验证：Claude专项12/12、Claude/Codex/进程取消联合36/36；完整`npm test`594/594，0失败/取消/跳过，约72秒。仅本地fake CLI，不含真实Claude账户、模型或权限交互。
- T-207已在TODO勾选；下一实施入口为T-208动态Agent目录、资格和冻结快照。

## 2026-11-13 — T-208动态目录、资格与冻结快照完成

- 新增连接目录、协议驱动注册表和冻结快照；目录只暴露公开能力、allowedRoles、证据状态与协议，不返回原始启动路径、参数、环境或凭证引用。同协议两个未知品牌均由连接数据出现，不增加品牌分支。
- 资格取用户授权、能力证据与工作角色交集。具备能力但未授权仍拒绝；模型网关和工具服务不能获得执行角色；严格身份未知时writer被拒绝，别名共享同一身份不能充当独立验收。
- 快照固定connectionId、revision、allowedRoles、Driver/协议版本、原始连接契约、身份来源和启动指纹；后续编辑/禁用/删除不改变活动快照。禁用/删除和修订冲突阻止新派发，旧快照可继续读取。
- 旧adapterId只经显式迁移别名映射，重复/冲突别名明确失败并保留墓碑状态。`codex-exec-json`为受限兼容profile，不进入首版执行驱动目录。
- TDD暴露并修复：跨store即时刷新、能力对象证据等级被降级、未知driver伪造协议、快照缺少Driver所需契约、重复旧别名静默取首个、Driver生命周期不完整仍被解析。
- 验证：T-208目录/资格/快照与路由39/39；连接/发现/探测30/30；三个本地fake驱动31/31；接力与任务计划11/11；完整`npm test`615/615，0失败/取消/跳过，约65秒。证据见`docs/reviews/2026-11-13-agent-registry.md`。
- T-208已在TODO勾选；下一实施入口为T-209可信连接管理与探测API。未调用真实Agent模型、未修改原生配置、未验证客户端/桌面闭环，未合并默认分支。

## 2026-11-13 — T-209可信连接管理与探测API完成

- 新增连接 CRUD、保存前无模型探测、探测查询/取消、本机静态发现及统一请求守卫。CRUD 使用 `expectedRevision`，删除保留墓碑；公开视图隐藏凭证引用和环境引用值，内部记录保留主机启动所需引用。
- 探测计划只执行版本与帮助元数据步骤，不发 prompt、tools/call、sampling 或安装请求。活动同描述请求复用 `probeId`，环境引用变化生成新指纹；取消绑定 probeId、owner 和描述，重复取消返回原回执。
- 请求守卫在路由、存储写入和进程启动前检查回环 Host、同源 Origin、`Sec-Fetch-Site`、请求体上限、JSON Content-Type 与敏感 URL 参数；非法请求不写存储也不启动进程。
- 新增“进程释放未确认”直接回归：取消请求即使已受理，只要 `processReleased !== true`，终态必须为 `unknown`，原因 `process_release_unconfirmed`，回执不得标为成功。
- 验证：连接、探测和 HTTP 联合回归 35/35；完整 `npm test` 625/625，0 失败/取消/跳过，72.3 秒。仅证明本地组件、HTTP 和 fake Agent 行为；未调用真实 Agent 模型、未验证客户端 UI 或 WebView2 闭环。
- T-209 已在 TODO 勾选；下一实施入口为 T-210 客户端添加、检测和管理闭环。本轮未安装 Agent、未修改原生配置、未合并默认分支。

## 2026-11-13 — T-210 客户端添加、检测和管理闭环完成

- 新增客户端 Agent 管理入口，支持本机发现、手动路径、HTTP URL 和声明式 JSON 导入；候选可探测、保存、编辑、重新检测、禁用、删除并读取确认。连接列表与目录在服务不重启时即时刷新，重启后仍从持久连接档案恢复。
- 保存前必须同时提交 `probeId` 和 `descriptorFingerprint`；探测后修改名称、角色或启动描述会清空旧证据并要求重新检测。已有连接重新探测时，客户端省略凭证引用，API 从 store 合并原 `envRefs`，使探测与保存指纹保持一致。
- 管理弹窗改为内部滚动，保留独立管理区；窄屏和低高度下管理内容不挤压旧执行器列表，键盘焦点可到达关键操作。
- TDD 暴露并修复：新版 Chromium `v` 正则模式不接受未转义连字符；授权方式对象曾渲染为 `[object Object]`；`attachProbeEvidence()` 参数遮蔽函数名；重新探测漏合并既有环境引用；修改连接后仍可误用旧探测；弹窗内部滚动区域缺失。
- 验证：客户端、连接和 HTTP 联合回归 `51/51`；完整 `npm test` `642/642`，0 失败/取消/跳过，约 72 秒。真实 Chromium 完成新增、探测、保存、关闭重开读取、无重启新增第二个同协议 Agent、控制台 0 错误、375×600 键盘与溢出检查。真实 WebView2 使用 Runtime `157.0.4341.46` 完成新增、探测、保存、滚动和授权显示检查，官方 smoke 验证窗口、托盘、关闭隐藏与恢复。
- 证据见 `docs/reviews/2026-11-13-agent-connections-ui.md`。本轮使用本地 fake Agent，不是真实 Claude/Codex 模型业务调用；未安装 Agent、未修改原生配置、未合并默认分支。
- T-210 已在 TODO 勾选；下一实施入口为 T-211 动态连接无模型派发与持久回执。

## 2026-11-13 — T-211 动态连接无模型派发与持久回执完成

- 新增派发契约、持久存储和执行器。调用方只传任务目标、角色、connectionId/revision、路径、验收、依赖与预算；cwd 由主机补齐，`launch`、`adapterId`、`sessionId`、`model` 等启动字段在启动前拒绝。连接经 T-208 冻结后，主机先持久化批次、快照、预算预留和 attempt，再解析指定 Driver。
- 回执把 `accepted` 与最终 `succeeded/failed/execution_unknown/cancelled` 分开。同一 owner/requestId 同内容复用原回执，不同内容冲突；事件 cursor 单调保存。重启时，已持久化 attempt 的任务转 `execution_unknown` 并保守计入预算，不重复调用业务 Agent；尚未启动的 queued 批次可恢复一次。
- ACP 权限未决进入 `waiting_user`，持久化原生 session/turn、promptId 与 generation。回应只接受当前 attempt、有效代次和匹配绑定，主机补齐原生 ID；回应意图先落盘再调用 Driver，同 responseId 同内容复用、不同内容冲突。权限回应后等待原回合完成，并关闭句柄。
- TDD 暴露并修复：权限 `user_request` 被轮询与终态读取重复持久化；最终回归断言每个事件恰好一条。Windows 临时目录清理加入有界重试，fake ACP 子进程释放后不再阻塞清理。
- 验证：派发契约、派发和 ACP 联合 `26/26`；最终完整 `npm test` `652/652`，0 失败、取消、跳过，约 64 秒。仅证明本地 fake Agent、组件与重启快照行为；未调用真实 Agent 模型，未安装 Agent，未修改原生配置。
- 仍保留边界：`waiting_user` 后 continuation 由 ACP 请求超时约束，尚无独立任务级 deadline；T-212 必须覆盖父停止传播、等待后的累计预算、跨入口项目写租约和未知执行不解锁。真实 ACP 账户、权限和业务成果归 T-218。
- T-211 已在 TODO 勾选；下一实施入口为 T-212 父子调度、停止、写租约和累计预算。本轮不合并默认分支。
