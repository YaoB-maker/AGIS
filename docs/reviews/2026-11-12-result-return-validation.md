# T-109 原调用链结果与问题代次验证

2026-11-12，分支 codex/hermes-dispatch。依据 HD-06/08、HC-04 及 T-109 实施计划，未修改真实 Hermes 配置或调用模型。

## 回执规则

dispatch、status、wait、cancel 都返回同一批次的权威状态快照。活动批次 resultVersion=0/resultId=null；终态 resultVersion=1，resultId 为 batchId:v1。重复读取、重复 requestId 和服务重启不改变已有终态身份，不再次调用 worker。执行成功仍为 verificationStatus=not_verified，不能据此签发业务验收。

cursor/snapshotVersion 是单批次事件序号；firstEventId 表示当前可返回窗口的起点，replayGap 明确告知旧事件已不在窗口。返回快照包含当前任务结构化状态，不把缺失事件当成功；拒绝超过当前快照的未来 cursor。提供 after 的 wait 在新事件出现时返回，没有新事件则在指定时间内返回当前状态；不提供 after 时等待终态或到期。timeoutMs 仍为 0–30000，不取消、不重派。

主机 executeTask 可通过 onState 上报 running/waiting_user，当前正在执行的同 attempt 才接纳；不从消息文本猜测需要用户。waiting_user 的 continuation=native_agent 表示须在对应原生 Agent 处理，并不提供代点授权或通用自动回答。当前 Codex/Claude CLI 没有在此阶段新增原生澄清事件采集，fixture 验证的是主机状态协议，不宣称真实 worker GUI 交互已接通。

## 体积与证据

新契约按完整 UTF-8 JSON 限制 256000 字节，超限在启动前明确拒绝，不删减原验收标准。能力目录公布 maxContractBytes。事件同时限制 200 条和 256000 字节；读取旧记录也仅裁剪返回窗口，不重写旧持久事件。

单个已脱敏结果超过 64000 字节时，回执给出明确 resultTruncated、摘要预览及 resultRef（dispatch_state_result、batchId、taskId、规范化 JSON SHA-256 与持久结果字节数）。完整的已脱敏结果仍在 .agis/dispatch/state.json；该引用不是已验收成果，也不等于用户可公开访问的文件链接。旧版过大契约的 wire view 明确 contractOmitted/contractRef，原记录保留。T-111 消费验收证据时必须读取完整主机证据，不能把预览当完整验收材料。

## 原生问题

Node 用原始 promptId 和安全非负整数 execution generation 绑定不可猜测的公开问题 ID，私存原始审批值和代次。重复同代事件幂等；新代使旧公开 ID 失效；迟到旧 request/settled 或先 settled 后到的 request 不能降级或复活问题。

回应命令携带最初展示时冻结的 execution_generation。Python 在当前 pending 不匹配时返回失败 ack，零回应 RPC，不用当前代次补齐旧回答。公开事件保留脱敏，原始 generation 不作为用户授权字段暴露。

Gateway replay_gap 后先读取原 admission receipt；仅 started 且代次明确时查询原 session.resume，整份问题列表须匹配原回合代次及显式 admission，再恢复问题或结算已失效 pending。terminal/unknown/缺少有效快照不恢复、不宣称成功，不创建新 prompt 或替代会话。

## 审查与测试

开发者对版本、缺口、结构化 worker 状态、原生代次进行失败回归后实现。主 Agent 复核又发现首次收到高代次后迟到的未见低代次会覆盖新问题，补 Node/Python RED→GREEN。

独立只读 review_native 复现长事件/长结果超过 Python 2000000 字节响应限制，再发现旧终态记录不经过新事件裁剪。两项均补失败回归后修复，并复核引用未升级为独立验收。

真实 Python 客户端经本机 HTTP 访问真实 dispatch 状态服务，使用明确 fake worker：205 条长中文状态、两份各约 3 MB 的结果、一成一败、重复 dispatch/status，worker 仍只调用两次；状态记录完整保留 100 条 commands。另验证旧终态 200 条长中文事件重启可读且原持久记录未删除。

最终 npm test：632通过、0失败/取消/跳过，54241.865ms。Python主机问题协议11项通过并纳入Node测试入口；Node原生问题13项通过。日志为 .agis/hermes-dispatch-implementation-20261112/t109-final-admission-regression.log。Python 测试通过 -B/-I 执行，协议测试只抽取 AST 与 fake client，不导入 Hermes 顶层模块或创建真实会话。

真实插件仍未启用、verifyCurrent 未连接生产 Gateway，不能据本地回执链路宣称 HC-11 真实闭环或已有桌面会话集成已验收。下一 T-110 核对重启恢复与目录绑定。

独立复核确认本次 gap helper 的原 admission 范围校验，但指出初始重启 snapshot.prompts 入口仍未走同等筛选。这是 T-110 启动恢复待关闭项，不据 T-109 宣称整个 bridge 已消除跨回合授权风险。
