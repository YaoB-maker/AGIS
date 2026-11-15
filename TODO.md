# AGIS 开发任务（Hermes主控 / AGIS分发）

版本0.2，2026-11-12。唯一开发任务状态源；业务运行状态仍以.agis结构化记录为准。旧待办已由新编号替代，旧T-001保留其文档完成事实，不代表新链路已实现。旧清单存档：.agis/hermes-dispatch-plan-20261112/previous-todo.md；旧新任务映射见DEVLOG。

- [x] T-001 旧可靠交付方案基线审查（历史完成）
  类型: 文档
  依赖: 无
  文件: 旧可靠交付计划和接力记录
  验收: 旧方案文档审查事实保留，不作为新方案实现证据
  验证: 历史文档审查
  结果: REVIEWED
  证据: docs/reviews/2026-11-12-reliable-planning-review.md

- [x] T-101 重规划与职责基线
  类型: 文档
  依赖: T-001
  文件: docs/superpowers/specs/2026-11-12-hermes-dispatch-design.md, docs/superpowers/plans/2026-11-12-hermes-dispatch.md, TODO.md, PROJECT_STATE.md
  验收: HD-01至11、HC-01至11覆盖，现状/计划分离，独立文档审查
  验证: 内容审查、链接和接力结构检查
  结果: REVIEWED
  证据: docs/reviews/2026-11-12-hermes-dispatch-planning-review.md

- [x] T-102 核验原生Hermes工具接入能力
  类型: 文档
  依赖: T-101
  文件: tools/hermes-gateway.py, src/native-hermes.mjs, docs/reviews/hermes-dispatch-capabilities.md
  验收: 有本机工具加载/回执/取消证据和明确接入方案，不假定Gateway支持动态工具
  验证: 只读源码和本地配置结构核验，不读出凭证或调用模型
  结果: REVIEWED
  证据: docs/reviews/hermes-dispatch-capabilities.md

- [x] T-103 冻结分配协议与能力目录
  类型: 开发
  依赖: T-102
  文件: src/dispatch-contract.mjs, src/adapters/registry.mjs, tests/dispatch-contract.test.mjs
  验收: HD-01/03/04；范围、父工作归属、依赖、身份、预算和错误码明确
  验证: 非法Agent、伪session、循环依赖、预算与任务契约RED→GREEN
  结果: PASS
  证据: docs/reviews/2026-11-12-dispatch-contract-validation.md

- [x] T-104 实现无模型派发与持久回执
  类型: 开发
  依赖: T-103
  文件: src/dispatch.mjs, src/dispatch-store.mjs, tests/dispatch.test.mjs
  验收: HD-01/04；HC-01/02/03/07；plannerCalls=0，指定适配器直达
  验证: 幂等四窗口、重复ID冲突、结果状态单元与集成测试
  结果: PASS
  证据: docs/reviews/2026-11-12-dispatch-service-validation.md

- [x] T-105 实现可信工具/API入口与脱敏
  类型: 开发
  依赖: T-104
  文件: src/web/dispatch-api.mjs, src/web/server.mjs, src/diagnostics.mjs, src/native-hermes.mjs, tests/
  验收: HC-09；FR-10/11；R-04/05关闭，合法CLI/浏览器可用
  验证: 跨站、伪工具调用、合成凭证、HTTP/附件/桌面兼容RED→GREEN
  结果: PASS
  证据: docs/reviews/2026-11-12-request-trust-validation.md

- [x] T-106 复用已有Codex/Claude原生适配器
  类型: 开发
  依赖: T-104
  文件: src/adapters/, src/process.mjs, tests/
  验收: HD-05/09；已有原生配置不变，取消能力与身份可信度如实呈现
  验证: 假CLI、真实本地子进程取消、身份缺失writer=0，不调模型
  结果: PASS
  证据: docs/reviews/2026-11-12-native-dispatch-validation.md

- [x] T-107 贯通父子调度、停止与累计预算
  类型: 开发
  依赖: T-104, T-106
  文件: src/jobs.mjs, src/execution-leases.mjs, src/dispatch.mjs, src/agent-budget.mjs, src/model-relay.mjs, src/model-routing.mjs, src/pipeline.mjs, tests/
  验收: HC-05/06/07/08；父等子无死锁，写串行，接力0/1跨批累计，R-06关闭
  验证: 父停止传播、cancel未知、跨入口写、越预算、无隐式重规划/改派测试
  结果: PASS
  证据: docs/reviews/2026-11-12-parent-child-dispatch-validation.md

- [x] T-108 接入原生Hermes可调用AGIS工具
  类型: 开发
  依赖: T-102, T-105, T-106, T-107
  文件: tools/hermes-agis-plugin/, src/native-tool-bindings.mjs, src/web/dispatch-api.mjs, tests/
  验收: HD-02；沿用原profile，工具调用回执归原会话，不创建替代Agent
  验证: 真实Python工具+fake transport协议测试；配置启用方案单列
  结果: PASS
  证据: docs/reviews/2026-11-12-native-tools-validation.md

- [x] T-109 将进度与结果回传原Hermes调用链
  类型: 开发
  依赖: T-108
  文件: 工具薄客户端, src/dispatch.mjs, src/native-hermes.mjs, tests/
  验收: HD-06/08；HC-04；有界wait可续读，不新增prompt/会话，失败交Hermes决策
  验证: wait超时、事件缺口、重复结果、待用户问题与终态协议测试
  结果: PASS
  证据: docs/reviews/2026-11-12-result-return-validation.md

- [x] T-110 恢复父子任务和目录/回执绑定
  类型: 开发
  依赖: T-107, T-109
  文件: src/recovery-backup.mjs, src/native-recovery.mjs, src/jobs.mjs, src/execution-leases.mjs, src/projects.mjs, src/chat-workspace.mjs, src/native-hermes.mjs, tools/hermes-gateway.py, tests/
  验收: HC-02/03/06；FR-02至06；R-01/03/07/08关闭
  验证: cwd漂移、四窗口、stopping、Gateway实例变化、迁移备份/损坏/回退测试
  结果: PASS
  证据: docs/reviews/2026-11-12-native-recovery-validation.md

- [x] T-111 独立验收、manifest与采用对账
  类型: 开发
  依赖: T-106, T-107, T-110
  文件: src/guard.mjs, src/orchestrator.mjs, src/verifier.mjs, src/pipeline.mjs, src/project-runtime.mjs, src/projects.mjs, src/execution-leases.mjs, src/web/projects.js, tests/
  验收: HC-10；Hermes选验收角色，主机不变性/独立性检查；R-02/10/11关闭
  验证: 所有模式验收改文件拒绝、身份预检、交付版本绑定、采用冲突及三个落盘崩溃窗口RED→GREEN
  结果: PASS
  证据: docs/reviews/2026-11-12-independent-verification-validation.md

- [x] T-112 展示Hermes到Agent的完整调用链
  类型: 开发
  依赖: T-109, T-110, T-111
  文件: src/web/, README.md, docs/, desktop/
  验收: HD-10；FR-01/12/13/14；R-09关闭，回合/执行/验收/采用状态分离
  验证: 模式能力接口、只读巡检、键盘/窄屏/低高度与桌面身份冒烟
  结果: PASS
  证据: docs/reviews/2026-11-12-call-chain-validation.md

- [x] T-113 完成本地闭环、故障矩阵和独立审查
  类型: 验收
  依赖: T-112
  文件: tests/, docs/reviews/, TODO.md, DEVLOG.md, PROJECT_STATE.md
  验收: HC-01至10和旧R-01至11有关闭证据；离线不冒称真实接入
  验证: npm test、Python协议、100次故障与事件测量、迁移/容量/Node最低版本、独立审查
  结果: PASS
  证据: docs/reviews/2026-11-12-local-acceptance-validation.md

- [x] T-114 原Hermes会话真实分配与回传验收
  类型: 验收
  依赖: T-113
  文件: src/native-authorization-policy.mjs, src/native-dispatch-runtime.mjs, src/dispatch.mjs, src/dispatch-contract.mjs, tests/dispatch-contract.test.mjs, src/contract.mjs, src/call-chain.mjs, docs/reviews/, .agis/本轮真实闭环证据
  验收: HC-11；已有Hermes→已有执行Agent→独立验收Agent→原会话汇总
  验证: 经授权真实工具call/result、原生进程、成果和采用后核验
  结果: PASS
  证据: docs/handoffs/2026-11-13-hc11-r2.md
  关联证据: docs/handoffs/2026-11-13-dispatch-settings.md, docs/reviews/2026-11-12-native-dispatch-host-validation.md, docs/reviews/2026-11-12-native-authorization-verification.md, docs/reviews/2026-11-12-hc11-continuation-validation.md, docs/reviews/2026-11-12-hc11-real-r3-validation.md
  进展: Codex真实运行27/27测试并写取证，Claude独立核对r2/主机基线/源码后签发pass；批次5a54e697-8778-455a-9b00-c3e8c7e25be1终态succeeded，调用账本2/2、350078/900000ms
  限制: 验收者未重跑测试或做浏览器交互；进程树完整退出及模型/账户身份未独立确认；成果采用未记录
  下一步: 执行T-115；补齐派发设置浏览器端到端，并固化“主机测试取证、验收者独立核对”的设计
  阻塞: 无（HC-11 pass已取得；r2调用预算已按冻结契约结束）

- [ ] T-115 桌面与操作系统恢复稳定性验收
  类型: 验收
  依赖: T-114
  文件: desktop/, docs/reviews/, .agis/本轮环境证据
  验收: FR-14及完整v0.2环境退出条件，未执行项保留限制
  验证: 5次真实小任务、目录选择、断线、Windows重启、停止与采用冲突
  结果: 部分完成（历史WebView2 smoke、断线恢复和定向54/54；新增真实Chrome空授权保存、刷新、工作区隔离、旧版本保存拒绝；整体OPEN）
  证据: docs/handoffs/2026-11-13-t115-partial.md, .agis/t115-20261113/smoke-validated/report.json, .agis/t115-20261113/evidence/recovery.json, .agis/t115-20261113/cleanup-proof.json, docs/handoffs/2026-11-15-t115-browser-checkpoint.md, .agis/t115-20261115/browser-evidence.json, .agis/t115-20261115/disk-proof.json, docs/handoffs/2026-11-15-t115-real-sequence.md
  进展: 历史桌面/断线/定向测试及本轮Chrome空授权保存隔离证据保留；用户已批准5项真实任务，当前独立pass及原会话成功结束2/5，详见最新真实任务交接；成果未采用
  阻塞: 真实任务沿冻结10次/每次300000ms预算执行，不得复用旧r2或自动重试；系统选择器/取消、启用Agent完整浏览器交互、真实停止/采用冲突未验；Windows重启须约定窗口
