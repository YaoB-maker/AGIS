# T-207 Claude 结构化 CLI 驱动验证

2026-11-13，北京时间。范围：Claude Code 2.1.318 公开 `--print`、`stream-json`、`--verbose`、`--include-partial-messages`、`session-id`/`--resume` 能力，本地 fake CLI，事件、结果、进程终态、取消与能力降级；不含真实 Claude 账户、模型任务、权限交互、客户端入口或桌面闭环。

## 失败测试

先新增 `tests/agent-claude-cli.test.mjs` 与本地 fake CLI，再因 `src/agents/drivers/claude-cli.mjs` 不存在形成 RED。实现和并发回归过程中覆盖以下边界：

- `open()` 只校验入口和能力，不启动预热进程；Claude CLI 是一次性子进程，每次 `start()` 创建新进程并等待 stdin 关闭。
- 启动参数固定为 `-p --output-format stream-json --verbose --include-partial-messages`；续聊只追加 `--resume <session-id>`。拒绝用户连接描述中的 `--permission-mode`、bypass、model、settings、bare、tools、MCP 或 system prompt 覆盖。
- 旧 `src/adapters/claude.mjs` 移除默认 `bypassPermissions`；只有调用方显式传入 `permissionMode` 或已存在的 `AGIS_PERMISSION_MODE` 才覆盖权限。
- `system/init`、增量文本、tool use/result、permission denied 和 usage 只作为过程事件；最终 `result` 与子进程真实退出共同决定终态。
- 退出 0 但 `result.is_error` 或非 success subtype 为 failed；成功 result 不能掩盖非零退出；退出 0 缺少 result 为 unknown；无 result 的异常退出为 interrupted。
- 取消等待实际进程树关闭并核对 `processReleased` 与 survivor；不把停止请求当 ACK，也不伪造 Agent 终态。
- 纯 CLI 没有已验证的逐次审批回应和运行中查询；`respond` 返回 `capability_missing`，运行中 `reconcile` 返回 unknown/capability_missing。
- 字节缓冲按完整 NDJSON 帧解码，跨块 UTF-8 不损坏；非法帧、超限帧、游标 gap 和终态后迟到事件分别处理。
- 共享 `handle.child` 不能让后续进程覆盖取消对象；活动子进程和 close 目标分别持有。
- 完整回归暴露了两个并发时间窗口：T-206 的 100ms 握手在负载下过紧，改为 1 秒但仍远小于正常握手；旧的进程树清理 4 秒墙钟阈值改为验证超时、8 秒终止上界及无存活后代。

## 验证结果

- Claude CLI 与进程取消联合：`node --test --test-isolation=none tests/agent-claude-cli.test.mjs tests/hermes.test.mjs tests/process-cancellation.test.mjs`，28 通过、0 失败。
- Claude、Codex 与进程取消联合：`node --test --test-isolation=none tests/agent-claude-cli.test.mjs tests/agent-codex-rpc.test.mjs tests/process-cancellation.test.mjs`，36 通过、0 失败。
- 完整回归：`npm test`，594 通过、0 失败/取消/跳过，约 72 秒。

测试运行于允许本地子进程的环境；沙箱内的 `spawn EPERM` 不作为测试结论。未调用真实 Claude 模型，未使用真实账户，未修改 Claude 原生配置，未安装 Agent。

## 已覆盖

- 同一 CLI 驱动解析 stream 事件、最终结果、原生 session ID、续聊、usage 和工具调用。
- 成功、Agent 结果失败、非零退出、缺少结果、进程异常与用户取消严格区分。
- 取消只有在实际进程树释放后确认；纯 CLI 的审批回应与运行中查询明确为不支持。
- 事件可游标重读、有界保存；UTF-8、帧大小、非法 JSON 和迟到事件边界通过。
- 旧 Claude 适配器继续兼容显式权限模式，但不再默认启用 bypass。

## 范围限制

T-207 通过只表示公开结构化 CLI 在本地 fake 进程上的行为符合预期。真实 Claude 账户、原生配置、权限提示、工具执行、真实 session resume 与业务成果归 T-218；动态目录与冻结快照归 T-208，客户端添加与检测归 T-209/210。

结果：PASS（本地 fake CLI 验证）。
