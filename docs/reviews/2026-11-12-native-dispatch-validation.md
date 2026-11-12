# T-106 原生Agent统一调用验证

2026-11-12，开发工作区agis-hermes-dispatch。

Codex/Claude登记新原生调用能力；新分发包装保留CLI配置，不传model/provider覆盖。Claude新路径明确permissionMode=null，省略额外权限标志；旧入口默认行为未改写。

严格模式在原生调用前要求主机解析的身份匹配本次invocationId、adapterId和观察来源；模型自报、错adapter、缺观察ID不能通过。明确冻结session策略时允许未知身份，但不宣称身份已验证或业务已验收。当前默认没有可信身份解析来源，严格实际调用会提前阻断。

新增9项无模型测试：未知身份无调用；主机身份绑定；拒绝模型自报/错身份；session模式边界；Claude权限继承；不支持Agent不改派；丢失句柄执行未知；本地Node进程PID/退出证据；身份等待期间任务不变；身份等待可取消（测试项组合统计以测试日志9项为准）。

独立只读review_native_dispatch发现身份resolver无界等待不能取消；新增失败回归后通过AbortSignal中断等待，未启动时返回cancelled_before_start。另观察任务输入可在等待时变化及普通父进程退出不能证明整树终止，分别先失败后修复。

定向node --test native-dispatch/dispatch/dispatch-contract/process-cancellation：50通过。npm test：579通过，0失败/取消/跳过，55633.6164ms，退出0。日志.agis/hermes-dispatch-implementation-20261112/t106-*.log。

限制：未调用真实模型，未接管已有GUI聊天；原生sessionId只在真实CLI回执提供时记录；普通进程退出只证明父进程退出，整树停止需要取消/超时后的受控终止证据；主机文件取证仍不是OS隔离。T-107继续统一父子预算与租约，T-111负责验收签发。
