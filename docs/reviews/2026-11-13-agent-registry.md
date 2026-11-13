# T-208 动态目录、资格与冻结快照

日期：2026-11-13，北京时间。范围：连接目录、协议驱动解析、角色资格、严格身份、旧 adapter 迁移和任务连接快照。本文只记录本地组件与 fake Driver 验证，不代表客户端添加、真实连接握手、真实业务调用或桌面闭环已通过。

## 实现边界

- `src/agents/registry.mjs` 从连接存储实时生成公开目录。两个名称不同、Driver 相同的 ACP 连接立即可见，不需要修改后端品牌清单。
- `src/agents/driver-registry.mjs` 按协议解析 ACP stdio、Codex app-server 和 Claude 结构化 CLI，并要求完整 `open/start/read/respond/cancel/reconcile/close` 生命周期。`codex-exec-json` 只作为受限 profile 暴露。
- `freezeConnection(id,revision,requirements)` 校验启用状态、修订、角色授权、能力、严格身份和独立验收身份，再生成不可变快照。快照包含原始连接契约、connectionId、revision、allowedRoles、Driver/协议版本、身份来源和 SHA-256 指纹。
- 公开目录不返回 executable、args、envRefs、credentialRef 或 endpoint 中的敏感参数；只说明是否配置凭证引用。配额类型固定为 `unknown`，不从安装或能力猜测计费。
- `src/adapters/registry.mjs` 只提供旧 adapter 到稳定 connectionId 的显式迁移映射。`src/model-routing.mjs` 在候选过滤阶段拒绝 `kind=model_provider`，模型网关不能借 `roleCapabilities` 冒充执行 Agent。

## TDD 与审查发现

测试先因目标模块不存在形成 RED。实现和独立只读审查继续暴露以下边界，均在补失败回归后修复：

- 另一个 store 实例提交连接后，现有目录立即刷新，不缓存旧名单。
- 能力对象内的 `evidenceLevel/source/checkedAt` 不会被对象形式降级成 `declared`。
- 未知 Driver 的公开协议保持 `null`，不能从 driverId 猜成 ACP。
- 快照保留 Driver 执行所需的原始连接契约；编辑连接不改变活动快照。
- 重复旧 adapter 别名不能被第一个连接静默占走，查询返回 `legacy_alias_conflict`。
- 同一原生身份的两个别名不能通过更换 connectionId 成为独立验收。
- 注册的 Driver 若缺少生命周期方法，在解析时返回 `invalid_driver_profile`。
- 禁用/删除阻止新派发，旧快照仍可读取；修订冲突不会生成快照；具备能力但 `allowedRoles` 未授权仍拒绝。

## 验证证据

- `node --test --test-isolation=none tests/agent-registry.test.mjs tests/model-routing.test.mjs tests/model-relay.test.mjs`：39通过，0失败。
- `node --test --test-isolation=none tests/agent-connections.test.mjs tests/agent-discovery.test.mjs tests/agent-probe.test.mjs`：30通过，0失败。
- `node --test tests/agent-acp.test.mjs tests/agent-codex-rpc.test.mjs tests/agent-claude-cli.test.mjs`：31通过，0失败。
- `node --test --test-isolation=none tests/model-relay-execution.test.mjs tests/main-agent-relay-integration.test.mjs tests/task-plan.test.mjs`：11通过，0失败。
- `npm test`：615通过，0失败/取消/跳过，约65秒。

Windows 沙箱内运行会因测试子进程权限得到 `spawn EPERM`；上述需启动本地 fixture 的回归在允许本地子进程的环境中运行。未调用真实模型，未安装 Agent，未修改原生 Agent 配置。

## 剩余边界

- T-209 才提供可信 CRUD、发现、探测、取消和统一本机请求守卫 API；当前目录模块没有 HTTP/UI 入口。
- 程序文件内容漂移、活动绑定恢复和增量旧存储迁移归 T-214；本项冻结的是调用时契约，不替代恢复对账。
- 写租约、累计预算和跨入口取消归 T-212；真实 Agent、原 Hermes 会话回传、客户端与桌面验收归 T-218/219。
