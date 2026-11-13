# T214 原生上下文与目录恢复

本轮实现本地执行恢复；真实 Hermes 工具启用、模型调用、操作系统重启验收和 T215 采用事务均未执行。

## 冻结与对账

- 范围和规则摘要存 `.agis/t214-20261113/native-scope.json`，包含规则/计划 SHA-256；状态和运行凭证不提交。
- `native-tool-runtime.mjs` 在开始原生回合前冻结 job/request、selectedWorkspaceRoot/workspaceRoot、authorization、ownerPid/runtimeInstance；原会话握手后保存 nativeSession 和 admission 的实例、epoch、generation。上下文保存在 `.agis/native-hermes/contexts/<sha256(jobId)>.json`，每次更新前保留独立原件备份，未保存 toolToken。
- 导出 `reconcileNativeWork({cwd,jobId,inspectNative})`，运行时同时提供 `runtime.reconcileNativeWork(jobId,{inspectNative})`。返回 `{jobId,requestId?,status,processReleased,reasonCode,proof?}`。仅查询冻结的原 admission；任何会话、实例、代次、目录漂移、损坏、缺失或检查中元数据变化均保持 unknown，不恢复工具凭证或重发 prompt。
- `jobs.reconcileNativeWork(id,reconcile)` 是可信主机包装。仅确认原回执 terminal 且 processReleased 时释放对应 unknown 租约，保存结构化 recovery；未知旧工作阻止接收新的工作，幂等查询同 requestId 仍返回原记录。
- 正常入口 `POST /api/jobs/:id/reconcile` 需要独立 `x-agis-ui-token`，拒绝工具 token；只接受空体或 `{}`，不接受用户提交 proof/PID/generation。无新会话和模型调用。该入口仅对账，不把原生终态等同 AGIS 独立验收通过。

## 停止、目录与问题证据

jobs 启动备份原元数据，保留 originalStatus/originalPhase/requestedStop，把旧执行租约记 unknown。projects 对 stopping/pausing 保留请求；未闭合的原进程记录即使 PID 已消失也不能证明执行树退出，记录 processChecks 并保留 unknown 写租约。已有 closed 证据才可结束原租约。

原生桥接器收到 host 冻结的目录选择后，在启动桥接进程前核对实际选择；漂移时启动/提交次数为零。旧 settled generation 不删除当前问题；gap 期间拒绝回应，原快照核对成功后才能继续。原 admission、问题 generation、被拒绝的旧 settled 和 gap/reconciled 原始证据持久保留。

## 验证

- 新增 `tests/native-context-recovery.test.mjs` 20 项，主要缺口均先观察 RED 再实现 GREEN：冻结上下文缺失、目录漂移、旧 settled、停止恢复、正常 HTTP 路由、身份大小写、检查期间元数据改变、旧 PID 消失。
- 原生/目录/jobs/projects/生命周期/生产入口联合专项 75/75 通过；最后追加旧 PID 消失保持未知后，原生恢复与 projects 回归 43/43 通过。
- Python 纯离线协议：`python tests/test_hermes_gateway_protocol.py` 11/11；`python tests/test_native_recovery_protocol.py` 19/19。
- Python gap 回归曾因 AST 测试中 state=None 出现一次 AttributeError，已修复为兼容空 state，以上两组重新通过。
- Node 使用 `--test-isolation=none` 避免当前环境 spawn EPERM；最终全量 `npm test` 766/766 通过、0 失败/取消/跳过（`.agis/t214-20261113/full-test.log`，收尾复核重跑一致）。未运行真实 Gateway 或模型；未安装插件。

## 边界

没有冻结上下文或原 admission 的旧记录只返回 unknown，不推断恢复身份。原进程记录缺少 closed 证明时保留限制，不能凭 PID 查询消失就认定整个执行树释放。真实恢复工具启用和 OS 重启需要后续授权验收。
