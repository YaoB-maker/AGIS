# T-206 Codex app-server 原生驱动验证

2026-11-13，北京时间。范围：Codex app-server stdio JSONL 驱动、本地 fake app-server、原生 thread/turn、三类审批、事件与终态、取消、协议边界及 `exec --json` 能力受限 profile；不含真实 Codex 模型、真实原生 thread、账户、客户端入口或桌面闭环。

## 失败测试

先新增 `tests/agent-codex-rpc.test.mjs` 与本地 fake app-server，再因 `src/agents/drivers/codex-app-server.mjs` 不存在形成 RED。实现及审查过程中覆盖以下边界：

- app-server 使用 JSONL，帧中不附加 `jsonrpc`；必须在 `initialize` 成功后发送 `initialized`。
- `thread/start` 只发送 `cwd`，`thread/resume` 只发送 `threadId` 与 `cwd`，`turn/start` 只发送 `threadId` 与 `input`，不覆盖原生 model、provider、sandbox 或 approval 配置。
- 初始化 RPC 超时只约束握手；它曾错误传给 `spawnManaged` 的进程生命周期，导致握手成功后长任务仍可能被终止。现已拆分，并增加超时后继续运行的回归。
- `item/commandExecution/requestApproval`、`item/fileChange/requestApproval` 和 `item/permissions/requestApproval` 均映射为结构化 `user_request`，绑定原生 request ID、promptId、generation、threadId 与 turnId。
- 权限审批只接受请求权限的子集；额外文件路径或扩大网络权限会被拒绝。
- 原生 `serverRequest/resolved` 只有在用户已回应后映射为 `user_settled`，旧响应不能再次提交。
- `turn/interrupt` 返回 ACK 只表示请求送达，仍为 `confirmed:false`；只有 `turn/completed(status="interrupted")` 才形成停止终态。忽略中断时事件流保持未终态。
- completed、failed、interrupted 和进程异常退出严格映射；进程退出产生 `interrupted/process_exited`，不等待回合超时。
- 非法事件游标报告 gap；终态后的迟到 delta 不能改写终态；UTF-8 长消息按 JSONL 边界解析，单帧和事件文本均有上限。
- 错误初始化与超限帧稳定分类为 `protocol_mismatch`，不伪握手。
- `exec --json` 仅通过 `createCodexExecProfile()` 标记为能力受限，不冒充 app-server 的交互审批、续聊或流式事件。

## 验证结果

- Codex app-server：`node --test --test-isolation=none tests/agent-codex-rpc.test.mjs`，12 通过、0 失败。
- 进程取消联合：`node --test --test-isolation=none tests/process-cancellation.test.mjs`，12 通过、0 失败。
- 完整回归：`npm test`，582 通过、0 失败/取消/跳过，约 57.5 秒。

测试运行于允许本地子进程的环境；沙箱内的 `spawn EPERM` 不作为测试结论。未调用真实 Codex 模型，未创建真实原生 thread，未安装 Agent，未修改原生配置。

## 已覆盖

- 同一驱动完成 initialize、thread/start、thread/resume、turn/start、消息增量、工具事件和回合终态。
- 原生 thread ID 与 turn ID 保留，事件可游标重读；同会话可开始后续回合。
- 命令、文件与权限审批通过原生 JSON-RPC request ID 回应；无效、过期或越权回应被拒绝。
- 取消意图、ACK、原生 interrupted 终态和进程异常退出分别记录，不把 ACK 或自然语言当成已停止。
- 启动环境只接收白名单系统变量与显式 `envRefs`，stderr 经过脱敏且有界保存。

## 范围限制

T-206 通过只表示 Codex app-server 驱动在本地 fake 进程上符合预期。真实本机 Codex 版本、原生配置加载、账户额度、工具权限、真实 thread/resume 和业务成果归 T-218；Claude 结构化 CLI 归 T-207，客户端添加与检测归 T-209/210。

结果：PASS（本地 fake app-server 验证）。
