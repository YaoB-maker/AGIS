# T-205 通用 ACP stdio 驱动验证

2026-11-13，北京时间。范围：ACP v1 stdio 驱动、两个未知品牌 fake Agent、多轮会话、标准权限回应、取消、协议错误、UTF-8 长消息与进程异常退出；不含真实 ACP Agent、真实账户、模型任务、客户端入口或桌面闭环。

## 失败测试

先新增 `tests/agent-acp.test.mjs` 与本地 fake Agent，再因 `src/agents/drivers/acp.mjs` 不存在形成 RED。实现过程中暴露并关闭以下边界：

- 权限回应曾使用私有 `session/prompt_permission`；现在回应原生 `session/request_permission` 的 JSON-RPC request ID。
- 权限请求可能被旧 prompt 或旧 generation 回应；现在绑定原生 request ID、prompt ID 与 generation。
- 取消曾可能被当成已停止；现在 `session/cancel` 按通知发送，回执固定为 `acknowledged:true, confirmed:false`。
- 子进程异常退出曾要等待 RPC 超时；现在立即拒绝挂起 RPC，并产生 `interrupted/process_exited`。
- 驱动必须支持同会话连续 prompt；现在 `session/new` 与 `session/prompt` 分开，更新事件和结果终态分开。
- 探测和驱动的启动环境只接收白名单系统变量与显式 `envRefs`，不继承无关凭证。

## 验证结果

- ACP：`node --test --test-isolation=none tests/agent-acp.test.mjs`，7 通过、0 失败。
- 进程取消联合：`node --test --test-isolation=none tests/process-cancellation.test.mjs`，12 通过、0 失败。
- 完整回归：`npm test`，570 通过、0 失败/取消/跳过，54.2 秒。

## 已覆盖

- 同一个 `acp-stdio` 驱动运行两个未知品牌 fake Agent，不按品牌增加分支。
- `initialize` 协商版本、Agent 信息和能力；不兼容版本返回 `protocol_mismatch`。
- `session/new`、`session/prompt`、`session/update` 与结果终态分开，同一会话可继续第二轮。
- `session/request_permission` 只允许回应仍有效的原生请求；旧 generation 被拒绝。
- 取消 ACK 后进程仍在时保持运行状态，不伪造 terminal 或完成。
- 进程异常退出立即产生 `interrupted/process_exited`，不等待两分钟 RPC 超时。
- NDJSON 按换行拆包，UTF-8 多字节内容与长消息不被拆帧破坏。
- stdout 仅作协议输入，stderr 只保留有界脱敏诊断；帧大小有上限。

## 范围限制

T-205 通过只表示通用 ACP 驱动在本机 fake Agent 上符合预期。真实 ACP Agent 的版本、认证、账户、工具权限和任务成果归 T-218；Codex app-server 归 T-206，Claude 结构化 CLI 归 T-207，客户端添加与检测归 T-209/210。

结果：PASS（本地 fake Agent 验证）。
