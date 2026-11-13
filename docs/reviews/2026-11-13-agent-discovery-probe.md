# T-204 静态发现与无模型探测验证

2026-11-13，北京时间。范围：本机静态候选发现、stdio/HTTP 只读元数据探测、取消、输出与并发限制、指纹缓存；不含 ACP 会话、模型调用、Agent 安装、客户端入口或真实账户验证。本文记录独立审查退回后的最终修复证据。

## 失败测试

先新增 `tests/agent-probe.test.mjs` 并因 `src/agents/probe.mjs` 不存在而失败。实现后与独立审查共同暴露并修复以下边界：

- 普通退出进程曾被误标为未释放；生命周期现在区分自然关闭与主动终止，只有主动终止才要求进程树复核。
- 任意 `launch.args` 曾可执行安装、业务子命令或提示参数；现在计划阶段拒绝包管理器、安装和业务参数，只生成版本/帮助或 HTTP 元数据步骤。
- 探测曾继承完整主机环境；现在仅传白名单系统环境与显式 `envRefs`，报告仍做脱敏。
- 任意非空 `protocol` 字符串或非零退出可冒充握手；现在仅允许明确协议与版本，非零退出保留稳定原因。
- Windows `taskkill /T` 可能等待进程退出，detached 后代也可能逃逸；现在单次 PowerShell 事务先冻结完整后代 PID，再终止并复核同一快照。
- HTTP 默认跟随重定向，可能绕过端点边界；现在使用 `redirect: manual` 并返回 `http_redirect_not_followed`。
- HTTP 曾先整包读取再检查限额；现在流式累计字节，达到 256 KiB 即中止。
- 最终探测报告曾写入初始状态；现在持久化实际返回的报告。
- 无活动探测时曾伪造取消确认；现在返回未确认，持久取消意图只消费一次。
- 网络不可达曾有错误原因码；现在稳定返回 `unreachable`。
- `planProbe` 曾未先校验连接契约；现在凭证 URL、危险启动字段等在校验阶段拒绝。
- 缓存指纹输入和报告身份曾不完整；现在按描述、入口、参数、程序版本和可得文件内容重算，并核对 `probeId`、`connectionId`、修订与指纹。

## 验证结果

- 发现与探测：`node --test --test-isolation=none tests/agent-discovery.test.mjs tests/agent-probe.test.mjs`，19 通过、0 失败。
- 进程取消：`node --test --test-isolation=none tests/process-cancellation.test.mjs`，12 通过、0 失败。
- 完整回归：`npm test`，570 通过、0 失败/取消/跳过，54.2 秒。

测试在允许本地子进程的环境运行；沙箱内的 `spawn EPERM` 不作为测试结论。未调用真实模型，未安装 Agent，未修改原生配置。

## 已覆盖

- 扫描阶段不执行候选，同入口去重，多个安装位置可区分，声明式目录拒绝代码字段。
- 探测计划只有版本/帮助或 HTTP 元数据步骤，`agentCall=false`，不包含 prompt、tools/call、sampling 或安装请求。
- 结构化元数据可形成 `handshake_ok`；纯文本帮助只保持 `unknown`，不授予能力。
- `auth_required`、`protocol_mismatch`、`timeout`、`output_limit`、`invalid_metadata` 和未知状态分开。
- 每步默认 5 秒、整次 15 秒、输出默认 256 KiB、探测并发 2。
- 取消意图持久化；进程关闭未确认时不签发 `confirmed`；迟到输出不能覆盖取消。
- Windows 取消先捕获完整进程树；根、普通后代和 detached 后代均在复核快照内。
- 缓存绑定连接修订与程序指纹，程序文件改变即时失效；HTTP 缓存最多 10 分钟；旧修订不能覆盖新修订。
- 证据经过诊断脱敏，HTTP 重定向不跟随。

## 范围限制

T-204 通过只表示本地组件行为通过。真实 ACP 握手归 T-205；Codex/Claude 原生入口归 T-206/207；客户端添加与检测归 T-209/210。探测成功不等于任务执行成功，也不等于独立验收通过。

结果：PASS（本地组件验证）。
