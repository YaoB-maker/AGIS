# AGIS 项目状态卡

- 当前阶段：HC-11/T-114已关闭；T-115部分完成，WebView2桌面smoke、断线恢复和恢复/采用冲突定向测试通过，真实连续任务及Windows重启仍待验收。
- 用户来源：2026-11-12批准两步计划：发布8处修复并实现派发设置、由Hermes派给Codex与Claude。
- 项目根目录：当前 AGIS 仓库。
- 代码基线：本轮派发设置后端与UI改动经用户批准提交推送；此前基线674648c（8处修复）。
- 开发工作区：C:/Users/Windows/.codex/worktrees/agis-hermes-dispatch/AGIS（Codex管理）；开发分支codex/hermes-dispatch；原快照分支保留。
- 规则：AGENTS.md；SHA256 BB77ABF4D69C6AAF112E273C7A1FA9BFA6B834D148373E0AC545AA31CFEEC0EA；本次新增用户授权的 GitHub 交接检查点规则，旧运行快照不追改。
- 需求基线：[架构修订v0.2](docs/superpowers/specs/2026-11-12-hermes-dispatch-design.md)优先；[原需求](docs/AGIS-开发需求文档-2026-11-11.md)未调整FR保留；[复审报告](docs/reviews/AGIS-项目复审与开发建议-2026-11-11.md)。
- 实施计划：[下一阶段实施计划](docs/superpowers/plans/2026-11-12-hc11-next-steps.md)覆盖 T-114、T-115 的衔接及改进优先级；[整体计划](docs/superpowers/plans/2026-11-12-hermes-dispatch.md)保留原验收范围。
- 当前任务：T-115部分完成；新增Chrome空授权保存、刷新、工作区隔离、旧版本保存拒绝证据；系统选择器、启用Agent、真实任务和OS验收仍OPEN。
- 技术栈：Node.js ESM、Python Hermes bridge、WebView2；不增加运行时依赖。
- 如何运行：node agis.mjs web --no-open；启动服务和真实模型验证不属于当前基线检查。
- 如何测试：开发树完整738/738通过；HC-11 r2执行27/27；T-115桌面smoke通过，恢复/停止/采用冲突定向测试54/54通过。
- 最近完成：HC-11真实闭环通过；T-115完成独立host桌面smoke与断线恢复，并复核恢复/停止/采用冲突测试。
- 下一步：约定Windows重启窗口；用真实小任务完成5次连续验收和目录选择器交互，再补齐派发设置浏览器端到端。
- 待核验：5次真实小任务、目录选择器实际交互、真实停止/采用冲突、Windows重启及OS级恢复；5次mock与断线恢复只作生命周期证据，成果采用未记录。
- 历史授权记录：用户要求先推送计划再开始工作；用户授权每阶段测试复核通过后自动提交推送、汇报并连续开发；用户回复“可以”确认真实执行Agent使用codex；r5授权已封存。
- 本轮新增授权：r2按独立host冻结授权（codex+claude各1次，两任务各450000ms，maxCalls=2/maxActiveMs=900000）；实际2次、350078ms，未扩预算或重派。
- 交接入口：[HANDOFF.md](HANDOFF.md)；用户已授权每次阶段交接提交推送当前开发分支；本轮改动经用户批准提交推送。
- 最后更新：2026-11-15，Codex。

## 2026-11-13 — T-115部分验收：桌面与断线恢复通过

- 在独立host启动开发分支服务，验证identity的workspace/workbenchRoot均与host一致；使用仓库规定入口构建WebView2客户端，smoke报告窗口可见、标题正确、renderer无Node require、上传与布局入口存在、关闭后隐藏及托盘恢复均通过，WebView2 157.0.4341.46。
- 停服后确认5206不可达，从同一host恢复后workspace与运行数保持0、运行列表一致；无重复派发。服务已停止，陈旧workspace.lock按PID确认退出后删除，connection.json不存在，cleanup-proof封存。
- 恢复、停止、采用冲突和模拟重启定向测试54/54通过（78.978秒）；5次mock连续任务各退出0并持久化独立运行目录，但明确不生成业务文件、不代表真实完成。
- 真实小任务连续5次、目录选择器实际交互、真实停止/采用冲突及Windows重启仍未执行，T-115保持OPEN。首次错误cwd smoke与断线前无效快照已保留为限制，未计入通过。

## 2026-11-13 — HC-11真实pass回执，T-114关闭

- 针对r1的预算耗尽根因，在新独立授权与host中预写Temp重定向和“不执行git show”提示；Codex在450000ms任务预算内完成测试，仅新增`evidence/codex-test-run-20261113-r2.md`。
- Claude只读核对本轮r2证据与主机基线，计数27/27/0/0、退出码0、基线SHA256未变，并静态检查读取保存、工作区隔离、提交时冻结授权、越界路径拒绝和外部策略只读；结构化`verdict=pass`。
- 批次`5a54e697-8778-455a-9b00-c3e8c7e25be1`终态`succeeded`，`verificationStatus=pass`，`evidenceRef` SHA256 `e6a28aab9a2b9a00d6b8497f510554aeef0ba0dfa67b59e803da3dcd5d52f3dd`。同一Hermes会话真实完成派发、等待、查询和汇总，调用账本2/2、350078/900000ms。
- T-114关闭。验收者未重跑测试或执行浏览器交互，进程树完整退出及模型/账户身份未独立确认；成果采用尚未记录，留作用户决定。

## 2026-11-13 — 派发设置真实任务：失败回执验证（历史）

- 主机侧新增按工作区派发设置（store/API/提交时快照/job级授权），clone定向22/22、开发树完整738/738通过。
- 真实派发：Codex实现succeeded（仅4个授权UI文件）；Claude验收verdict=fail——node --test被其权限门控拦截，静态核对无缺陷，按证据不足如实判fail。
- 真实失败判定完整落账，r5归一化修复获得首个真实终态回执验证；HC-11仍OPEN（缺pass回执）。
- 服务停止、connection.json清理、陈旧锁与空目录清理，cleanup-proof封存。提交被自动审批拦截待用户批准。详见docs/handoffs/2026-11-13-dispatch-settings.md。

## 2026-11-12 — T-114授权与独立验收接线

- 新增主机侧 native authorization policy 文件加载、严格schema、稳定fingerprint与每工作克隆；默认缺失继续空授权失败关闭，显式路径缺失则启动失败。
- dispatch task新增执行前后manifest和边界对账；verify使用只读verdict提示词，绑定来源manifest，拒绝验收期改文件、不可解析verdict和通过后的成果漂移。
- 批次现可签发`verificationStatus=pass`及结构化`verification/evidenceRef`；调用链和页面公开manifest证据，不把Agent进程成功自动提升为验收通过。
- 定向72/72通过；首次完整回归722/723出现一次不可复现的settings指纹失败，该用例单独连续5轮通过，随后完整723/723通过，61.212秒。
- 未调用真实模型或Agent，HC-11继续OPEN。下一步使用最小工作区、`codex`执行和`claude`验收完成原Hermes会话真实闭环。

## 2026-11-12 — T-107完成

- 共享持久父子租约覆盖jobs、dispatch和旧projects；父等子不自锁，写串行，停止/关闭等待子清理，unknown跨重启保留门禁。
- 角色接力0/1工作级持久累计；显式任务重试保留原契约、最多2次；清理超支阻止后续已排队任务。
- 两份独立审查提出停止写盘、父提前结束、累计超支及进程观察缺陷，新增失败回归后修复。最后一次委派复审因Agent额度未完成，主Agent复核修复与完整回归。
- 完整614/614通过，62.3秒；证据docs/reviews/2026-11-12-parent-child-dispatch-validation.md。没有真实模型/外部配置变更，下一T-108。

## 2026-11-12 — T-108离线协议完成

- 原生Python插件注册五种AGIS工具；每次读取Hermes主机context，标准工具return回执，不建替代Agent/prompt。受保护HTTP校验冻结source与实时Gateway authority。
- 独立审查撤销竞态、陈旧usage两项均RED→GREEN并复核。真实Python客户端到本机HTTP测试通过，完整620/620，53.7秒。
- 生产verifyCurrent未接线、真实binding未签发、未安装/启用插件，默认503；已有会话热加载未验证，不称真实集成完成。见docs/hermes-native-tools.md及本阶段审查证据。下一T-109。

## 2026-11-12 — T-109结果与代次完成

- 终态resultVersion/resultId稳定，有界wait/事件cursor、replayGap、结构化worker waiting_user，未引入自动重派或prompt。
- 事件/契约总字节限制及超长结果预览引用；持久完整已脱敏结果不丢，不将预览作完整验收。真实Python经真实dispatch状态服务读取长中文/部分失败/重复回执，无模型。
- 原生问题opaque ID绑定安全整数代次，旧request/settled不可复活；回应携带冻结代次，Python拒绝旧答零RPC。gap先核原admission receipt再恢复同session snapshot。
- 最终632/632通过，54.2秒；Python纯协议11项、Node问题13项；独立审查修复已复核。证据docs/reviews/2026-11-12-result-return-validation.md。
- 当时待关闭的初始重启snapshot.prompts原admission筛选及实际cwd/unknown恢复已由T-110继续处理；未启用真实Hermes工具或模型。

## 2026-11-12 — T-110恢复与目录绑定完成

- 新增恢复前元数据备份，覆盖损坏记录而不复制业务文件、模型配置或凭据；备份失败不发布成功标记，后续可重试，完成后的备份不覆盖更新的活动文件。
- 重启恢复冻结并核对原session、admission、cwd、Gateway实例、authority epoch及execution generation；只读inspect不提交，stop_existing只取消原admission，均不创建替代会话。
- unknown父租约只有在无子任务和writer、且获得原回合权威终态证据时才由主机对账；损坏工作记录保留并只读展示，显式停止仍传播abort。
- 定向恢复/协议测试91/91通过；最终npm test 664/664通过，0失败/取消/跳过，63.085秒。证据见docs/reviews/2026-11-12-native-recovery-validation.md。
- 未调用真实模型、未修改或启用Hermes配置、未执行真实Windows重启；真实Gateway、已有会话工具加载及OS级恢复留待后验收。

## 2026-11-12 — T-111独立验收与采用对账完成

- identity与session验收、阶段验收、最终与恢复验收统一执行前后manifest取证；验收器新增、修改或删除业务文件时即使返回pass也判失败。
- 严格identity在执行前取得与invocationId绑定的主机证明，缺少证明writer=0；模型自报来源不能满足预检。
- 交付绑定成果hash、manifestHash、contractHash和当前contractRevision。最终验收期间工作区checkpoint变化时不签发交付。
- 采用意图在源写入前持久化，并覆盖源写入后目标未保存、目标已保存writer未释放、writer已释放父租约未关闭三个崩溃窗口；原requestId、成果hash和workspace证明缺一不可。unknown/applying期间阻止改写目标以保留原对账链。
- 定向143/143通过；最终npm test 676/676通过，0失败/取消/跳过，97.348秒。证据docs/reviews/2026-11-12-independent-verification-validation.md。
- 未调用真实模型、未修改或启用Hermes配置、未做OS级进程或Windows重启；严格identity能力的真实适配器接线仍待T-114，下一T-112。

## 2026-11-12 — T-112完整调用链完成

- 原生回合、派发批次、Agent执行、独立验收和成果采用成为五个独立结构状态；原生 succeeds、Agent ok 与 dispatch succeeded 均不会自动变成验收 pass 或 adopted。
- 新增只读 `/api/call-chain/:id` 和统一 `/api/capabilities`；jobs、conversation、工作详情、停止、恢复和补充响应携带 callChain。普通聊天显示未记录派发，查询失败显示 unavailable。
- 调用链公开视图按服务端父工作归属关联，移除 owner、requestKey、inputHash 与完整 contract；外部文本统一转义，旧 sequence 不能覆盖新证据。
- 身份接口增加协议、应用版本、构建、工作台根目录和启动实例；页面与服务构建变化时禁止写入并要求刷新，Windows/CLI启动器只在完整身份匹配时复用端口。
- 审查发现页面在身份响应前存在短暂写入口，新增失败回归后将初始状态改为未核验，成功校验后才开放发送。受影响浏览器夹具改为显式模拟已核验身份。
- 定向UI 19/19，Chat Workspace 12/12、Uploads UI 10/10、Discovery HTTP 3/3；最终npm test 694/694通过，0失败/取消/跳过，100.006秒。
- 未调用真实模型、未启用Hermes工具、未做完整交互式WebView2或Windows重启；真实两Agent闭环留T-114，故障/容量/兼容矩阵留T-113。

## 2026-11-12 — T-114生产接线完成，真实闭环仍OPEN

- 生产服务在真实监听端口创建dispatch service、bindings和host；父job冻结完整Hermes source，admission回执后provision，每个工具请求逐次inspect当前Gateway authority，终态撤销连接。
- 修复Windows路径大小写、clone丢失父租约/AbortSignal身份和撤销顺序问题；connection.json只在真实admission打开期间存在，当前没有残留文件。
- 原生/分发定向87/87、完整715/715通过，70.230秒；no-model真机Gateway探测通过且未提交prompt。默认`allowedAdapters=[]`继续失败关闭。
- 没有真实模型、执行Agent或独立验收Agent调用，HC-11为OPEN、T-114保持`[!]`。证据docs/reviews/2026-11-12-native-dispatch-host-validation.md。

## 2026-11-15 — T-115空授权设置真实浏览器检查点

真实Chrome界面连接独立host，验证粘贴路径选择、空授权保存/刷新、工作区隔离和两页旧版本保存拒绝；磁盘核对一致，A/B目录均空、job数0、模型调用0。WebView2窗口可读取控件，但截图通道失败；系统选择器未观察到可操作窗口，未计通过。自动审批拒绝启用codex/docs，本轮未启用Agent。5206服务、客户端与本轮选择器已停，陈旧锁按PID确认后删除。T-115保持OPEN，详细限制与下一步见[本轮交接](docs/handoffs/2026-11-15-t115-browser-checkpoint.md)。



## 2026-11-15 — T-115五项真实任务已获授权

用户确认五份隔离文档由Codex执行、Claude只读验收，10次/每次5分钟/累计50分钟，0自动重试；代码基线7f52c59。当前pass并原会话成功结束2/5，主机账本{"calls": 8, "activeMs": 1073293, "reservedMs": 600000}；独立5207 host仍运行，接手先检查原job，禁止重发。产物未采用、未写回开发树；T-115其他桌面/OS项目仍OPEN。见docs/handoffs/2026-11-15-t115-real-sequence.md。
