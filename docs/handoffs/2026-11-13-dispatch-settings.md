# 派发设置任务与真实派发链验收记录（2026-11-13）

## 契约与授权

- 任务来源：用户批准的两步计划（发布8处修复并实现“派发设置”，由Hermes派给Codex与Claude走完整 HC-11 链）。
- 契约快照：`.agis/dispatch-settings-20261112/contract.json`（status=prepared，基线 674648c，规则 SHA256 与 PROJECT_STATE 登记一致）。
- 主机授权：`host/.agis/native-dispatch-authorization.json`，id=workspace-settings-dev-20261112，allowedAdapters=[codex,claude]，maxCalls=2，verificationPolicy=session，工作开始时冻结，未扩预算。
- 工作区：独立克隆 `.agis/dispatch-settings-20261112/workspace`（HEAD 674648c）；服务从 clone 代码以 host 为工作台根目录运行（127.0.0.1:5204）。

## 本轮新增后端（主机侧完成，先于派发）

- 新增 `src/workspace-dispatch-settings.mjs`：按工作区存取派发设置（存工作台 `.agis/workspace-dispatch-settings/`，按 realpath 哈希键，工作区大小写不敏感），保存时经 `normalizeDispatchPath` 校验相对路径与链接，经 `normalizeNativeAuthorizationPolicy` 冻结主机授权（id=workspace-<hash16>，policyHash 稳定，显式停用与启用可区分）。
- `src/web/server.mjs`：GET/PUT `/api/dispatch-settings`；未选工作区 409；legacy 全局授权存在时只读（PUT 403）；写请求沿用 request-trust 会话令牌。
- `src/jobs.mjs`：原生工作提交时按所选工作区快照授权，写入 job 与 native context（随 job 记录持久化，重启可恢复），读取失败按未授权处理。
- `src/native-dispatch-runtime.mjs`：无 legacy 授权时按 job 快照派发授权，有 legacy 授权时沿用原行为。
- `src/dispatch-contract.mjs` 导出 `normalizeDispatchPath`；`src/native-authorization-policy.mjs` 导出 `normalizeNativeAuthorizationPolicy`（allowDisabled 支持）。
- 测试：`tests/workspace-dispatch-settings.test.mjs`（4项）与 `tests/dispatch-settings-api.test.mjs`（3项）先行定义契约；实现后 clone 定向 22/22 通过（修复了 acceptance 必须为数组、可用适配器须过滤 nativeDispatch.supported 两处）；开发树完整回归 738/738（基线 731 + 新增 7）。

## 真实派发链终态（本地时间 2026-11-13 凌晨）

- job 41ba1453-1fde-4556-9f80-6121d87af9b9，nativeSession local-b6cb17d55c96d05497b0a5960350c0046c6366aa922f83b9155ccf74c4ffacc2，终态 succeeded（Hermes 回合完成并如实汇报）。
- 批次 ec0507f7-906b-4444-9f68-4224b1e848d0：verificationStatus=failed。真实失败判定完整落账——这验证了 r5 归一化缺陷修复（失败 verdict 不再被丢弃），但 HC-11 需要 pass 回执，仍 OPEN。
- implement（codex，invocation 04a07e49-fe90-41ea-b935-cbddf0ea33ce）：succeeded；文件快照仅 4 个授权文件（ui.mjs/app.js/styles.mjs/dispatch-settings-ui.test.mjs）。执行者报告普通隔离因 Windows spawn EPERM 改用 --test-isolation=none 后相关测试通过。
- verify（claude，invocation 00c0bc3a-d6e0-4e46-84ec-42c1422b54d1）：verdict=fail。静态核对（菜单、表单 GET/PUT、错误提示、只读、工作区隔离、授权冻结、越界拒绝）未发现缺陷；独立运行 node --test 在 Bash 与 PowerShell 下均被 Claude 侧权限门控（This command requires approval）拦截，无独立测试退出码，按“证据不足必须判 fail”如实返回。
- 证据：evidenceRef sha256 c4f3d405dfabf5be149bf6a593a5433747b14d5e0ca919c09af3d2339cef38ad（dispatch_verification，2843 字节）；原始记录保留于 latest-summary.json、job.json 与 host .agis/dispatch/state.json。

## 主机侧复核（非独立验收，仅补充证据）

- 复核运行 4 个测试文件（--test-isolation=none）：27/27 通过，0 失败（后端/契约 22 + UI 回归 5）。执行者自称 29/29 与复核计数 27 不一致，按复核计数登记；差异可能来自计数口径，不影响本轮判定。
- UI 改动抽查：菜单项、对话框、Agent 多选、路径 textarea、调用上限、状态区与样式沿用现有 dialog 模式，未发现越界文件改动。

## 清理与封存

- 服务已停止，端口 5204 无监听，plugins/agis-dispatch/connection.json 不存在；host .agis/workspace.lock 为已死亡进程（pid 73680）残留，确认后删除；clone 内空目录 .tmp-tests 已删除。取证 .agis/dispatch-settings-20261112/cleanup-proof.json。
- 2026-11-13 经用户批准后提交推送开发分支（feat 与 docs 两笔提交）；部署未执行。

## 结论与下一步

- 派发设置功能已实现且主机侧测试全部通过；独立验收因验收 Agent 测试执行权限门控无法完成取证而如实判 fail，不得宣称整项功能已通过独立验收。
- HC-11 仍 OPEN：本轮取得修复后首个真实终态回执（失败方向），仍缺 verificationStatus=pass 与同一发起 Hermes 会话成功汇总。
- 建议后续：为验收任务提供可运行测试的权限路径（如 Claude 命令白名单允许 node --test，或改由主机执行测试并把输出作为只读证据传给验收任务），再以新冻结授权（各 1 次）发起新批次采集 pass 回执。
