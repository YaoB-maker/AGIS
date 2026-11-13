# T-203 连接契约与存储验证

2026-11-13，北京时间。范围：connection-contract、connection-store、共享writeJson的暂存写入清理及测试；尚无客户端入口、真实协议握手或模型任务。

新增测试先因目标模块不存在失败，最小实现后9/9通过。独立只读代码审查review_connection_plan发现认证头/环境赋值漏检、JSON不能删除另一transport字段、部分暂存写入失败残留三项问题。主Agent已逐项核对源码，并补3条回归；修复前14条中3条失败，修复后14/14通过。

修复：常见认证头和内联密钥赋值在保存/导出校验中拒绝；JSON patch以null删除可选字段，允许stdio/HTTP双向切换；共享writeJson将暂存写入纳入原有异常清理范围，旧记录保持。自由文本无法保证绝不含秘密，模式拦截不作此声明。

最终命令：node --test --test-isolation=none tests/agent-connections.test.mjs tests/store-atomic.test.mjs，14通过、0失败；npm test，543通过、0失败/取消/跳过，52.4秒。原始日志保存在.agis/agent-connections-implementation-20261113/T-203-review-red.log、T-203-review-green.log、T-203-final.log。完整回归在允许本地子进程的环境运行，未调用真实模型。

验证包含默认无角色授权、未知schema/代码字段拒绝、同名连接独立持久化、跨store修订冲突、墓碑及旧快照、主机字段不可伪造、凭证引用导出移除、损坏文件保留和原子失败清理。

范围裁定：本项完成schema v1及正常事务存储；旧schema实际转换/迁移日志和崩溃遗留锁恢复统一归T-214，不能因本项通过而称恢复迁移已完成。独立代码审查的问题已有失败回归及修复后通过证据，产品整体独立验收仍未执行。

结果：PASS（本地组件验证）。
