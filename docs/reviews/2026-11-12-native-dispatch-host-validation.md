# T-114 原生分发生产接线验证

日期：2026-11-12。

任务：T-114 原 Hermes 会话真实分配与回传验收的生产接线子阶段。

## 结论

生产 `startServer` 已创建并接入真实的 dispatch service、native bindings、dispatch host 和 admission 专用连接生命周期。原 job 会冻结完整 Hermes session source；真实 admission 回执到达后才 provisioning；每个 `agis_*` 请求都会重新读取当前 Gateway authority；job 终态、异常、停止和服务关闭都会撤销 binding 与自有 `connection.json`。

本阶段解决了“工具已加载但生产入口没有 dispatch runtime”和“模型 envelope 或旧缓存可能冒充 authority”的接线缺口。它没有调用真实模型、真实执行 Agent 或独立验收 Agent，因此 HC-11 仍未验收，T-114 保持 `[!]`。

## 实现与失败边界

- `src/native-dispatch-runtime.mjs` 在 server 取得真实监听端口后创建服务，避免 endpoint 固定或监听失败后留下错误连接。
- `src/jobs.mjs` 从原生回调冻结 `sessionId/taskId/sessionKey/workspaceRoot/profile`，保留父租约和 AbortSignal 对象身份；先执行 admission handshake，收到回执后再调用 host provisioning。
- `src/native-authority.mjs` 不复用模型自报或旧缓存。每次工具调用都重新 inspect 原 Gateway admission，并核对 job、request、session source、workspace、profile、Gateway instance、epoch、execution generation 和 job 状态。
- `src/native-recovery.mjs` 使用 binding 中的 `session_key/profile` 恢复并再次校验原生来源；缺失或漂移均返回 unknown，不释放执行门禁。
- connection 文件只由主机写入，使用 loopback endpoint 和 admission 工具 token；遇到非本进程所有权、symlink 或替换文件时失败关闭。即使删除文件失败，也会继续撤销内存 binding。
- Windows 路径比较统一处理大小写差异；父租约和 AbortSignal 不再经过会丢失对象身份的 `structuredClone`。
- 默认 `nativeAuthorizationForJob` 保持 `allowedAdapters=[]`。没有上层明确策略时，capabilities 不暴露可派发 adapter，dispatch 失败关闭。

## 验证证据

- 原生/分发定向回归：`87/87` 通过。
- 完整 `npm test`：`715/715` 通过，`0` 失败、取消、跳过，`70.230` 秒。
- 真实本机 Gateway 的 no-model 探测通过：Gateway instance `7d317a59df324a02aeb3db0cb0c0d8f0`，profile `default`，`enabled_toolsets` 含 `agis`，`yolo=false`；响应记录 `model_overridden=false`、`tools_overridden=false`、`prompt_submitted=false`。
- 定向测试覆盖：完整 source 冻结与 parent signal 身份、每次请求重新 inspect、finished/source drift 拒绝、生产 server 创建 connection、native dispatch 成功读取、stop 后删除 connection、Windows 路径和撤销顺序。
- 本机探测记录保存在未提交的 `.agis/hermes-native-probe.json`；仓库内文档只引用结果，不保存凭据。

## 未执行与开放项

- 没有提交真实 prompt、调用真实付费模型或执行真实业务 Agent。
- 没有启动独立验收 Agent，也没有生成、采用并回传真实成果。
- 默认授权不允许任何 adapter；真实派发还需要明确的 adapter、测试目录、模型预算、执行/验收身份、路径和验收范围。
- 新插件 toolset 对旧 Hermes 会话的热继承未验证；已确认的是刷新后不带 prompt 的新会话加载。
- Windows 重启、断线和桌面连续任务稳定性仍归 T-115。

HC-11 的验收条件仍是：已有 Hermes 原会话发起真实工具调用，AGIS 把明确任务派给已有执行 Agent，独立验收 Agent 核对真实成果并形成证据，结果回到同一原会话。上述真实回合完成前，不以单元测试、fake executor 或无模型 Gateway 探测替代验收。
