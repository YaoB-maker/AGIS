# AGIS v0.2 Reliable Delivery Implementation Plan

> 已被[Hermes主控/AGIS分发计划](2026-11-12-hermes-dispatch.md)替代。此文件仅保留历史方案，不再作为下一步任务入口；原修复项已映射进新版主链路。

> For agentic workers: use superpowers:executing-plans for implementation; review independently at the end. TODO.md is the only task status source; this plan defines steps without duplicate completion checkboxes.

Goal: 修复11项复审问题，将现有工作台收敛到可核验的可靠交付。

Architecture: 沿用Node ESM、Python bridge、JSON持久状态和WebView2。主机统一控制可信请求、执行租约、接力与验收签发；不重写Hermes或引入数据库。

Tech Stack: Node>=20, Python bridge, Windows WebView2, no additional runtime dependencies.

Spec: docs/AGIS-开发需求文档-2026-11-11.md；问题依据 docs/reviews/AGIS-项目复审与开发建议-2026-11-11.md。

## Global Constraints

- 当前规则版本/hash登记于PROJECT_STATE.md；不重写旧契约和历史验收。
- 全局冲突写入串行；原生deadline=null；旧管线显式预算保留。
- 不覆盖用户改动；不自动提交、推送、部署或安装；本地mock与真实验收分别报告。
- 严格身份与会话主机核验保持不同等级，工作开始冻结，不在失败后降标。
- 每任务先写失败回归、确认行为失败、最小实现、针对回归、审查，再更新TODO与日志。

## Review Focus

- 原生会话失联不是终止；停止未知时，刷新、重启及换目录不能绕过写租约。
- 提交与保存回执之间崩溃不能重发prompt；无权威查询时保持unknown。
- 身份未知不能让模型自己填写可信标记，也不能先执行再必然拒绝验收。
- 所有验收模式签发同一个被检查的文件版本；排除目录是证据边界，不是隔离证明。
- 采用部分成功后保留逐文件事实，不能以新requestId重做并覆盖后来编辑。

## 设计与闸门

需求闸门：复用现有FR/AC/T，不增加外部平台或无人值守权限；真实任务缺少预算暂阻塞其依赖任务，独立本地开发可继续。

架构闸门：公共守卫和数据契约先明确，避免server、jobs、projects重复维护相反状态。执行未知租约通过结构化字段表示，不能从自然语言错误推断。

AI闸门：只附着既有Gateway；profile和权限不改；接力只处理余额不足且每工作每角色至多1次。离线协议测试不调用真实服务。

实施方式建议：当前Agent连续实现，有必要时委派独立只读审查。实施前采用独立开发工作区保留快照；其位置与创建在计划确认时一并确认。

## T-002 可信请求与脱敏

接口：新增公共请求守卫，服务收到写请求先核验Host/Origin/内容类型和应用会话标记；返回稳定4xx，业务submit不得被调用。对受支持CLI提供独立显式认证，前端统一api包装携带标记；启动器和桌面壳调用需同步，不用URL传凭证。

步骤：先在tests新增text/plain跨站与合法调用对照、全部native_request字段合成凭证测试；运行观察失败；在server入口与native事件公开边界修复；运行HTTP/上传/桌面/原生回归，确认合法路径仍可用。

产出：FR-10/11；文件见TODO。身份、路由、审批和采用所有写入口都复用守卫，不能只修/api/jobs。

## T-003 原生协议恢复

接口：bridge增加只读对账模式，输入持久session/admission/input身份，输出结构化回执及待决问题；不提交新prompt。正常submit前核验实际cwd。replay_gap后取snapshot并按prompt/generation同步。

步骤：构建真实Python bridge+fake transport测试，不启动Hermes；覆盖cwd漂移、回执丢失、pending问题缺口、重复/过期回答；先失败再修复；运行Python和Node原生回归。

提交前持久化意图，绑定requestId/inputId与输入指纹；同ID同内容复用，同ID不同内容返回request_conflict。专门测试submit前、外部已接收但admission保存前、保存后、终态保存前四个窗口；本地记录不完整不能自动重发。

约束：Gateway没有可靠查询能力的窗口返回execution_unknown，不能自创成功或重新提交。

## T-004 租约与停止

依赖T-003只读对账接口。持久lease记录ownerWorkId、root、externalIdentity、state、releaseEvidence；busy同时包含running/stopping/reconciling/unknown。jobs与projects共用主机互斥，读历史不受影响。

步骤：先复现stopUnconfirmed后submit、stopping崩溃恢复、原生waiting_user重启与跨入口写入；最小实现租约、恢复迁移、终态事件和停止对账；运行取消、jobs/projects恢复及工作区HTTP回归。

兼容：旧记录未知不改成成功，优先恢复用户stop/pause意图；不杀未核验身份的PID或全局Gateway。

首次迁移前备份元数据并生成迁移清单；损坏记录保留原件、只限制对应工作，不清空全局历史。迁移每步可重复核对，失败保持旧数据可读并保留写门禁；T-009验证这些故障窗口。

## T-005 接力账本

接口：工作级roleRelayUsage由主机持久化；所有角色调用同一relayDecision，候选选择前检查enabled/maxHops/remainingBudget/used。子任务与阶段共享冻结规则及消耗，不再传独立空relays数组。

步骤：0上限备用调用次数=0、多任务一次累计、重启不重置、auth/network/timeout不接力失败回归；修复公共决策与verify绕过；运行全部model-relay和预算测试。

## T-006 身份与manifest

接口：可信适配器提供实际调用身份与来源证据，主机绑定后冻结；缺失严格身份能力在writer前返回结构化阻断。业务manifest含规则/契约版本、路径/hash/size、排除项与完整性。

步骤：先测普通规划无executionSource、缺能力writer=0、可信适配器可验收；再测identity/session/最终/恢复验收器修改增删文件均不可pass；统一主机验收前后快照，签发manifestHash；执行管线、最终独立性、范围测试。

不把提示词只读当守卫；不根据模型自述把identityVerified改为true。可写临时测试输出须提前声明且不得包含交付业务文件。

## T-007 采用事务

接口：采用前持久化adoptionId/requestId/deliveryHash/contractRevision/源预检；恢复读取现有底层采用日志，对账后补目标状态；页面刷新查询原操作。

步骤：先测源写完但goal保存前崩溃、旧请求重放、源/成果漂移和部分采用；最小修改manager与UI；沿用底层逐文件冲突保护，运行workspace和projects HTTP回归。

## T-008 模式与完成语义

接口：能力接口返回mode/version/limits/verificationLevel/supportedOperations，规则面板与契约共用来源；原生回合completed不显示独立验收通过。身份接口增加build/protocol/instance，保持启动器兼容检查。

步骤：新增模式、暂停、预算说明、旧协议、巡检只读与候选经验测试；更新UI和使用文档；验证键盘、窄屏、低高度及桌面调用。前序改动稳定后才更新说明，不通过改文案掩盖缺陷。

## T-009 整体验证

运行npm test及Python协议测试、git diff --check、接力结构与文档一致性检查；独立审查R-01至R-11逐项关闭依据。发现问题按复现→修复→回归处理；只通过本地部分不得称v0.2已验收。

负责需求第6节非功能验收：至少100个合成事件测更新P95、无模型查询P95、停止/回应1秒接收、健康Gateway对账10秒目标（超时仍保留门禁）、100次合成故障循环、容量截断及最低Node版本。涉及真实Gateway/桌面环境的测量依赖T-010，不以离线结果替代；真实小任务连续5次也归T-010。

负责第9节迁移验收：旧schema、缺失/损坏记录、迁移中断、旧UI协议不匹配、回退后存在用户后续改动。验证旧记录不升级为pass、不清空历史、不重新派发、不覆盖用户文件；未完成此组测试不得标记整体验证通过。

## T-010 真实闭环

等待用户确定预算、可信执行/验收身份、目录和重启窗口。临时Git项目验证真实读取/开发、提问、停止恢复、独立验收、预览采用及源冲突；每步保存实际回执，不用主Agent代写结果冒充AGIS自主完成。

## 迁移与回退

schema字段增量迁移；保留旧记录和原始证据；活动旧工作先对账再解锁。回退只恢复本版受控代码与元数据转换，不覆盖用户后续改动。记录实际失败与未执行项。

## 执行前待确认

确认此计划与独立工作区方式后开始产品实现；真实模型与操作系统重启独立确认，不阻断本地任务。计划不包含自动提交/推送；GitHub快照保持原提交可回溯。
