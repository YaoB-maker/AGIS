# T-211 动态连接派发与持久回执审查

日期：2026-11-13，北京时间。范围：动态连接无模型派发、连接快照、持久回执、ACP 权限等待与回应、事件续读和重启未知态。真实 Agent 模型业务调用、原 Hermes 会话回传、父子停止与跨入口写租约不在本任务内。

## 实现边界

- `src/dispatch-contract.mjs` 只接受任务目标、角色、`connectionId/revision`、允许路径、验收、依赖和显式预算。主机补齐 `cwd`；`launch`、`adapterId`、`sessionId`、`turnId`、`model` 等调用方启动字段在进程启动前拒绝。
- `src/dispatch-store.mjs` 将 owner、请求指纹、批次、任务意图、连接快照、预算和回应统一存到 `.agis/dispatch/state.json`，更新使用独占锁和原子替换。同 owner/requestId 同内容返回原回执，不同内容明确冲突。
- `src/dispatch.mjs` 在启动前持久化 `queued` 批次；实际 attempt 先持久化 `running` 意图，再解析冻结快照指定的 Driver。接受状态与最终状态分开，事件 cursor 单调保存。
- 任务预算依次记录 `reserved`、`active`、`settled`。重启发现已持久化 attempt 时转 `execution_unknown`，原因 `host_restarted_during_attempt`，预算记 `charged_after_restart`；不重复业务调用。尚未启动的 `queued` 批次可恢复一次。
- ACP 权限未决进入 `waiting_user`。原生 session/turn、promptId 和 generation 持久化；回应先写 intent，再调用 `driver.respond()`，相同 `responseId` 同内容复用，不同内容冲突。调用方不能提供原生绑定字段。
- ACP Driver 新增可选 `continue(handle, run)`；注册表仍只要求原生命周期方法。权限回应后后台 continuation 等待同一原生回合结束，更新最终状态并关闭句柄。

## TDD 与修复

测试先覆盖未实现入口和错误状态，再按最小实现转绿。联合测试暴露权限 `user_request` 重复写入：轮询和终态读取都可能持久化同一事件。修复后，`readInto()` 是唯一事件写入路径，回归断言恰好一条 `user_request`。

Windows fake ACP 子进程曾使临时目录清理短暂返回 `EPERM/EACCES/EBUSY`；测试清理采用有界重试。允许本地子进程的环境下最终未再出现占用。

## 验证

```text
node --test tests/agent-acp.test.mjs tests/dispatch-contract.test.mjs tests/dispatch.test.mjs tests/contract.test.mjs
tests 26 / pass 26 / fail 0

npm test
tests 652 / pass 652 / fail 0 / cancelled 0 / skipped 0
duration 64109.7007ms
```

测试证明本地 fake ACP Agent 的握手、任务启动、权限等待与回应、持久读取、幂等和重启未知态；不证明真实 Agent 账户、模型结果、业务正确性、独立验收或桌面闭环。

## 剩余边界

- `waiting_user` 后 continuation 当前依赖 ACP 自身请求超时，没有独立的任务级 deadline。用户等待是否计入“活动预算”必须由 T-212 冻结语义并补回归。
- 动态派发尚无父控制器停止传播、跨新旧入口项目写租约、累计角色预算和未知执行不解锁。归 T-212。
- 原 Hermes 工具入口、原会话结果回传、真实用户回应路由和动态目录接入归 T-213。

结果：PASS（本地 fake Agent；全量回归 `652/652`）。
