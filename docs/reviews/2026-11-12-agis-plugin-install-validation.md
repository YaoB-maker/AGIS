# AGIS Hermes 插件安装验证

日期：2026-11-12。

范围：把仓库中已审查的 `agis-dispatch` 插件安装到现有默认 Hermes profile，启用独立 `agis` toolset，并验证插件发现、工具注册和新会话加载。用户已明确授权安装。本次未提交 prompt、未调用模型、未执行业务 Agent、未重启 Windows。

## 安装内容

- 安装目录：现有 Hermes home 下的 `plugins/agis-dispatch`。
- 安装文件：`__init__.py`、`plugin.yaml`。
- 配置变更：仅在顶层 `plugins.enabled` 追加 `agis-dispatch`；修改前已保存同目录配置备份。
- 未修改模型、provider、密钥、权限、其他插件或原有 `plugins.disabled`。
- 未创建 `connection.json`。连接文件包含 admission 专用工具 token，不能预填、提交仓库或由模型生成。

源文件与安装文件的 SHA-256 一致：

| 文件 | SHA-256 |
|---|---|
| `__init__.py` | `CE010ED4C012385C54B741B464D5626C093629AC0EE9E900E38A6B8FBA78847C` |
| `plugin.yaml` | `9D0F13BDD2EBE921CF88CFBC7B829D76E4D515FD3E299569F96FF3D1FB65D2E0` |

## 加载结果

Hermes 自带 Python 插件管理器执行强制发现后返回：

```json
{
  "name": "agis-dispatch",
  "key": "agis-dispatch",
  "kind": "standalone",
  "enabled": true,
  "tools": 5,
  "error": null
}
```

注册的 5 个工具均为 `agis` toolset：

- `agis_capabilities`
- `agis_dispatch`
- `agis_status`
- `agis_wait`
- `agis_cancel`

运行中的 Gateway 执行 no-model `reload-plugins` 后返回 `reloaded=true`，`agis-dispatch` 的 activation 摘要将上述 5 个工具列为 deferred tools。Hermes 源码规定 deferred tools 在 next session 生效。

随后创建了一个不带 prompt 的验证会话。会话信息显示 `profile_name=default`、`enabled_toolsets` 包含 `agis`，且模型和授权状态与原 profile 保持一致。这证明新会话的 toolset 加载成功；没有模型消息、没有工具调用，也没有业务派发。

## 当前调用边界

新 Hermes 会话已经能看到 `agis_*` 工具，但当前调用还不能完成真实派发：

1. 生产启动入口尚未创建 `createDispatchService` 实例，也没有把 `createNativeToolBindings` 及其真实 `verifyCurrent` 接入 `startServer`。
2. 尚无与某个进行中的 Hermes admission 对应的 `connection.json`。
3. 因此插件 handler 会以 `context_unbound` 失败关闭，正式 `/api/native-tools` 入口仍会以 `dispatch_unavailable` 失败关闭。
4. 旧 Hermes 会话不保证热继承新增工具；应在插件刷新后新建会话验证。

这些都是失败关闭的预期结果，不是工具执行成功。HC-11 仍未验收。

## 后续真实调用

真实闭环需要先由主机完成以下接线：

1. 从真实 Gateway receipt 取得 session、admission、Gateway instance、authority epoch 和执行 generation。
2. 为当前父工作冻结 authorization、workspace、预算和 controller 身份，并创建 native binding。
3. 只为本 admission 原子写入 `connection.json`；终态、停止、漂移或服务关闭后撤销。
4. 经用户明确授权后，用真实 Hermes 发起一次小任务，确认 `agis_capabilities`、`agis_dispatch`、`agis_wait/status` 回执回到同一 tool call，再由独立验收 Agent 核对成果。

真实调用还需单独确定模型预算、临时测试目录、执行 Agent 和验收 Agent。本次安装授权不覆盖这些付费或业务执行范围。
