# T-111 独立验收与采用对账验证

日期：2026-11-12
任务：T-111 独立验收、manifest与采用对账
结果：PASS（离线实现与本地回归）；真实模型、真实Hermes工具启用和OS级重启尚未验收

## 结论

本轮把执行成功、验收通过与成果采用绑定为可核验的版本链。所有验收模式在验收前后取同一业务范围 manifest；验收器新增、修改或删除业务文件时不能签发通过。严格 identity 模式要求主机证明绑定本次 invocationId，缺少证明时执行器调用数为 0。

交付现在同时绑定实际成果 hash、验收 manifestHash、contractHash 与当前 contractRevision。采用操作在源写入前持久化原 requestId 和版本绑定；源写入后崩溃、目标已保存但租约未释放、writer 已释放但父租约未关闭时，只能凭原请求和匹配证明对账。对账未清期间，编辑、重新规划或停止不能清除采用意图。

这些结论只覆盖本地文件、真实子进程和模拟重启状态。没有调用真实模型，没有安装或启用 Hermes 工具，没有执行真实操作系统进程终止或 Windows 重启。

## 需求追踪

| 要求 | 本轮证据 |
|---|---|
| FR-07 / AC-07 | 严格 identity 在 writer 前取得主机证明；缺少证明时 writer=0。identity、session、阶段、最终和恢复验收都拒绝验收器改写成果。 |
| FR-08 / AC-08 | 交付绑定成果 hash、manifestHash、contractHash 与 contractRevision；采用保留用户后续源改动，旧确认或漂移拒绝。 |
| HC-10 | 验收器返回 pass 但改动业务文件时主机改判 fail/incomplete；身份缺失严格阻断；采用漂移不覆盖源目录。 |
| R-02 | 原始任务契约、commit、重试或恢复项复用冻结验收和范围；验收身份不足不重跑 writer。 |
| R-10 | 最终验收期间工作区 checkpoint 改变时不生成 delivered 交付。 |
| R-11 | 采用没有依赖模型自报，主机核对版本、底层采用日志、requestId、成果 hash 和 workspace。 |

## 实现内容

- `src/guard.mjs` 提供与目录遍历顺序无关的 snapshot digest。
- `src/orchestrator.mjs` 在 writer 启动前向主机解析与 invocationId 绑定的 observation、provider、account 与 model；严格模式缺少完整证明时不启动执行器。
- `src/pipeline.mjs` 对 identity/session 验收统一记录 contractHash、beforeHash、afterHash、变化文件和完整性；验收器写业务文件、取证不完整或停止状态未知时都不能通过。
- `src/project-runtime.mjs` 对阶段最终验收和恢复验收采用同一前后 manifest 规则，并在最终工作区 checkpoint 漂移时拒绝签发交付。
- `src/projects.mjs` 将 delivery 绑定到当前契约修订、成果 hash 和 manifest；持久化 adoption intent，并在重启时读取底层 durable journal 对账。
- `src/execution-leases.mjs` 只接受原 requestId、成果 hash 和匹配 workspace 的采用证明。允许对账“unknown writer”或“writer 已安全释放但父租约尚未关闭”两种等价现场。
- `src/web/projects.js` 的采用确认同时显示和提交 delivery、manifest 与 contract revision；刷新后的未决采用沿用原 requestId。

## 采用崩溃窗口

测试覆盖了以下现场：

1. 源目录已经写入，但 goal 的 adopted 状态尚未保存。重启后使用原 requestId 读取底层采用日志补齐目标状态，并保留用户随后对源文件的修改。
2. goal 已保存为 adopted，但 writer 仍是 execution_unknown。重启只清理匹配的原租约，不再次调用采用写入。
3. goal 已保存为 adopted，writer 已确认释放，但父租约仍是 execution_unknown。重启凭已保存的 adopted 回执完成父租约对账。
4. adoption intent 为 applying/unknown 时，其他目标改写被拒绝，避免替换 requestId 或遗失原业务事务。

## 验证结果

- 初轮全量基线暴露 9 项旧 fake adapter 测试未提供主机身份证明。修复只在测试中注入与 invocationId 绑定的完整离线身份，生产严格策略未放宽；三组定向测试 29/29 通过。
- T-111 相关项目、验收、租约、取消、mandate 与上传回归：143/143 通过，24.847 秒。
- 最终全量 `npm test`：676/676 通过，0 失败、0 取消、0 跳过，97.348 秒。
- `git diff --check` 通过，仅有既有 LF/CRLF 提示；`check_relay.py` 静态结构检查通过，16 项任务、0 错误。该检查不证明业务验收真实性。

## 审查发现与处置

代码审查发现并修复了两个此前未覆盖的同源租约窗口：

- `reconcileCompletedAdoptionLease()` 和 `reconcileLegacyAdoption()` 都要求 writer 仍存在，导致 writer 已安全释放但父租约未知时无法补完对账。
- `unknown/applying` adoption intent 仍可被 edit/plan/stop 清除，破坏刷新后沿用原 requestId 的要求。

两个问题均先添加失败回归，再修改最小条件并复跑定向与全量测试。

## 未执行与限制

- 未调用真实模型，未验证真实 provider/account/model 身份。
- 未安装或启用 Hermes 工具，未对现有 Hermes 会话签发真实 binding。
- 严格 identity 的真实适配器接线仍由 T-114 验证；没有主机身份证明的 legacy writer 会按设计在执行前阻断。
- 未执行真实操作系统级进程终止、WebView2 断线或 Windows 重启；“崩溃”通过受控异常与重启状态重建验证。
- 完整调用链可视化归 T-112；真实原会话两 Agent 闭环归 T-114；桌面和 OS 恢复稳定性归 T-115。
