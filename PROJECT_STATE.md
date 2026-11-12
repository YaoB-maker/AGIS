# AGIS 项目状态卡

- 当前阶段：T-114 r3已按新增授权完成真实测试，结果失败；同一Hermes会话真实派发与失败回传已核验，Codex原生exec被Windows unelevated沙箱拒绝，Claude未启动、HC-11仍OPEN。两个exclude参数虽真实生效仍不足。
- 用户来源：2026-11-12明确Hermes分配任务、AGIS连接已有Agent并派发回传，要求重规划实施计划和任务清单。
- 项目根目录：当前 AGIS 仓库。
- 代码基线：9eaca790078ea70cc2fcbefdcf10c3829d87c902；本次仅发布交接文档，两个未提交候选源文件以 docs/handoffs/2026-11-12-codex-sandbox-candidate.patch 保存。
- 开发工作区：C:/Users/Windows/.codex/worktrees/agis-hermes-dispatch/AGIS（Codex管理）；开发分支codex/hermes-dispatch；原快照分支保留。
- 规则：AGENTS.md；SHA256 BB77ABF4D69C6AAF112E273C7A1FA9BFA6B834D148373E0AC545AA31CFEEC0EA；本次新增用户授权的 GitHub 交接检查点规则，旧运行快照不追改。
- 需求基线：[架构修订v0.2](docs/superpowers/specs/2026-11-12-hermes-dispatch-design.md)优先；[原需求](docs/AGIS-开发需求文档-2026-11-11.md)未调整FR保留；[复审报告](docs/reviews/AGIS-项目复审与开发建议-2026-11-11.md)。
- 实施计划：[Hermes主控/AGIS分发](docs/superpowers/plans/2026-11-12-hermes-dispatch.md)；旧可靠交付顺序已替代。
- 当前任务：T-114阻塞于原生Codex受限沙箱策略兼容性；r3新契约已封存为failed，旧账本未改。仅实际启动Codex 1次，无重试、换人或追加调用。
- 技术栈：Node.js ESM、Python Hermes bridge、WebView2；不增加运行时依赖。
- 如何运行：node agis.mjs web --no-open；启动服务和真实模型验证不属于当前基线检查。
- 如何测试：上轮Node v24.19.0完整724/724、定向23/23为离线证据。本轮8个冻结关键源文件未变，未重复产品套件；真实r3失败、原Gateway receipt终态和原生CLI tool输出已有证据。
- 最近完成：r3一次dispatch、两次wait、原会话明确失败汇总；原生rollout直接证实exclude参数均true但exec创建进程拒绝。前后manifest不变、工作区为空。测试服务5201已停止，Codex直接进程退出，短期连接撤销；进程树整体未声称确认。见docs/reviews/2026-11-12-hc11-real-r3-validation.md。
- 下一步：仅做无模型诊断，逐项对齐真实permission_profile与先前command/exec探针，定位原生受限沙箱兼容性；不放宽权限、不改profile、不追加真实重试。新实测须另行明确新工作。
- 待核验：具体哪些完整根规则触发原生exec拒绝、可保留现有权限的修复方案；Claude独立验收、成果采用、WebView2和OS恢复均未完成。
- 历史授权记录：用户要求先推送计划再开始工作；用户授权每阶段测试复核通过后自动提交推送、汇报并连续开发。用户回复“可以”，在当前上下文中确认真实执行Agent使用`codex`；本轮按2次Agent调用上限、最小临时工作区、`claude`独立验收和明确写入范围执行。
- 历史插件授权：用户明确同意把已审查插件安装到现有Hermes profile。该授权只覆盖插件文件、启用项和插件刷新，不覆盖付费模型调用。
- 本轮新增授权：本聊天用户明确批准r3：Codex执行1次、Claude验收1次，各最多180000ms，仅hello.txt；已按一次派发执行，Codex失败、Claude依赖阻断。该授权不被扩展为再次调用、修改原生配置或提升权限。
- 交接入口：[HANDOFF.md](HANDOFF.md)；用户已授权每次阶段交接提交推送当前开发分支；本次上传结果以实际远端核对为准。
- 最后更新：2026-11-12，Codex。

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
