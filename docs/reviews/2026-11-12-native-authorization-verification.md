# 原生分发授权与独立验收闭环验证

日期：2026-11-12。

任务：T-114 真实闭环前的授权策略、成果 manifest 和独立验收状态接线。

## 结论

原生生产服务现在可以加载一份由主机显式提供的分发授权文件；未提供时继续使用空 adapter 的失败关闭基线。`execute` 与 `verify` 任务都由主机在执行前后取证：执行任务必须通过路径边界检查，验收任务必须引用已冻结的来源 manifest、保持成果不变、返回可解析验收结论，才能把批次签为 `verificationStatus=pass`。

本阶段补上了此前“验收 Agent 进程成功但批次仍固定为 `not_verified`”的断点。它仍不等于 HC-11：尚未使用真实 Hermes 原会话、真实 `codex` 执行器、真实 `claude` 验收器或付费模型调用。

## 授权策略

- 默认读取 `<workspace>/.agis/native-dispatch-authorization.json`；默认文件不存在时返回空授权，保持失败关闭。
- `AGIS_NATIVE_AUTHORIZATION_FILE` 可指定绝对路径；显式指定的文件缺失、为链接、超过 64 KiB 或 JSON/schema 无效时启动失败。
- 策略冻结 `id/revision/allowedAdapters/allowedPaths/acceptance/maxTaskMs/maxCalls/maxActiveMs/verificationPolicy`，并生成稳定 SHA-256 `policyHash`。
- 未知字段、重复 adapter/path、绝对路径、越界预算和未知验收策略均拒绝。
- 生产 runtime 只加载一次策略；每个父工作取得独立克隆，模型不能提交或修改策略字段。

## 独立验收

- `verify` 任务使用只读验收提示词，不再复用普通 worker 提示词。验收器不得修改业务文件，必须返回 `status=ok`、`verdict=pass|fail` 和理由。
- 主机为每项任务在执行前后计算 manifest；普通执行只允许 `allowedPaths` 内的变化，越界即失败。
- 验收任务开始前，主机要求所有 `sourceTaskIds` 都有冻结 manifest，并核对当前成果 hash；验收结束后再次核对。
- 验收器新增、修改或删除文件时，即使输出 `verdict=pass` 也判失败。缺失或不可解析的 verdict 同样失败。
- 验收通过时批次写入 `verificationStatus=pass`、任务与 adapter、source task、前后 hash、变化文件、时间和 `evidenceRef`。
- 批次结束前再次对账所有通过记录；后续任务改变成果时，先前验收自动失效并标记 `verification_stale`。
- 调用链视图公开任务 manifest hash、前后 hash、完整性检查和变化文件；仍不公开 owner、request key 或完整合同。

## 验证证据

- 新增验收行为先取得 `4/4` 预期 RED，再转为 GREEN。
- 派发、授权、生产 server、原生提示词与调用链定向回归：`72/72` 通过。
- 完整 `npm test` 最终 `723/723` 通过，`0` 失败、取消、跳过，`61.212` 秒。
- 首次完整运行出现一次未触碰模块的 `settings` 连接指纹失败；失败用例单独连续运行 5 轮均通过，第二次完整回归通过。该单次波动未作为成功证据隐藏。

## 未执行与限制

- 尚无真实 `agis_*` tool call、真实 Hermes 原会话回传或真实执行/验收 Agent 证据。
- `verificationPolicy=session` 只表示独立原生调用；当前 CLI 返回的身份仍可能为未验证，不能宣称严格 account/provider/model identity。
- 默认授权没有任何 adapter；真实回合必须显式提供最小 adapter、路径、验收、调用数和时间预算。
- Windows 重启、断线和桌面连续任务稳定性仍归 T-115。

下一步是在用户确认的最小工作区中启动 AGIS，使用 `codex` 执行 `hello.txt=AGIS_HC11_OK`，随后由独立 `claude` 原生调用只读验收，并在同一 Hermes 原会话读取状态和证据。
