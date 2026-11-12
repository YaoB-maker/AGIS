# T-105 本机请求与公开事件验证

2026-11-12，开发分支codex/hermes-dispatch。

实现：所有API路由前统一Host/Origin/Fetch-Metadata/token与媒体类型校验；受限bootstrap；浏览器三套页面、显式Node客户端、桌面托盘停止调用适配。新增dispatch API薄层，独立工具凭据映射可信context，默认不启用真实派发。

原生公开事件采用字段白名单和脱敏；审批原始协议值保存在私有内存，公开文本不带凭证，回执错误同样脱敏。

新增验证：跨来源text/plain、Origin:null、伪Host、缺少/错误token、bootstrap无CORS、二进制附件、应用token不能冒充工具身份、原生审批/会话元数据脱敏。旧HTTP正常测试改用真实bootstrap认证，没有关闭守卫或对fake Agent特殊放行。

独立只读审查review_dispatch_contract未发现守卫绕过，提出重启token永久失效；Node与浏览器测试先观察403失败后修复为仅明确副作用前拒绝可刷新并重试1次。

node --test tests/client-session.test.mjs tests/native-hermes.test.mjs tests/web-request-trust.test.mjs tests/dispatch-http.test.mjs：16通过。npm test：570通过，0失败/取消/跳过，55322.3227ms，退出0；包括桌面构建、现有HTTP及界面测试。工具验证脚本node --check通过。

日志位于.agis/hermes-dispatch-implementation-20261112/t105-*.log。无真实模型调用，没有安装Hermes工具或修改profile。真实原会话闭环和客户端手工操作未在本阶段重新实测。
