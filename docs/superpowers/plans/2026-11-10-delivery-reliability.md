# Delivery Reliability Implementation Plan

> **For agentic workers:** Execute inline with a disjoint artifact worker; use test-driven-development and verification-before-completion.

**Goal:** 尽快交付已验收结果，复盘单独运行，产物可见且配置/规划状态清楚。
**Architecture:** 主控返回可选 learning 后台工作描述，jobs 管理其独立状态、取消、预算与前后台互斥；精简规划上下文，保留原契约。产物取证与状态说明使用独立接口。
**Tech Stack:** Node.js 20+、原生 JS/HTML/CSS、node:test。
**Spec:** docs/superpowers/specs/2026-11-10-delivery-reliability-design.md

## Global Constraints

规则与授权同设计记录；不提交/推送/部署，不回显凭证，保留所有已有工作。不自动换模型，不改原运行验收标准。

## Review Focus

- 交付结束与后台清理、下一项写工作之间的竞态。
- 停止/服务关闭/重启/经验恢复期间后台进程和项目锁的归属。
- 复盘统计文件不误报学习成功，错误不污染已验收结果。
- 明确授权路径的取证不能授权未观察路径或读取内部凭证。
- 新状态经事件、持久化、刷新和界面一致呈现；超时清理不丢历史。

### Task 1: Artifact evidence (worker)

Write scope: src/guard.mjs、src/orchestrator.mjs、src/artifacts.mjs，以及对应新增 tests/artifact-scope.test.mjs。接口与主 Agent 单独约定。

- [x] 先失败测试覆盖明确 demo-workspace 文件、无证据原因及内部路径保护。
- [x] scoped snapshot 纳入明确文件范围；产物可用性说明独立于读取授权。
- [x] 针对测试通过，报告导出接口供主 Agent 接入。

### Task 2: Delivery and reflection lifecycle (main)

Files: src/main-agent.mjs、src/jobs.mjs、src/reflection.mjs、src/policy.mjs、src/web/server.mjs、相关测试。

- [x] 先测试交付不等待复盘、简单任务跳过、前台取消后台并等待清理、关闭/停止/重启/恢复互斥和统计变化。
- [x] 实现后台契约与状态；原工作 deadline 约束复盘；保留原交付终态。
- [x] 相关生命周期测试通过，更新有意改变的旧复盘测试。

### Task 3: Planning and interface (main)

Files: src/planning-context.mjs、src/main-agent.mjs、src/adapters/hermes.mjs、src/web/app.js、ui.mjs、styles.mjs。

- [x] 测试历史压缩、当前请求/规则保留、真实等待进度清理以及独立复盘状态不阻塞发送。
- [x] 接入产物说明；展示规划耗时、交付/复盘独立状态和执行器配置范围。
- [x] 针对测试和真实浏览器检查。

### Task 4: Integration verification

- [x] npm test；独立审查实质竞态与路径保护。
- [x] 核对空闲服务身份后刷新本地服务，运行一项受限真实任务复测；不增加自动重试预算。
- [x] 新记录对比旧实测，更新使用说明，清理临时文件。

## Execution ledger

- Setup: 当前用户已批准四项改进；原工作区含未提交改版和说明，保留。测试与浏览器预览使用临时目录；真实服务有活动工作时不重启。

- Task 1 complete: scoped demo-workspace evidence and structural preview reasons; worker tests and full regressions passed.
- Task 2 complete: independent bounded learning queue; preemption waits for cleanup; restore/amend/close share maintenance exclusion; persistence failures cannot negate delivery or strand queue; cancellation retains audit versions.
- Task 3 complete: prompt compression, measured progress, native startup separation, source labels, independent learning controls, legacy unobserved explanations. Browser checked desktop and 375×511.
- Task 4 complete: npm test 255/255. Independent review found 3 issues, all reproduced RED and fixed GREEN; reviewer found no remaining P1/P2. Real job 1c1fd9e2-ddf8-43c8-b4b5-187c5788c99c / run 2026-11-10T08-58-06-kp6i passed independent Claude verification, 9 tests and extra host assertions; 2 previewable artifacts; simple reflection skipped; total 207s vs baseline 386s. Planning 138s vs 147s remains slow. Temporary preview service/workspace cleaned. No commit/push/deploy.

- Final coverage check: restored the pre-existing tests/delivery-http.test.mjs unchanged; moved new HTTP tests to tests/delivery-background-http.test.mjs. Final npm test 255/255; original test diff is empty.
