# T-103 派发协议验证

日期：2026-11-12；工作区：Codex管理的agis-hermes-dispatch；基线22339dd。

范围：src/dispatch-contract.mjs、tests/dispatch-contract.test.mjs；附带修复旧路由测试的固定日期漂移。

接口prepareDispatch只接收主机已认证冻结的context，模型仅提供业务input；不是网络认证接口。能力目录只做本地检查，不调用模型。

RED：模块缺失，ERR_MODULE_NOT_FOUND。首次GREEN：12/12。独立只读审查review_dispatch_contract发现2项：非字符串goal强转、外部执行源manifest不参与fingerprint。新增2项回归均观察RED；修复后14/14。

node --test tests/dispatch-contract.test.mjs tests/model-routing.test.mjs：25通过，0失败，退出0。node --check src/dispatch-contract.mjs：退出0。完整npm test：545通过、0失败/取消/跳过，退出0，56030.6662ms。

旧基线530/531，路由排序期望soon实际late。原因是SOON固定为2026-11-12T00:00Z且测试依赖墙钟；现固定测试时钟为2026-11-10，不修改生产过期规则。

本地证据目录：.agis/hermes-dispatch-implementation-20261112/，含baseline、t103-red、t103-green、t103-review-red、t103-review-green、final-regression日志。日志不提交。

限制：未启动Hermes/模型，未修改profile，未启用插件；尚未实现派发服务/可信入口和原会话真实回传。
