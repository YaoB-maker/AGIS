# Hermes 原生 AGIS 工具接入

T-108 至 T-114，2026-11-12。仓库包含原生插件、生产 dispatch runtime、主机 binding、逐次 authority verifier、显式授权策略、任务 manifest 和独立验收状态。`agis-dispatch` 已安装并启用到现有默认 Hermes profile；插件管理器确认注册 5 个工具，刷新 Gateway 后新建会话的 `enabled_toolsets` 包含 `agis`。生产启动入口已把 dispatch service、bindings、host 与真实监听端口接起来，admission 专用 `connection.json` 只在父工作打开期间存在。没有显式授权文件时 `allowedAdapters` 仍为空，派发失败关闭；工具加载、测试接线和 no-model 探测都不等于 HC-11 真实闭环。

## 用户怎样调用

Hermes 会根据自然语言选择工具，用户不需要填写 session、admission、cwd、lease 或 tool token。安装刷新后应新开一个 Hermes 会话；旧会话不保证热继承新增工具。真实连接完成后，可以使用下面的请求：

```text
先调用 agis_capabilities，只列当前授权范围内的 Agent 和执行约束，不要派发。

然后调用 agis_dispatch，在同一批次安排两个依赖任务：
- role=execute、adapterId=codex：在测试目录创建 hello.txt，内容严格为 AGIS_HC11_OK；
- role=verify、adapterId=claude：只读检查 hello.txt，不得修改任何文件，sourceTaskIds 引用执行任务。
只允许修改 hello.txt，验收标准是文件实际存在且内容完全等于 AGIS_HC11_OK。
拿到 batchId 后用 agis_wait 等待；wait 超时只继续 agis_status 读取，不能重新 dispatch。
把两项任务状态、manifest、独立验收结论和限制返回给我；失败时不要自动换 Agent。
```

对应工具调用顺序是 `agis_capabilities → agis_dispatch → agis_wait/agis_status`；用户取消时调用 `agis_cancel`。模型不传身份或授权字段，主机从当前 Hermes 会话和已冻结 admission 绑定中补齐并校验。

新会话能看到这些工具，正式启动入口也会创建 dispatch runtime。没有父 admission 时 `connection.json` 不存在，插件会返回 `context_unbound`；父工作开始后主机先签发短期连接，再等待真实 Gateway admission 回执。默认 `nativeAuthorizationForJob` 不授权任何 adapter，所以缺少授权时 `agis_capabilities` 会反映空授权范围，`agis_dispatch` 会失败关闭。

显式授权由主机文件 `<workspace>/.agis/native-dispatch-authorization.json` 提供，也可用 `AGIS_NATIVE_AUTHORIZATION_FILE` 指向绝对路径。文件只由用户或主机创建，模型不能提交这些字段。默认文件不存在会保留空授权失败关闭；显式指定的文件缺失、是链接、schema 无效或超限则直接阻止服务启动。仓库不包含真实授权文件。

## 调用链

Hermes 使用原生 `register(ctx)` 加载 `tools/hermes-agis-plugin`，注册独立的 `agis` toolset，不覆盖已有工具。`agis_capabilities`、`agis_dispatch`、`agis_status`、`agis_wait`、`agis_cancel` 都返回普通 JSON 字符串，沿 Hermes 自己的 tool_call_id 回执返回原调用方。插件不创建 Agent、会话或新 prompt，不主动唤醒对话，也不重新规划任务。

每次 handler 从主机注入的 task_id/session_id、ctx.session_cwd()、ctx.profile_name 及 Gateway bound_session_key() 取得当前来源；空 route 直接拒绝，不读取环境变量中的兼容会话 ID 代替。模型只传任务业务参数，不能传 session、admission、cwd、凭据或父租约来提升权限。

插件先通过本机 `/api/client-session` 取得应用 token，再以应用 token 和独立工具 token POST `/api/native-tools`。只允许显式数字 loopback HTTP，禁止代理、重定向、URL 凭据与远程端点。每次调用最多一次 bootstrap 和一次业务请求；网络超时不会重发、取消子任务或自动接力。

## 主机绑定接口

`createNativeToolBindings({verifyCurrent})` 只供主机内部使用，没有 HTTP bind 入口。主机在拥有明确批准契约和原生 admission 后调用 bind(context, proof)，冻结原 context 的授权、controller、workspace 和 session/admission；保留真实父租约对象身份。生成的工具 token 不进入模型 schema、URL 或工具结果。

proof 包含 sessionId、taskId、sessionKey、workspaceRoot、profile、admissionId、gatewayInstanceId、gatewayEpoch、executionGeneration、status。`verifyCurrent` 必须从真实 Gateway 权威状态读取这些字段，不能回显模型 envelope 或用旧缓存冒充当前证明。每次工具调用同时比较插件来源与当前权威证明。instance、epoch、admission 或 generation 漂移均拒绝；terminal admission 可读取结果，不能再派发。

异步 authority 核对完成后，HTTP 入口在实际 service 调用的同一同步段执行 assertCurrent；撤销绑定不能利用微任务窗口穿过。wait 返回前再次检查撤销状态。capabilities 中授权快照保持冻结；usage 由派发服务当前持久 ledger 读取，没有实时 provider 时不返回伪造的零用量。

## 真实启用前提与生效限制

生产 `startServer` 已使用上述 factory：原生 job 回调冻结 session source，父租约和 AbortSignal 保持主机对象身份；`prepare` 只预置 pending context，真实 admission 回执通过 `provision` 生效。authority verifier 每次请求都重新 inspect 原 Gateway，比较 job、会话、task/session key、目录、profile、instance、epoch 和 generation，不接受模型自报或旧缓存。job 成功、失败、中断、取消、停止及服务关闭都会撤销 binding 和自有连接文件。

2026-11-12 的 r3 已记录原 Hermes 会话真实工具派发、Codex 真实执行调用和失败回传；Codex 原生工具因 Windows unelevated 沙箱策略拒绝启动命令，Claude 依赖阻断而未启动，因此 HC-11 仍 OPEN。详见 [r3 实测证据](reviews/2026-11-12-hc11-real-r3-validation.md)。不得把原生回合正常结束、失败回传已核验或无模型探针当作独立验收通过。

真实启用仍需由主机提供明确授权策略。仓库默认 `allowedAdapters=[]` 是安全基线，只有上层显式给出允许的 adapter、路径、预算和验收范围后，`agis_dispatch` 才可能成功。插件目录仍放入**现有 profile** 的 Hermes home/plugins/agis-dispatch，并通过已有 plugins.enabled 机制启用；连接文件只含本机 endpoint 和本次主机签发的短期 toolToken，不提交 Git、不由模型填写，admission 结束后立即删除。

## 执行目录的 Windows 大小写

新派发契约使用文件系统 native 真实路径作为 task.cwd，同时进入提示词和进程启动。身份比较键继续按既有规则匹配，避免将小写比较键直接交给原生执行器。本机Codex对小写拼写拒绝、规范拼写通过，已用无模型对照与725项回归验证；真实HC-11仍待复测。见 [验证报告](reviews/2026-11-12-codex-cwd-validation.md)。旧冻结任务不迁移或重放。

## 独立验收与 manifest

dispatch 服务在每项任务前后扫描同一工作区，并通过允许路径计算边界。普通执行任务改到路径外即失败；任务结果记录 `manifestHash`、前后 hash、完整性和变化文件。

`verify` 任务使用独立的只读提示词。主机要求其 `sourceTaskIds` 都已成功并具有冻结 manifest，验收前后 hash 必须等于来源 hash。验收器只能返回 `{"status":"ok","verdict":"pass|fail","reason":"..."}` 一类可解析结果；无 verdict、执行失败或修改任何文件都不能签 pass。批次结束时再次对账；验收通过后若成果被后续任务改变，原验收会标为失效。

验收通过时批次写入 `verificationStatus=pass` 和 `verification.evidenceRef`，证据包含 task/adapter、source tasks、manifest、前后 hash、变化文件、完整性与时间。`verificationPolicy=session` 只表示独立原生调用；CLI 未提供可信的 account/provider/model 绑定时仍要明确显示身份未验证。

Hermes 源码标注 tools/prompt 在 next session 生效。reload-plugins 的激活摘要不能证明既有会话已获得工具；必须检查目标原会话实际工具表。当前未验证热加载，不暗建替代会话或覆盖模型、profile、权限以冒称接通。已有会话是否能连续使用新增工具，是实际启用的待验证条件。

## 本地验证

`node --test tests/native-tool-bindings.test.mjs tests/hermes-plugin.test.mjs tests/dispatch.test.mjs tests/native-authorization-policy.test.mjs tests/native-dispatch.test.mjs tests/native-dispatch-host.test.mjs tests/jobs-native-dispatch.test.mjs tests/native-authority.test.mjs tests/server-native-dispatch.test.mjs` 运行主机绑定、显式授权、manifest/独立验收、生产 jobs/server 接线、逐次 authority 校验和真实 Python 客户端到本机 HTTP 的协议测试。Python fixture、Gateway authority 和 worker 是明确测试替身，不调用模型。另可运行 `python -B -I tests/hermes-plugin-fixture.py` 检查六项插件行为。

完整回归与阶段审查记录见 `docs/reviews/2026-11-12-native-tools-validation.md`、`docs/reviews/2026-11-12-native-dispatch-host-validation.md` 和 `docs/reviews/2026-11-12-native-authorization-verification.md`。文件取证和 HTTP 来源校验不等于操作系统隔离，不能限制 Hermes 在该工具之外的既有工具行为。

## T-109 结果读取

以 batchId 读取 status，或用 wait 的 after/timeoutMs 续读。resultVersion=0 表示仍活动，终态 resultVersion=1/resultId=batchId:v1 可去重；重复 requestId 或读取不会重派 worker。snapshotVersion/cursor 为单调事件序号，replayGap=true 时以本次任务快照为准，不能假定丢失事件的含义。提供 after 的 wait 可在新进度出现时提前返回；超时只返回状态。

长事件按条数与 UTF-8 字节共同保留。超长结果明确 resultTruncated 并提供持久主机记录的 resultRef，未返回的完整证据仍须由主机读取，不能用摘要预览签发验收。阶段证据见 `docs/reviews/2026-11-12-result-return-validation.md`。
