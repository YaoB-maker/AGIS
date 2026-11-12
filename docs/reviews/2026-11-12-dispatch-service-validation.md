# T-104 派发服务验证

日期2026-11-12，开发工作区agis-hermes-dispatch。范围src/dispatch.mjs、dispatch-store.mjs及tests/dispatch.test.mjs；内部服务，不是已启用的工具或HTTP API。

16项新服务测试：指定执行器、持久回执与重复请求、上下文归属、依赖失败、跨批串行、有界wait、取消队列/实际清理、执行未知门禁、重启不重放、落盘失败无调用、预算、返回值拷贝及脱敏、未启动时间预留释放、timeout、默认runner异常、实际耗时、stale锁竞态。首次模块缺失RED；边界及审查回归先观察失败再修复。

独立只读review_dispatch_service提出3项，均修复：默认runner抛错返回interrupted；残留锁回收增加独立原子恢复锁；累计时间记录完整实际执行/清理耗时。

node --test tests/dispatch.test.mjs tests/dispatch-contract.test.mjs：30通过；npm test：561通过，0失败/取消/跳过，57322.1367ms，退出0。日志.agis/hermes-dispatch-implementation-20261112/t104-*.log。

限制：只用本地桩/文件/进程，无真实模型；未知状态保守阻塞，权威恢复对账归T-110；所有入口全局租约归T-107；当前调用计数为保守接受预留，不当作真实金额。
