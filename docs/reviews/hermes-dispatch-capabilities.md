# Hermes 接入能力核验（T-102）

日期：2026-11-12。范围：只读本机安装源码，未安装/启用/加载插件，未启动/重启 Hermes 或 Gateway，未调用模型或 Gateway，未读取 auth/.env 凭证。源码支持不等于真实原会话接入或独立验收通过。

## 结论

首选原生 Python plugin：以 `register(ctx)` 注册 `ctx.register_tool(...)` 薄客户端，提供 capabilities/dispatch/status/wait/cancel。该路径能取得主机注入的 task_id/session_id 与当前会话 cwd，并通过标准工具回执返回原调用链，足以继续 T-103 与 T-108 离线实现。不需要修改 Hermes、替换 AIAgent、覆盖 profile/model 或重新创建受限 Agent。

工具加载有明确限制：源码把 tools/prompt 标为 next session 生效。Gateway 支持 force rediscovery/reload-plugins，但这不能证明现有会话的工具表更新。真实安装/启用/加载仍未进行；若已有会话不能热获工具，须明确解决延续要求，不允许暗建替代会话伪装闭环。

可信 session/task/cwd 也不等于完整 admission 身份。handler 默认不获 Gateway instance/epoch/admission_id/execution_generation。AGIS 须把插件实际上下文与自己已冻结的 controller→Gateway/session/admission 绑定匹配；无绑定或冲突建议返回 `context_unbound` / `context_mismatch`。普通原生会话首次可信绑定仍是启用前必须完成的主机协议，不能让模型参数补齐可信身份。

## 源码证据

所有相对路径基于真实源码根 `C:\Users\Windows\AppData\Local\hermes\hermes-agent`，行号以本报告 hash 为准。未导入原 Hermes 顶层模块。

| 能力 | 路径:行号 | 核实结果 |
|---|---|---|
| 原生注册 | hermes_cli/plugins.py:463-500 | register_tool(self,name,toolset,schema,handler,check_fn=None,requires_env=None,is_async=False,description='',emoji='',override=False)；profile scope 注册与卸载跟踪。应使用独有名称且不 override。 |
| 插件入口 | hermes_cli/plugins_loader.py:541-603,797-818 | 目录插件加载 __init__.py，查找并调用 register(ctx)。 |
| 发现/启用 | hermes_cli/plugins_discovery.py:134-182,189-218,268-322 | 原生 plugin.yaml/yml；用户目录为当前 Hermes home/plugins；standalone 需 plugins.enabled，disabled 优先。项目插件需额外 opt-in。 |
| Manifest | hermes_cli/plugins_manifest.py:346-375,535-565 | name/version/provides_tools/kind/requires_hermes；默认 standalone；capability 声明不是 grant。 |
| 主机 kwargs | model_tools.py:816-839 | dispatcher 独立构造 task_id/session_id；普通工具追加 user_task，模型 args 另作第一参数，不能覆盖 kwargs。没有 admission/generation 注入。 |
| kwargs 兼容 | tools/registry.py:928-945,1068-1078 | 按 handler 签名过滤 kwargs，**kwargs 则全部接收；支持 is_async。 |
| cwd/surface | hermes_cli/plugins.py:597-605；hermes_cli/plugin_session.py:17-50 | ctx.session_cwd() 使用 scoped cwd→policy cwd→profile terminal cwd；经典 CLI 为 launch cwd。Gateway 进程 cwd 不能代替会话 cwd。ingress hook 只有 profile cwd。 |
| session/task 来源 | agent/tool_executor.py:276-305,828-839 | 来源为 agent.session_id / effective_task_id；task_id 可为工具环境/子代理任务，不得假定等于 session/admission/AGIS task。 |
| 上下文传播 | agent/tool_executor.py:954,1350-1353,1421-1427；model_tools.py:127-128 | worker 提交通过 propagate_context_to_thread 传播 ContextVars；本次仅源码确认，未运行全路径。 |
| 严格 route | gateway/session_context.py:106-121 | bound_session_key() 无 os.environ fallback，当前 context 未绑定则空；比兼容 session_key getter 更适合严格校验。 |
| 加载生效 | hermes_cli/plugins_loader.py:283-296；hermes_cli/plugins_activation.py:31-40,63-73 | tools/prompt deferred 到 next session；hooks activated_now 不等于工具表生效。 |
| reload | gateway/run_plugin_rewire.py:82-124,132-137 | reload-plugins 只接受 Gateway 当前/已服务 profile home；force discovery 返回激活摘要；MCP另需连接 reconcile。 |
| 依赖 | hermes_cli/plugins_loader.py:265-279,496-517 | 运行进程不切换 dependency 环境，新依赖可能需重启；discovery 不安装依赖。薄客户端宜只用标准库。 |
| 原工具回执 | agent/tool_executor.py:1129-1156；gateway/session_api_turn.py:527-539 | 结果按 tool_call_id 生成/保存 tool message；API工具事件受 generation 校验。直接 return JSON string 可走标准调用链。 |
| receipt | gateway/session_controls.py:807-819；gateway/session_authority.py:756-768 | 校验 actor、session、admission；terminal 且 include_result 可读提交时结构化 result/usage。 |
| cancel | gateway/session_controls.py:821-856；gateway/session_authority.py:770-840,899-927 | queued取消；queued→started竞态转精确 generation interrupt；started要求 session:control 与匹配 generation。请求返回不等于进程已退出。 |
| 等待分离 | gateway/session_api_turn.py:338-379 | shield 使请求 waiter 取消不会取消 canonical turn；wait超时不得隐式重派/取消。 |
| 子工作停止 | gateway/session_authority.py:922-927 | turn interrupt不等于后台delegation；不能外推为自动停止 AGIS 子进程。AGIS须按绑定显式取消并核实退出。 |

## T-103 上下文与 T-108 接口决定

业务 schema 只接 protocolVersion/requestId/authorizationRef/tasks 等业务数据。sessionId、workspaceRoot、parent、identityVerified、admissionId 不能由模型自报后提升为授权。

handler 建议 `handle(args, *, task_id=None, session_id=None, **kwargs)`，在 register 闭包保留 ctx，但每次调用才读取 ctx.session_cwd()/session_surface() 与 Gateway bound_session_key()，不在注册阶段缓存会话。user_task 是文本，不是授权证明。

| 绑定字段 | 可信来源及处理 |
|---|---|
| sourceSessionId | handler session_id，非空并匹配主机已保存的原生 session。 |
| sourceTaskId | handler task_id，另存，不替代 AGIS 子 taskId；未证明与 admission 一一对应。 |
| sourceSessionKey | bound_session_key()，严格 Gateway 派发为空则拒绝；不退回进程全局 env 猜测。 |
| workspaceRoot | ctx.session_cwd() canonicalize 后与冻结 workspace/授权路径比较；非空 cwd 单独不证明授权。 |
| profile | manager profile scope；ctx.profile_name（plugins.py:400-409）可辅助匹配/显示，但不是 session owner 或 Gateway 实例凭证。 |
| controller/authorization/Gateway instance+epoch/admission | AGIS 已持久化主机绑定，通过受限本机通道认证插件调用；不得从模型 args 创造。插件凭据不进 schema、URL、模型结果或公开日志。 |
| execution generation | 从已绑定原生 receipt/event取得，handler默认没有；用于取消与防陈旧。 |

`gateway/session_api_turn.py:16` 的 api_execution 为 API 内部 ContextVar；api_session_vars():78-84 只补 history delivery 且非 API turn 为空，不是跨所有 native/Gateway 会话的公开 plugin admission accessor。首版不依赖它假装有完整 admission。

原生插件包保存在 AGIS 仓库供审查，含 plugin.yaml 与 __init__.py/薄客户端；独有 agis toolset，不覆盖原工具。register仅注册，不探测、派发或调用模型。handler把业务 args 与可信上下文分开传入受限本机 AGIS 服务，返回有界 JSON；capabilities不付费探测。

dispatch返回accepted/rejected与主机taskId；status/wait校验同归属；wait超时返回running/cursor，不取消、不重派。结果以resultVersion/deliveryId去重可重读；cancel返回stopping或已确认终态。工具return沿原工具调用链回传，禁止自动prompt.submit/inject_message/建新会话发送结果。

MCP源码入口存在（plugins.py:502-520，run_plugin_rewire.py:132-137），但未核实当前profile配置或AGIS MCP可用。原生Python无需额外依赖且可直接读调用上下文，因此优先。terminal/受限CLI仅作兼容入口，任意shell参数没有上述主机kwargs，自报session不能用于正式身份。

后续真实启用最小方案：将经审查插件放入现有profile对应Hermes home/plugins/agis，按既有机制opt-in；如reload-plugins可用，读取激活摘要并检查目标原会话工具表。next-session限制必须如实报告；依赖/实际加载结果决定是否需重启，本次未授权或执行这些环境变更。此方案只增加明确启用的 AGIS 插件配置，不替换原 profile、不覆盖 model 或扩大既有工具权限。

## 静态验证与限制

通过：ast.parse读取下列14个源文件；从AST仅提取_kwargs_accepted_by，在只提供stdlib inspect的命名空间执行2个纯fixture（窄签名过滤与**kwargs保留）；AST断言register_tool前5个参数及dispatcher主机字段task_id/session_id。未导入任何Hermes模块。

未验证：真实安装/启用/加载、当前profile enabled配置、已有会话工具表更新、真实多线程上下文、session/admission完整认证、取消AGIS子进程、真实工具闭环和独立验收。T-108可继续真实Python插件代码+fake ctx/transport测试，不能据fake session称已回到真实原会话。T-103须保留未绑定、身份冲突与instance/epoch漂移拒绝。主机校验也不是OS隔离，不能约束Hermes在AGIS工具之外的原有工具行为。

## SHA-256 指纹

以下指纹仅对应本次读取；后续加载前应核对源码漂移。

| 相对路径 | SHA-256 |
|---|---|
| hermes_cli/plugins.py | 0DA0EBE88DA76F4A73D77FCC6942EF549154ABBC573D52D74C1608BCB61EFCE4 |
| hermes_cli/plugin_session.py | D8E256653BAE9DB575E728F7FB3CEB7F4A9D2D6BDCE17E5DE0426E14B3A65F95 |
| tools/registry.py | 0DD8939F3E102679A8236AB688653A906F3914CE9921000DF13EF7A9B240D36C |
| model_tools.py | 252418E89742093A27CBB82B6ABD3F7B4512045282FEF119A2630AC9DEB5FD0F |
| gateway/session_context.py | 120DAA79082A43BEC00F7B61F717BDFF8C059E2AC505EC394163E248D5D1F3EB |
| gateway/session_controls.py | DE7607D34AAF86398656703BF7549380D62581F050A6E74210772A9597443635 |
| gateway/session_authority.py | C8BD11DBDDA29B04A8EBF54E6471BE197602615C9549E9DD5CEA7E01C6DF4F59 |
| hermes_cli/plugins_discovery.py | EAB16C8CEBB55432C2ABAD91ACE572742D74EAD2DE67110EFBD502408C30DEBD |
| hermes_cli/plugins_loader.py | 9A22216F26382407CCD155796AFD3D42B8186A5BA717C95865C37F4CA4CD1A3F |
| gateway/run_plugin_rewire.py | 229178C607CC510048CDB85D007F545E521A87D81752249F47AD209FADDB374B |
| agent/tool_executor.py | 1084CE98AFCC044CF93499C17B87DB7687DE6D9FA3A8E90A29F2525DFB98D532 |
| gateway/session_api_turn.py | 96F3FA016D822B0DCA5E94B10E7AB21E936AD36F46B902ECD5C7058AFFD0F7B2 |
| hermes_cli/plugins_manifest.py | 22EEF05DD4DB9B95BAFD57520CD23E4D7F95EEBBB2B0E15F93B834824FA4A409 |
| hermes_cli/plugins_activation.py | 789C6A234A77B7761DAB72335E5A210F151313843A50EF811F7F4F7257C51819 |
