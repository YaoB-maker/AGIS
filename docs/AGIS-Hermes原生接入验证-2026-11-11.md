# Hermes 原生 Gateway 接入验证

## 本次范围与判断

用户明确要求完整沿用其 Hermes 桌面端的框架、配置、工具和权限；同意任务进入 Hermes 会话列表，并以独立会话验证停止范围。本次只验证接口，不执行业务开发、不修改 Hermes 配置、不重启服务、不改写旧运行。代码仍是探针，不代表 AGIS 正式接入已完成。

## 实际调用

使用 Hermes 安装目录自带 Python、`hermes_bootstrap` 和 `hermes_cli.gateway_client`，只附着已有 Gateway，不启动替代 AIAgent。首次探测未加载 bootstrap 时因缺少 ruamel 失败；激活原依赖环境后成功，没有安装新依赖。

`identify` 确认 Gateway 地址为 `http://127.0.0.1:9631`。通过标准票据握手创建独立会话，未输出或保存票据。会话标题为 `AGIS · 原生接入验证`，使用默认 profile 与 `follow_profile_config=True`，不传模型、provider、toolsets、yolo 或 API 覆盖参数。

会话返回模型 `gpt-6.1-sol`、provider `gpt-sol-6-1`、cwd `D:\AI-hermes`，工具组包含 file、terminal、delegation、browser 等。`yolo=false` 是 Gateway 返回的会话字段，不据此推断所有细粒度权限，也不替用户打开额外权限。

## 实际结果

1. 独立会话创建成功，通过同一 Gateway 的 `session.list` 查询可见。尚未在桌面窗口中目视核对显示和接续操作。
2. 一次真实模型请求读取 AGIS 工作区内的 UTF-8 中文路径夹具，完成回执为 `terminal/completed`，结果包含事先写入的测试标记。该回合记录确认实际调用了 `read_file`。
3. 接收 49 个 Gateway 事件封包，证明确有实时事件传输。事件类型到 AGIS UI 的映射尚未完成；后续重放查询返回空，不能声称已验证断线重放恢复。
4. 同一测试会话的第二个最小回合，回执 `started` 后仅向该 session_id/admission_id 发 `prompt.cancel`，最终为 `terminal/interrupted`。停止后 Gateway 仍 ready，instance_id 不变，没有终止全局服务。没有对其他会话发控制命令；未测试两边同时操作或并发工具占用。

证据：`.agis/hermes-native-probe.json`、`.agis/hermes-native-cancel-probe.json`；探针 `tools/probe-hermes-gateway.py`。停止证据继承首轮 marker/tool 字段，只用于保留上下文，不表示停止回合又读取了文件。

## 已确认的后续接入方向

正式 AGIS 应通过既有 Gateway 创建/接续原生会话，由 Hermes 加载原 profile 的模型、工具、权限和配置。用 session/admission 绑定任务与停止操作，展示真实事件。移除旧桥接的三工具白名单、AGIS 专用 profile 和隐式模型覆盖；不得回落到受限实例并称原生接入。

本次没有将 AGIS 主对话切到该通道，没有迁移旧对话/配置、删除旧 profile，也没有验证完整业务项目或独立验收。正式适配前仍需处理澄清/权限请求往返、断线恢复与防重发、工具事件脱敏、前端接续和并发控制。
