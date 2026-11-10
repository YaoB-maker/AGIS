# Hermes Main Agent Implementation Plan

**Goal:** 让 Hermes 承担 AGIS 主控，保留现有执行和独立验收流程。

**Architecture:** 新增 Hermes 适配层和主控模块；管线可接收经校验的现成任务计划；网页复用当前 UI 和 SSE。

**Tech Stack:** Node.js ESM / Node 内置测试；外部 Hermes 安装；零新增 Node 依赖。

**Spec:** `docs/superpowers/specs/2026-11-09-hermes-main-agent-design.md`

## 约束

- 保留当前未提交的界面改动；在当前工作目录完成，不切换或覆盖这些文件。
- 不提交或推送，不修改个人助手的配置、记忆或凭证。
- 安装修复仅使用已授权范围，避免未经取证的重置与删除。
- 所有执行、验收和复盘失败可追踪，不能伪造成功。

## 任务

- [x] 修复并核实本机 Hermes 的启动入口和非交互调用方式。
- [x] 编写并运行失败测试：Hermes 结果、任务计划合法性、主控动作、复盘依据。
- [x] 实现适配层、专用 home 与主控接口，接通网页和管线。
- [x] 通过原有测试、新测试和限定路径真实任务，更新使用说明并清理临时文件。

## 验证与当前限制

2026-11-09：43 项测试通过。真实任务 `2026-11-09T10-38-10-hogv` 完成 Hermes 规划、Claude 执行、独立验收、记忆与技能写入；另一次真实反馈修订了过度泛化的经验。网页已验证主控标识、运行详情、经验状态和无控制台错误。

安装已修复；本机 CLI gateway worker 链路仍不可靠，因此接入直接使用已安装的 Hermes AIAgent 内核。当前 DeepSeek 网关在后续请求返回 HTTP 402（Insufficient Balance），新模型请求需恢复余额或由用户指定其他模型。没有自动切换模型。详见 `docs/hermes-main-agent-verification.md`。

## 基线

原有 28 项测试通过。当前执行环境限制 Node 测试子进程，因此日常验证使用 `node --test --test-isolation=none tests/*.test.mjs`；真实进程验证使用受批准的运行环境。
