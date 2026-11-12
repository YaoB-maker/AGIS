# T-114 / HC-11 第三轮真实核验

日期：2026-11-12（Asia/Shanghai）。结果：**真实失败回传已核验，HC-11 未通过，T-114 保持 OPEN。**

## 授权与执行范围

用户在本聊天明确回复“可以”，批准新一轮 Codex 执行 1 次、Claude 独立验收 1 次，各最多 180000 ms，仅允许 `hello.txt`。新授权 `hc11-codex-claude-20261112-r3`、新 controller 和新账本不改写旧两批失败。任务验收原始 UTF-8 字节精确为 `AGIS_HC11_OK`，无 BOM、无换行；验收器不得修改文件。

执行代码来自 `C:/Users/Windows/.codex/worktrees/agis-hermes-dispatch/AGIS`，分支 `codex/hermes-dispatch`，HEAD `9eaca79`，包含上轮已验证但尚未提交的两个 Codex exclude 参数。服务用真实生产 CLI 启动，不注入 fake executor、身份或 authority resolver：

```text
node C:/Users/Windows/.codex/worktrees/agis-hermes-dispatch/AGIS/agis.mjs web --port 5201 --no-open
```

实际服务 cwd：`C:/Users/Windows/Documents/deepseek-harness/default-workspace/AGIS/.agis/hc11-authorized-20261112-r3/host`；实际任务 cwd 是其同级 `workspace`。服务状态和业务工作区分开。现有 Hermes Gateway/profile、模型、工具与权限保持；未重启 Gateway。规则正文核对一致，LF/CRLF 导致规则文件字节 hash 不同，两个原始 hash 和等价检查已冻结到新契约。

原运行证据位于上述原聊天工作区 `.agis/hc11-authorized-20261112-r3/`；本开发工作区同名 `.agis/` 目录是明确归档副本，不冒充在此原地运行。

## 真实结果

| 层次 | 结构化结果 |
|---|---|
| 原生 Hermes job | `b82cfaa0-a997-4b8f-8858-ca3d7682accc`；`succeeded` 只表示本回合正常汇总 |
| dispatch batch | `1bf2a7ef-4c1b-49c4-bb17-edc3f5cf1030`；`failed` |
| t1 / codex | `failed`；业务报告沙箱拒绝启动命令；约 62.5 秒结束，未超时 |
| v1 / claude | `failed`、`dependency_failed`；未启动，无原生 invocation |
| 独立验收 | `not_verified`，HC-11 OPEN |
| 业务文件 | 工作区为空；`hello.txt` 不存在，`changedFiles=[]` |

原生 Codex 进程 PID `25052`，invocation `edb6aa2e-a8d4-477e-be5c-14d3c912d32b`。`exitCode=0`、调用层 `outcome=succeeded` 表示 CLI 正常退出并交付了一个业务 `status=failed`，不能写成任务成功。结果 `timedOut=false`、`cancelled=false`、`interrupted=false`。主机记录执行调用持续 62454 ms，账本累计活跃时间 62581 ms。

完整前后 manifest 均为：

```text
602e35a92eec4bc0a2ec6ae113f07bfc6933322fb69fe8dee416e5a67217e2a2
```

`integrityChecked=true`、前后扫描完整、`observedChanges=[]`。验收任务未启动，所以没有独立验收证据或通过结论。

实际外部原生调用为 Codex 1 次、Claude 0 次；dispatch 接收时为两个任务预留 `callsUsed=2`，依赖失败不退该计数。本轮未再次派发、换人、接力或重置预算。

## 参数假设被真实执行证伪

实际 CLI 为 bundled `0.167.0-alpha.4.1`，原生 session `01a1cfcc-f36f-76e0-b21b-1b77f13e8ff2`。直接只读核验其本地 rollout：

`C:/Users/Windows/.codex/sessions/2026/11/12/rollout-2026-11-12T20-47-58-01a1cfcc-f36f-76e0-b21b-1b77f13e8ff2.jsonl`

- 第 10 行 `turn_context`：`workspace-write`、network enabled，`exclude_tmpdir_env_var=true` 且 `exclude_slash_tmp=true`。实际 `permission_profile` 仍包含 root read、workspace write 以及 `.git/.agents/.codex/.aws` 的只读规则。
- 第 18 行工具调用 `call_72bcffb136ac4159ba6436dd2ee8c9a6` 只请求当前 cwd 的 `hello.txt` 字节写入和校验，没有提升权限、扩大目录或改配置字段。
- 第 20 行同一 call_id 的原始工具输出：

```text
windows unelevated restricted-token sandbox cannot enforce split writable root sets directly; refusing to run unsandboxed
```

因此，两个 exclude 参数确已在真实模型回合生效，但不足以解决原生 `exec_command` 创建进程失败。此前 no-model `command/exec` 探针通过，不能替代这一完整权限策略下的原生工具验证。失败发生在 Codex 原生沙箱边界；当前证据没有定位具体哪条根规则触发，也没有证明升级或更换沙箱模式能修复。不能据此宣称 AGIS 已扩权或某个上游版本必有缺陷。

脱敏提取记录为 `.agis/hc11-authorized-20261112-r3/native-cli-policy-proof.json`。本轮未修改 Codex/Hermes 配置、权限、原生工具或全局 cwd，也没有退回无沙箱执行。

## 原 Hermes 会话回传

同一原生会话 `local-f62a6bea14a22b701a4fda39aa0d2f752aa9f83b25815bfaab0ef13b83365285` 中记录 `agis_capabilities`、一次 `agis_dispatch`、两次 `agis_wait`，最终正常返回明确失败汇总。批次、调用 ID、PID、manifest、无文件变化和未验收结论与主机状态一致。原回合约在 20:47:22 接收请求，20:49:18 结束。

回传后只读 inspect 原 admission `92bce0006bb84a07a535e35d37516aa4`，得到 `status=terminal`、`outcome=completed`、epoch 40、generation 1，Gateway instance 仍为 `7d317a59df324a02aeb3db0cb0c0d8f0`。该 inspect 未提交新 prompt。回合完成没有提升 dispatch/verification/adoption 状态；没有通过新 prompt 或手工代写补造成功。

## 清理与证据复核

- 已停止本轮测试服务；5201 无监听。
- Codex 直接进程 PID 25052 已不存在；原结果 `processExited=true`。`treeExitConfirmed=false` 保留，不宣称所有后代进程都已核实退出。
- 插件临时 `connection.json` 已撤销；未读取或输出其中凭证。
- 8 个冻结关键源文件 hash 均未漂移；本轮没有改产品代码或测试，没有提交、推送、安装、部署或重启 Windows。
- 独立只读复核 `hermes_extension_audit` 与主 Agent 复核一致：一次派发、一项实际执行、依赖阻断验收、原会话正确失败回传；可登记失败回传核验完成，不能给 HC-11 打通过钩。
- CLI stderr 自报 12816 tokens；不是主机计费证明，实际费用未知。

主要证据为 `contract.json`、`result.json`、`latest-job.json`、`native-receipt-proof.json`、`native-cli-policy-proof.json`、`call-chain.json` 和 `cleanup-proof.json`。`latest-summary.json` 的简易 `resultText/error` 字段为空，不用它判定成功；故障依据是 `result.json` 内结构化 worker failure 和原生 tool output。

本轮没有重复跑产品套件：8 个关键源文件未变，上轮完整 724/724 是离线回归证据，不能表述为本轮真实通过。Python 协议、完整桌面交互、成果采用和 OS 恢复本轮未执行。

## 下一步

先在不调用模型、不增加权限的前提下，将真实 rollout 的完整 `permission_profile` 与无模型探针逐项对齐，定位原生受限沙箱的策略兼容性。保持现有权限和 profile，不以追加模型调用或无沙箱方式规避失败。本轮新授权已执行并封存；任何新的真实执行按新工作另行明确，T-114/HC-11 和依赖它的 T-115 均未完成。
