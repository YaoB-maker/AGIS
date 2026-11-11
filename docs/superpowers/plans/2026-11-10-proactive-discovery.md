# Proactive Discovery Implementation Plan

> **For agentic workers:** Main agent implements scanner and integration inline; a disjoint worker implements the page. Use test-first and verification-before-completion.

**Goal:** AGIS 空闲时自己发现已有记录中的问题，提出可审查待办，明确确认后才执行。
**Architecture:** 独立 discovery 管理器读取结构化记录和原重试契约，保存候选及巡检配置；本地计时器只做扫描；API 将确认动作接回既有 jobs 管线。
**Tech Stack:** Node.js 原生 fs/crypto、HTML/CSS/JS、node:test。
**Spec:** docs/superpowers/specs/2026-11-10-proactive-discovery-design.md

## Global Constraints

规则与授权以设计为准；保留既有改动；不提交/推送/部署；扫描不调模型、不运行命令；预览不授权执行。

## Review Focus

- 候选或文件文本不能变成自动执行权限，确认必须重新读原契约。
- 证据变化与重复确认不能造成越权或重复工作。
- 忙碌/维护/暂停和后台复盘保持原生命周期语义。
- 链接、损坏记录、凭证和候选缓存不可被当作可信事实。
- 关闭/重启不留下计时器，开关与忽略状态保持。

### Task 1: Scanner and candidate store (main)

- [x] 新增 src/discovery.mjs、tests/discovery.test.mjs；先验证失败再实现。
- [x] 有界只读扫描、脱敏、结构化候选、去重与忽略、预览/确认/草稿、持久化定时配置。

### Task 2: Candidate page (worker)

- [x] 仅修改 src/web/ui.mjs、styles.mjs、新增 discovery.js、tests/discovery-ui.test.mjs；保留原页面 ID 与已有改动。
- [x] 按约定 API 实现状态、来源、忽略、预览确认、草稿、定时开关和窄屏。

### Task 3: Integration (main)

- [x] server 接入只读/配置/预览/提交路由，关闭计时器；jobs 暴露写入忙碌查询；app 接入视图和用户事件。
- [x] tests/discovery-http.test.mjs 验证确认前无任务、过期令牌、重复确认和主机拒绝。

### Task 4: Verification

- [x] npm test、独立审查、临时服务浏览器流程。
- [x] 空闲真实服务刷新；开启当前项目 10 分钟只读巡检并扫描一次，确认无额外业务工作或模型调用。
- [x] 更新说明/验收记录，清理临时服务。
