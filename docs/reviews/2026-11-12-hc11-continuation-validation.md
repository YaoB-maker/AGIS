# T-114 接续核验：Codex 沙箱候选修复

日期：2026-11-12。结果：离线回归通过；真实 HC-11 仍为 OPEN。

## 范围与基线

用户在当前聊天要求“那你继续吧”。恢复检查确认当前聊天目录是旧快照 `22339dd`，实际开发工作区为 `C:/Users/Windows/.codex/worktrees/agis-hermes-dispatch/AGIS`，分支 `codex/hermes-dispatch`，HEAD `9eaca79`。原开发聊天 `01a1ca9c-fffc-71f2-95ee-dd6a37e6d374` 已中断且处于 idle。本轮保留其 `src/adapters/codex.mjs`、`tests/process-cancellation.test.mjs` 两处未提交修改，没有重做已完成的 T-102 至 T-113，没有提交、推送或新增模型调用。

项目规则 SHA-256：`37AD45603C473C9BC2F9B89967079F72C8CF9633B72CC8D7EC105FB0F761038A`。本轮契约与无模型证据保存在 `.agis/hermes-dispatch-continuation-20261112/`。

## 原真实失败记录

直接读取 `.agis/hc11-real-20261112-outside/.agis/dispatch/state.json`，没有改写原记录：

| 批次 | 执行结果 | 独立验收 | 原工作调用账本 |
|---|---|---|---|
| `9bb83730-c899-4667-b70f-663b74149157` | `t1=failed`，`task_budget_exhausted`，180464 ms；PID 77860 的退出及进程树清理已记录 | `v1=failed`，`dependency_failed`，Claude 未启动；`verificationStatus=not_verified` | `callsUsed=2` |
| `36e09a43-42a8-4aa6-bfcd-699094f3a330` | `t1=failed`，`task_budget_exhausted`，180492 ms；PID 68644 的退出及进程树清理已记录 | `v1=failed`，`dependency_failed`，Claude 未启动；`verificationStatus=not_verified` | `callsUsed=2` |

上一聊天中的工具诊断记录为 Windows sandbox `cannot enforce split writable root sets`。该原始错误不能仅靠派发终态中的 `task_budget_exhausted` 推断；本轮没有在相同原生 `apply_patch` 路径重新复现它。两个原冻结授权均为 `maxCalls=2`，本轮不重置旧账本或静默续调。

## 候选修复与独立复核

已有未提交修改为 Codex 子调用传入：

```text
-c sandbox_workspace_write.exclude_tmpdir_env_var=true
-c sandbox_workspace_write.exclude_slash_tmp=true
```

现有新增测试仅验证参数确实传入。独立只读审查 `hermes_extension_audit` 确认参数有效，但指出不能据字符串断言宣称根因已关闭。

AGIS 实际解析的 CLI 是 `C:/Users/Windows/AppData/Local/OpenAI/Codex/bin/9e1da79431da526b/codex.exe`，版本 `0.167.0-alpha.4.1`；PATH 的 npm CLI 为 `0.167.2`。本轮有效配置探针使用前者。

探针实际从原聊天工作区运行：`C:/Users/Windows/Documents/deepseek-harness/default-workspace/AGIS`；实际探针 cwd 是该目录下 `.agis/hermes-dispatch-continuation-20261112/sandbox-workspace`，与两次真实 HC-11 cwd 不同。开发工作区的证据文件是归档副本，不能视作在开发工作区原地运行。复现可在原聊天工作区执行 `node .agis/hermes-dispatch-continuation-20261112/probe-codex-config.mjs` 与加上 `--exclude-temp` 的同一命令；脚本自行建立临时 probe 目录。

通过该二进制的临时 stdio `app-server`，只调用 `initialize`、`config/read` 与 `command/exec`，不创建聊天或模型回合，不修改用户配置；配置响应只记录沙箱白名单字段：

| 变体 | 生效配置 | 无模型写入 |
|---|---|---|
| baseline | `workspace-write`，`unelevated`，两个 exclude 为 false，额外根为空 | `command/exec` 成功，固定标记写入、退出 0 |
| exclude-temp | 相同模式和网络设置，两个 exclude 为 true，额外根仍为空 | 相同固定标记写入、退出 0 |

这证明两个参数进入了实际配置，并且候选配置可运行本地沙箱命令；由于 baseline 也能通过该入口，**不能证明原生 `codex exec` 的 split-roots/apply_patch 故障已经修复**。必须以后续原会话实际工具闭环确认。

诊断中还观察到：`sandbox -C` 要求 `-P`，命名权限配置的成功不能替代继承配置验证；不带 `-C` 的 standalone sandbox 可启动，但 .NET 写法受到 `ConstrainedLanguage` 限制，标准 cmdlet 写入也被拒绝。未放宽权限或修改 sandbox 实现。这些尝试不作为 HC-11 成功证据。

[OpenAI 配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)说明两个 exclude 字段分别排除 `/tmp` 和 `$TMPDIR`；[App Server 文档](https://learn.chatgpt.com/docs/app-server)说明 `command/exec` 不创建 thread/turn。它们只支持配置语义与探针选择，不代替当前机器的运行证据。

## 本轮验证

- `node --test tests/process-cancellation.test.mjs tests/native-dispatch.test.mjs`：23/23 通过，0 失败。
- `npm test`：Node `v24.19.0`，724/724 通过，0 失败、取消、跳过，72.4255275 秒。日志 `.agis/hermes-dispatch-continuation-20261112/npm-test.log`。
- `node probe-codex-config.mjs` 与 `node probe-codex-config.mjs --exclude-temp`：上述同目录证据脚本分别产生两份 JSON，均退出 0，模型调用为 0、创建聊天为 false。
- 独立源码核验：T-102 记录的 14 个 Hermes 源文件 SHA-256 与当前相同；已安装插件两文件与开发工作区一致；未读取连接凭证。
- Python 协议、本轮真实模型/执行/验收、完整 WebView2 交互、Windows 重启：未执行。历史通过记录继续保留为历史。

## 下一步与限制

HC-11 保持 OPEN，T-114 不打完成钩。真实重试须建立新的明确工作与预算，保留这两批失败记录，不更改原验收标准。建议最小新契约仍为 `codex` 执行 1 次、`claude` 独立验收 1 次，每项最多 180000 ms，总调用最多 2；仅允许 `hello.txt`，原始字节精确为 `AGIS_HC11_OK` 且无换行。原生 Hermes 必须自行完成 `agis_capabilities → agis_dispatch → agis_wait/status` 与原会话汇总；主 Agent 不代写成果或手工补造回执。新调用预算未明确前，只继续离线准备。


独立文档复核：hermes_extension_audit 指出探针运行目录与归档位置须分开登记，已补正；未把无模型探针当作 HC-11。接力检查器 16 项结构通过；git diff --check 退出 0（仅换行提示）。临时标记文件已删除，保留必要的证据 JSON、脚本及日志。
