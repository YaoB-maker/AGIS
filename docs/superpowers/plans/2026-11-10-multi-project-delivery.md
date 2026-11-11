# 多项目持续交付 Implementation Plan

已批准设计：../specs/2026-11-10-multi-project-delivery-design.md。主工程师负责任务调度、server集成、验收；独立worker负责工作区/采用、调用预算、UI，写范围不重叠。原文件基线在原checkout .agis/multi-project-implementation/source-baseline.json。实现工作区为Codex受管worktree，复制全部当前源码但不复制凭证/状态。

- [ ] 工作区：Git根注册、独立快照、脏基线、冲突采用、预览生命周期、失败测试与回归。
- [ ] 预算：全局2调用信号量、AsyncLocalStorage调用归属、落盘预留/结算、原生与Hermes完整覆盖。
- [ ] 调度：项目/目标持久状态、批准版本、阶段依赖和持续推进、最终独立验收、恢复与停止。
- [ ] API/UI：保留原单项目接口；新项目/目标API与幂等；独立总览、详情、交付、采用。
- [ ] 验收：npm test、双Git演练项目mock完整闭环、浏览器、独立审查；真实调用等待单独批准。

Ruling：实现先在受管worktree完成，整合时逐文件检查原源哈希，原checkout有后续变动则不覆盖。无需把现有未提交工作提交为临时commit。
Ruling：首版默认Git项目；非Git明确拒绝。启动时不自动复制任何真实项目或调用付费模型。
