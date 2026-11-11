# Chat Workspace Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans; execute in this session, preserving existing changes.

**Goal:** 简化 AGIS 工作台、提供快捷模型选择和可关闭结果提醒。
**Architecture:** 保留现有服务与原生前端；在设置单文件里原子保存脱敏可列举的配置历史；界面状态仅影响展示。
**Tech Stack:** Node.js 20+、HTML/CSS/JS、node:test、浏览器。
**Spec:** docs/superpowers/specs/2026-11-10-chat-workspace-design.md

## Global Constraints

- 遵守设计记录中的规则版本、范围与验收标准；不提交、不推送、不部署。
- 保留未提交文件；不读取或打印现有密钥；不进行真实模型调用。
- 不改任务执行与验收契约；保留所有原接口和控件 ID。

## Review Focus

- 配置列表和响应不得泄露密钥；切换必须使用所选配置自己的密钥。
- 设置无效/未知选择不得修改现有文件；切换与新工作并发时重新检查 busy。
- 关闭提醒不能把新结果一起隐藏；轮询不能重置展开状态。
- 新菜单不遮挡发送/停止；键盘和窄屏可用。
- 原有历史恢复、附件草稿、停止及验收展示不回归。

### Task 1: Model configuration history

Files: src/settings.mjs, src/web/server.mjs, tests/model-profiles.test.mjs

- [x] 为配置历史、脱敏、完整切换、无效输入、历史上限和活动任务拒绝添加失败测试。
- [x] 扩展 getSettings/saveSettings，新增 selectModelProfile(cwd, id)，用 settings.json 单次原子写入；新增 POST /api/settings/select。
- [x] 运行针对性测试，确认通过。

### Task 2: Conversation layout and interactions

Files: src/web/ui.mjs, src/web/styles.mjs, src/web/app.js, tests/chat-workspace.test.mjs

- [x] 为提醒关闭/刷新/新结果/重开，模型选择失败/忙碌/不自动调用添加失败测试。
- [x] 调整布局与菜单，保留现有 ID 与生命周期。默认收起 inspector。实现模型加载选择和提醒持久化。
- [x] 运行前端交互测试及现有 UI 测试。

### Task 3: Verification

- [x] 运行 npm test；浏览器检查桌面、375px 和低高度窗口，验证菜单、提醒、详情、附件和模型流程。
- [x] 复查差异和独立审查，修复实质问题。清理本次临时文件，记录结果。

## Execution record

用户已授权整体修改，当前 Agent 直接完成；不增加过程审批。当前共享工作区是用户桌面客户端的源目录，本次在原目录更新以便客户端采用更改，不进行分支/提交操作。


## 验证结果

- 最终 `npm test`：211 项通过，0 失败，0 跳过。默认沙箱无法创建 Node 测试子进程，完整测试经授权提升运行；针对测试使用 `--test-isolation=none`。
- 浏览器实际检查 1440×900、375×740、1037×511：输入/发送按钮可见，无横向越界，模型菜单可见且未被裁切，详情可开关。
- 独立临时工作区使用注入的模拟 Agent 验证发送/停止、完整配置切换；未请求真实模型。提醒折叠、关闭、轮询后保持及重开已在浏览器与测试中验证。
- 独立代码审查发现的旧响应覆盖、切换期间补充、无效旧配置阻断修正均补充先失败后通过的测试；另补同运行新增同名结果和管理入口交错测试。
- 核验真实 5180 服务身份与全部任务已结束后重启本地服务，HTTP 200 已返回新输入框和可关闭提醒。真实运行记录保留。客户端自动唤起接口超时且未找到可控制窗口；用户可在客户端 Ctrl+R 刷新。
- 本次预览服务、临时工作区与挂起测试进程已清理。未提交/推送/部署，保留原有 model-relay 文档。
