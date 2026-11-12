# T-108 原生 Hermes 工具协议验证

2026-11-12，分支 codex/hermes-dispatch。

交付：无依赖 Python 原生插件及 manifest、主机冻结绑定/当前 authority 校验、受保护的 `/api/native-tools` 入口和配置生效说明。采用 T-102 核验的 register(ctx) 与主机 kwargs，不创建替代 Agent，不自动提交 prompt，不改变原 profile 或权限。源码依据包括 Hermes plugins.py register_tool、gateway/session_context.py bound_session_key、hermes_state_runtime.py begin_runtime_epoch（epoch 为 int）。

首次新增绑定测试因模块缺失失败后实现通过。真实 Python fixture 六项验证覆盖：注册无副作用且无 override；模型不能供可信字段；无 Gateway route 不用环境回退；每次上下文重新读取；网络异常不重试且不泄露原始异常；拒绝远程及带凭据的连接地址。

Node 测试实际启动 Python 插件客户端，完成 bootstrap、五种工具操作及本机 HTTP 回执；同时验证只有应用 token、伪造 session、Gateway epoch 漂移不能派发。该测试中的 Hermes 上下文、authority 和执行结果是明确 fixture，未触发真实模型或加载现有 Hermes 工具表。

独立只读审查 review_native 发现：异步 resolve 与实际 submit 间撤销绑定仍可穿过；capabilities 从冻结 context 显示过期用量。分别新增失败回归后修复：host 对象 WeakMap 与同步 assertCurrent 消除微任务窗口，wait 返回前再次核验；usage 改读当前持久 ledger，不提供陈旧 fallback。定向 26 项通过。

最终 npm test：620通过，0失败/取消/跳过，53679.2598ms。独立审查已只读复核两项修复，未发现新增P1/P2。运行日志存本地 .agis/hermes-dispatch-implementation-20261112/t108-final-regression.log，不提交运行状态。

真实启用仍未完成：生产未连接 verifyCurrent、未签发真实 admission binding、未安装或修改 Hermes 插件配置，默认 503 保留。已有会话能否获得新工具仍须实测；这些限制不能用 fixture 覆盖或当作真实闭环通过。接入说明见 docs/hermes-native-tools.md。
