# T-213 原 Hermes 动态工具协议验证

2026-11-13，本地开发验收 PASS。

## 云端基线与范围

用户要求继续并读取云端。本轮经 GitHub 实时 ls-remote 和 fetch 核对，实施分支为 `279d6141dd633e9a24563cd43d516924936f684e`，Hermes 调度分支为 `edb61187c4cf92f2ad686c545f996d0bc067026b`。从前者读取 T-213 任务与计划，从后者迁入原生绑定、权威回执检查、短期连接文件及 Python Gateway 握手代码。保留本地 T-212 实现。规则 hash 与范围保存在 `.agis/t213-20261113/scope.json`。

## 实现

- `native-tool-bindings` 仅接收主机构造的 controller/session/admission 绑定。每次工具调用重新检查原 Gateway 的实例、epoch、运行代次与原生回执；撤销期间的异步检查不能继续派发。
- 新工具 API 使用动态 connectionId/revision，主机补齐 controller 与 cwd，核对连接、路径和单任务预算，将冻结验收条件写入子任务。控制器累计预算先持久化，再允许实际启动。
- Python 薄客户端注册 capabilities/dispatch/status/wait/cancel，源身份来自 Hermes 注入上下文与 bound session route。协议不提供权限代批或额外 prompt 提交，结果直接返回原工具调用。
- 可信 UI 使用独立临时凭证调用子任务 respond 和回应回执查询。原生工具凭证不能调用 UI 回应入口。普通同源 GET 无 Origin 时仍可取得 UI 凭证，跨站及无同源证据请求被拒绝。
- 生产服务装配共享租约和运行时。原生父回合使用协调租约，父停止传播到子任务。正常结束或停止异常均撤销短期连接和主机上下文。
- 原生 Node 入口保留现有调用方式，新增可选 session/admission 握手回调。沿用原 Hermes profile、模型和权限，父回合 deadline 仍为 null。

## 验证

- 工具协议、真实 Python 薄客户端、主机生命周期、权威回执及生产 HTTP 入口联合 17/17。
- 真实 Python 通过本地 HTTP 调用两个独立连接的 stub Driver，重复提交复用回执，原调用持续 wait/status 取得终态，实际 start 恰好两次；第三次派发按冻结 maxCalls 被拒绝。
- 迁入桥接器的 Python Gateway 协议 11/11、原 admission 检查协议 19/19，通过 `python -I tests/test_hermes_gateway_protocol.py` 和 `python -I tests/test_native_recovery_protocol.py` 执行。
- 最终 `npm test` 691/691，0 失败、取消、跳过，日志 `.agis/t213-20261113/final-test.log`。
- 独立只读审查发现停止异常漏清理、普通浏览器凭证获取两项 P2，均补回归修复。最终复核在本轮范围内无剩余 P1/P2，独立生产入口/runtime 3/3。

## 保留的验收边界

本项证明本地协议与生产接线。默认主机连接授权为空，真实写调用需由主机明确冻结连接、范围和预算；本轮未安装或启用 Hermes 插件，未调用真实 Agent 模型。新工具协议与旧 adapter/batch 协议不同，真实启用应使用本轮 `tools/hermes-agis-tool.py` 及主机短期连接文件，不能直接沿用旧插件参数。

T-214 继续连接/工作恢复、目录绑定和增量迁移；T-215 完成独立验收与采用对账；T-218 核验实际插件启用、真实模型身份和业务闭环。迁入原生 inspect 组件不等于这些后续任务已完成。
