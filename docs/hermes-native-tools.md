# Hermes 原生 AGIS 工具接入

T-108，2026-11-12。仓库包含原生插件、主机绑定工厂及本地协议实现。2026-11-12 已把 `agis-dispatch` 安装并启用到现有默认 Hermes profile；插件管理器确认注册 5 个工具，刷新 Gateway 后新建会话的 `enabled_toolsets` 包含 `agis`。当前尚未接入生产 dispatch service、真实 authority resolver 或 admission 专用 `connection.json`，因此真实工具调用仍会明确失败，不能把“工具已加载”表述为“AGIS 已完成真实派发验收”。

## 用户怎样调用

Hermes 会根据自然语言选择工具，用户不需要填写 session、admission、cwd、lease 或 tool token。安装刷新后应新开一个 Hermes 会话；旧会话不保证热继承新增工具。真实连接完成后，可以使用下面的请求：

```text
先调用 agis_capabilities，只列当前授权范围内的 Agent 和执行约束，不要派发。

然后调用 agis_dispatch，把“在指定测试目录创建 hello.txt，内容为 AGIS_OK”派给 adapterId=codex。
只允许修改 hello.txt，验收标准是文件实际存在、内容完全一致。
拿到 batchId 后用 agis_wait 等待；wait 超时只继续读取或不等待，不能重新 dispatch。
把执行结果、独立验收状态和证据返回给我；失败时不要自动换 Agent。
```

对应工具调用顺序是 `agis_capabilities → agis_dispatch → agis_wait/agis_status`；用户取消时调用 `agis_cancel`。模型不传身份或授权字段，主机从当前 Hermes 会话和已冻结 admission 绑定中补齐并校验。

截至当前安装阶段，新会话已经能看到这些工具，但 `connection.json` 尚未签发，AGIS 生产启动入口也还没有接入 dispatch service 与 authority resolver。因此现在直接请求 `agis_capabilities` 会返回 `context_unbound`，正式启动入口的 `/api/native-tools` 仍返回 `dispatch_unavailable`。要完成真实调用，仍需 T-114 的主机绑定接线、真实模型预算、测试目录、执行与验收 Agent 身份和一次经授权的真实回合。

## 调用链

Hermes 使用原生 `register(ctx)` 加载 `tools/hermes-agis-plugin`，注册独立的 `agis` toolset，不覆盖已有工具。`agis_capabilities`、`agis_dispatch`、`agis_status`、`agis_wait`、`agis_cancel` 都返回普通 JSON 字符串，沿 Hermes 自己的 tool_call_id 回执返回原调用方。插件不创建 Agent、会话或新 prompt，不主动唤醒对话，也不重新规划任务。

每次 handler 从主机注入的 task_id/session_id、ctx.session_cwd()、ctx.profile_name 及 Gateway bound_session_key() 取得当前来源；空 route 直接拒绝，不读取环境变量中的兼容会话 ID 代替。模型只传任务业务参数，不能传 session、admission、cwd、凭据或父租约来提升权限。

插件先通过本机 `/api/client-session` 取得应用 token，再以应用 token 和独立工具 token POST `/api/native-tools`。只允许显式数字 loopback HTTP，禁止代理、重定向、URL 凭据与远程端点。每次调用最多一次 bootstrap 和一次业务请求；网络超时不会重发、取消子任务或自动接力。

## 主机绑定接口

`createNativeToolBindings({verifyCurrent})` 只供主机内部使用，没有 HTTP bind 入口。主机在拥有明确批准契约和原生 admission 后调用 bind(context, proof)，冻结原 context 的授权、controller、workspace 和 session/admission；保留真实父租约对象身份。生成的工具 token 不进入模型 schema、URL 或工具结果。

proof 包含 sessionId、taskId、sessionKey、workspaceRoot、profile、admissionId、gatewayInstanceId、gatewayEpoch、executionGeneration、status。`verifyCurrent` 必须从真实 Gateway 权威状态读取这些字段，不能回显模型 envelope 或用旧缓存冒充当前证明。每次工具调用同时比较插件来源与当前权威证明。instance、epoch、admission 或 generation 漂移均拒绝；terminal admission 可读取结果，不能再派发。

异步 authority 核对完成后，HTTP 入口在实际 service 调用的同一同步段执行 assertCurrent；撤销绑定不能利用微任务窗口穿过。wait 返回前再次检查撤销状态。capabilities 中授权快照保持冻结；usage 由派发服务当前持久 ledger 读取，没有实时 provider 时不返回伪造的零用量。

## 真实启用前提与生效限制

当前没有把上述 factory 接到生产 Gateway receipt，也没有创建真实 binding 或写入凭据文件。后续 T-110 核对持久目录/session/admission及重启恢复，T-114 在明确预算与启用范围后做真实闭环。不得用这里的字段示例猜测真实 authority 并开启服务。

真实启用时，先将经审查的插件目录放入**现有 profile** 的 Hermes home/plugins/agis-dispatch，按 Hermes 已有 plugins.enabled 机制启用独立插件。主机将该 admission 专用的连接信息放入插件目录的 connection.json，或让既有 Gateway 进程读取由主机设置的 AGIS_TOOL_CONNECTION 文件路径。配置只含本机 endpoint 和本次主机签发的 toolToken；文件按凭据管理，不提交 Git，不由模型填写。仓库已忽略插件 connection.json。

Hermes 源码标注 tools/prompt 在 next session 生效。reload-plugins 的激活摘要不能证明既有会话已获得工具；必须检查目标原会话实际工具表。当前未验证热加载，不暗建替代会话或覆盖模型、profile、权限以冒称接通。已有会话是否能连续使用新增工具，是实际启用的待验证条件。

## 本地验证

`node --test tests/native-tool-bindings.test.mjs tests/hermes-plugin.test.mjs tests/dispatch-http.test.mjs` 运行主机绑定和真实 Python 客户端到本机 HTTP 的协议测试。Python fixture 的 Hermes context/Gateway authority/worker 为明确的测试替身，不调用模型。另可运行 `python -B -I tests/hermes-plugin-fixture.py` 检查六项插件行为。

完整回归与阶段审查记录见 `docs/reviews/2026-11-12-native-tools-validation.md`。文件取证和 HTTP 来源校验不等于操作系统隔离，不能限制 Hermes 在该工具之外的既有工具行为。

## T-109 结果读取

以 batchId 读取 status，或用 wait 的 after/timeoutMs 续读。resultVersion=0 表示仍活动，终态 resultVersion=1/resultId=batchId:v1 可去重；重复 requestId 或读取不会重派 worker。snapshotVersion/cursor 为单调事件序号，replayGap=true 时以本次任务快照为准，不能假定丢失事件的含义。提供 after 的 wait 可在新进度出现时提前返回；超时只返回状态。

长事件按条数与 UTF-8 字节共同保留。超长结果明确 resultTruncated 并提供持久主机记录的 resultRef，未返回的完整证据仍须由主机读取，不能用摘要预览签发验收。阶段证据见 `docs/reviews/2026-11-12-result-return-validation.md`。
