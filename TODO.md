# AGIS 开发任务（客户端 Agent 接入与通用调用）

版本0.14（文档修订号），2026-11-13。唯一开发任务状态源；业务运行状态仍以.agis结构化记录为准。本版T-201～T-219共19项；T-201至T-214完成，下一项为T-215。旧T-001/T-101仅保留文档完成事实，旧待办原样归档到[历史清单](docs/archive/2026-11-12-hermes-dispatch-todo.md)；映射见[当前实施计划](docs/superpowers/plans/2026-11-13-agent-connections.md)。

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

- [x] T-201 客户端接入计划、来源与发布
  类型: 文档
  依赖: T-101
  文件: docs/superpowers/specs/2026-11-13-agent-connections-design.md, docs/superpowers/plans/2026-11-13-agent-connections.md, docs/reviews/2026-11-13-agent-interface-research.md, TODO.md, PROJECT_STATE.md, DEVLOG.md
  验收: CN-01至16和HD/HC/旧FR/R覆盖；独立文档审查及GitHub文档发布
  验证: 内容与一致性审查、接力/链接/格式检查、远端内容比对
  结果: REVIEWED
  证据: docs/reviews/2026-11-13-agent-connections-planning-review.md

- [x] T-202 核验实际接口并冻结首版协议清单
  类型: 文档
  依赖: T-201
  文件: docs/reviews/agent-connection-capabilities.md, src/adapters/, src/native-hermes.mjs, tools/hermes-gateway.py
  验收: 本机版本/启动参数/配置来源/可信身份及Hermes工具加载证据明确；未核验保留限制
  验证: 只读元数据和源码核验，不发模型任务、不自动安装
  结果: REVIEWED
  证据: docs/reviews/agent-connection-capabilities.md

- [x] T-203 连接契约、版本化存储与声明式导入
  类型: 开发
  依赖: T-202
  文件: src/agents/connection-contract.mjs, src/agents/connection-store.mjs, tests/agent-connections.test.mjs
  验收: CN-01/06/13/14/16；allowedRoles默认空且与能力分开；原子写、修订冲突、墓碑历史、无代码执行和凭证泄漏
  验证: schema、并发编辑、中文路径、声明式导入、损坏保护RED→GREEN；实际旧schema迁移/崩溃锁恢复归T-214
  结果: PASS
  证据: docs/reviews/2026-11-13-agent-connections-storage.md

- [x] T-204 静态候选发现与无模型接口探测
  类型: 开发
  依赖: T-203
  文件: src/agents/discovery.mjs, src/agents/probe.mjs, tests/agent-discovery.test.mjs, tests/agent-probe.test.mjs
  验收: CN-02至05；扫描不执行，元数据有界，未知/未登录/超时分开，调用模型和安装次数0
  验证: 独立审查发现的危险参数、环境泄漏、伪握手、非零退出、HTTP流式限额、取消证据和Windows detached后代逃逸均有回归；发现与探测19/19、进程取消12/12
  结果: PASS（本地组件验证）
  证据: docs/reviews/2026-11-13-agent-discovery-probe.md

- [x] T-205 通用ACP stdio驱动
  类型: 开发
  依赖: T-203
  文件: src/agents/drivers/acp.mjs, tests/agent-acp.test.mjs, tests/fixtures/agents/acp-agent.mjs
  验收: CN-07/08/11；同驱动运行两个未知品牌fixture，权限/事件/取消真实终态
  验证: 真实本地假Agent进程、协议拆包、多轮会话、标准权限回应、取消ACK、异常退出和UTF-8长消息7/7
  结果: PASS（本地fake Agent验证）
  证据: docs/reviews/2026-11-13-agent-acp-driver.md

- [x] T-206 Codex app-server原生驱动
  类型: 开发
  依赖: T-203
  文件: src/agents/drivers/codex-app-server.mjs, src/adapters/codex.mjs, tests/agent-codex-rpc.test.mjs
  验收: CN-07/08/11；原生线程/回合、审批、中断，配置和实际版本保持
  验证: fake app-server原生JSONL、线程/回合、三类审批、原生resolved、事件gap、严格终态、取消ACK与interrupted确认、配置保持12/12；进程取消联合12/12；完整回归582/582
  结果: PASS（本地fake app-server验证）
  证据: docs/reviews/2026-11-13-agent-codex-app-server.md

- [x] T-207 Claude结构化CLI与明确能力降级
  类型: 开发
  依赖: T-203
  文件: src/agents/drivers/claude-cli.mjs, src/adapters/claude.mjs, tests/agent-claude-cli.test.mjs
  验收: CN-08/09/11；流与结果分离，原生配置保持，不默认bypass；未支持回应/恢复明确拒绝
  验证: fake CLI stream/result、退出码、缺终态、UTF-8拆包、实际取消、权限拒绝、会话续聊和能力缺失12/12；Claude/Codex/进程取消联合36/36；完整回归594/594
  结果: PASS（本地fake CLI验证）
  证据: docs/reviews/2026-11-13-agent-claude-cli-driver.md

- [x] T-208 动态Agent目录、资格和冻结快照
  类型: 开发
  依赖: T-204, T-205, T-206, T-207
  文件: src/agents/registry.mjs, src/agents/driver-registry.mjs, src/adapters/registry.mjs, src/model-routing.mjs, tests/agent-registry.test.mjs
  验收: CN-01/06至10/12/14；同协议新增不改后端，身份未知writer=0，编辑不改活动快照
  验证: 两个未知品牌、模型网关分类、别名、禁用/删除、旧ID迁移和路由回归
  结果: PASS（本地组件验证）
  证据: docs/reviews/2026-11-13-agent-registry.md

- [x] T-209 可信连接管理与探测API
  类型: 开发
  依赖: T-208
  文件: src/web/agent-connections-api.mjs, src/web/request-guard.mjs, src/web/server.mjs, src/diagnostics.mjs, tests/agent-connections-http.test.mjs
  验收: CN-03/04/13；保存前检测、probeId取消幂等及资源确认、CRUD修订、统一守卫和脱敏，非法请求spawn=0
  验证: HTTP跨站、伪Host、旧修订、探测限流、合成凭证及旧接口回归；进程释放未确认保持unknown
  结果: PASS（本地组件与HTTP验证）
  证据: docs/reviews/2026-11-13-agent-connections-http.md

- [x] T-210 客户端添加、检测和管理闭环
  类型: 开发
  依赖: T-209
  文件: src/web/agent-connections.js, src/web/agent-connections-api.mjs, src/agents/connection-store.mjs, src/web/ui.mjs, src/web/app.js, src/web/server.mjs, src/web/styles.mjs, tests/agent-connections-ui.test.mjs
  验收: CN-01至06/15/16；发现/命令/URL/导入、检测/保存、编辑/禁用/删除和重启保留
  验证: 浏览器/WebView2本地fake-Agent冒烟、迟到/取消/键盘/375px和低高度
  结果: PASS（客户端、HTTP、真实Chromium/WebView2 fake Agent）
  证据: docs/reviews/2026-11-13-agent-connections-ui.md

- [x] T-211 动态连接无模型派发与持久回执
  类型: 开发
  依赖: T-208, T-209
  文件: src/dispatch-contract.mjs, src/dispatch.mjs, src/dispatch-store.mjs, tests/dispatch-contract.test.mjs, tests/dispatch.test.mjs
  验收: HD-01/03/04/05；HC-01/02/03/07；plannerCalls=0，同请求不重复派发；任务级回应绑定/幂等和回执查询
  验证: 非法归属/路径/修订/依赖/预算、幂等四窗口和结构化结果测试
  结果: PASS（本地fake Agent；全量回归652/652）
  证据: docs/reviews/2026-11-13-agent-dispatch.md

- [x] T-212 父子调度、停止、写租约和累计预算
  类型: 开发
  依赖: T-211
  文件: src/execution-leases.mjs, src/jobs.mjs, src/agent-budget.mjs, src/model-relay.mjs, src/model-routing.mjs, src/pipeline.mjs, src/projects.mjs, tests/dispatch-lifecycle.test.mjs
  验收: HC-05/06/07/08；父等子无死锁、冲突写串行、未知不解锁、角色接力跨批/重启0/1
  验证: 父停止传播、跨入口写、别名/连接编辑、非余额失败和预算回归
  结果: PASS（本地组件；独立审查及生命周期20/20；全量674/674）
  证据: docs/reviews/2026-11-13-dispatch-lifecycle.md

- [x] T-213 原Hermes工具调用与原会话回传
  类型: 开发
  依赖: T-202, T-210, T-212
  文件: tools/hermes-agis-tool.py, src/web/dispatch-api.mjs, src/native-hermes.mjs, tools/hermes-gateway.py, tests/hermes-dispatch-protocol.test.mjs
  验收: HD-02/06/08；HC-04；原profile/会话保持，动态目录，wait可续读，用户界面回应实际子调用且Hermes不代批权限，不新增prompt
  验证: 真实Python薄客户端+fake transport到两个本地stub再回原绑定的协议测试
  结果: PASS（本地协议/生产接线；联合17/17；Python 11/11+19/19；全量691/691）
  证据: docs/reviews/2026-11-13-hermes-dynamic-tools.md

- [x] T-214 连接/工作恢复、目录绑定及增量迁移
  类型: 开发
  依赖: T-213
  文件: src/agents/connection-store.mjs, src/agents/connection-migrations.mjs, src/agents/probe.mjs, src/agents/registry.mjs, src/dispatch-recovery.mjs, src/dispatch-store.mjs, src/dispatch.mjs, src/jobs.mjs, src/projects.mjs, src/chat-workspace.mjs, src/native-hermes.mjs, src/native-tool-runtime.mjs, src/web/agent-connections-api.mjs, src/web/dispatch-api.mjs, src/web/server.mjs, tools/hermes-gateway.py, tests/agent-connections-recovery.test.mjs, tests/dispatch-recovery.test.mjs, tests/dispatch-store-recovery.test.mjs, tests/native-context-recovery.test.mjs
  验收: HC-02/03/06；CN-06/11/14；R-01/03/07/08；不因历史加载冒认执行恢复
  验证: 四窗口、cwd漂移、事件gap/回应丢失与代次、stopping/pausing、程序升级、PID复用、损坏/回退
  结果: PASS（本地恢复、迁移与未知对账；存储侧独立审查修复；全量766/766）
  证据: docs/reviews/2026-11-13-agent-connections-recovery.md、docs/reviews/2026-11-13-native-context-recovery.md

- [ ] T-215 独立验收、manifest和采用对账
  类型: 开发
  依赖: T-214
  文件: src/verifier.mjs, src/pipeline.mjs, src/project-runtime.mjs, src/projects.mjs, src/project-workspaces.mjs, tests/dispatch-verification.test.mjs
  验收: HC-10；R-02/10/11；身份预检，验收文件不变，采用绑定与源冲突保护
  验证: 别名/同会话/未知身份、所有模式验收改文件、漂移及采用崩溃RED→GREEN
  结果: 未执行
  证据: 待生成

- [ ] T-216 完整调用链与模式能力说明
  类型: 开发
  依赖: T-215
  文件: src/web/app.js, src/web/ui.mjs, src/web/projects.js, README.md, docs/AGIS-使用说明.md, desktop/, tests/agent-call-chain-ui.test.mjs
  验收: HD-10；FR-01/12/13/14；R-09；回合/执行/验收/采用四态分开
  验证: 结构化UI和子任务来源/回应测试、键盘/窄屏/低高度、巡检只读和历史删除Agent展示
  结果: 未执行
  证据: 待生成

- [ ] T-217 本地故障矩阵与独立代码审查
  类型: 验收
  依赖: T-216
  文件: tests/, docs/reviews/, TODO.md, DEVLOG.md, PROJECT_STATE.md
  验收: CN/HD/HC本地项及旧R-01至11证据；完整回归与独立审查通过
  验证: npm test、Python协议、100次故障/100事件、性能/容量、最低Node和迁移回退
  结果: 未执行
  证据: 待生成

- [!] T-218 客户端新增真实Agent与原Hermes闭环验收
  类型: 验收
  依赖: T-217
  文件: docs/reviews/, .agis/本轮真实闭环证据
  验收: CN-01/12/15与HC-11；不改后端新增真实Agent；执行→独立验收→原会话→采用
  验证: 明确授权后验证真实工具call/result、身份/进程/成果、取消或澄清及源冲突
  结果: 未执行
  证据: 待生成
  阻塞: 依赖本地验收；真实模型预算、临时目录、可信执行/验收身份和工具启用方式尚需在真实验收前落实

- [!] T-219 客户端与操作系统恢复稳定性验收
  类型: 验收
  依赖: T-218
  文件: desktop/, docs/reviews/, .agis/本轮环境证据
  验收: CN-15及FR-14；连续任务、桌面、选择器、停止和Windows恢复分项有证据
  验证: 5次真实小任务、WebView2连接管理、断线/关闭窗口、约定窗口OS重启
  结果: 未执行
  证据: 待生成
  阻塞: 依赖真实闭环；OS重启窗口需单独约定，不自动重启用户电脑
