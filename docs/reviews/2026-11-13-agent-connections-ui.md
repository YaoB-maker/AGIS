# T-210 客户端添加、检测和管理闭环

日期：2026-11-13，北京时间。范围：客户端 Agent 管理入口、发现与导入、保存前探测、编辑与生命周期操作、持久读取，以及 Chromium/WebView2 fake Agent 冒烟。真实 Agent 模型业务调用和原 Hermes 会话回传不在本任务内。

## 实现

- `src/web/agent-connections.js` 提供独立管理交互，支持本机发现、手动路径、HTTP URL、声明式 JSON 导入、探测轮询与取消、保存、编辑、禁用和删除确认。
- 保存连接必须同时提交有效的 `probeId` 和 `descriptorFingerprint`。连接描述、角色或启动参数在探测后改变时，客户端清空旧证据并要求重新检测；服务端再次按冻结描述校验，不能只依赖客户端状态。
- 已有连接重新探测时，公开视图只提供环境变量名。客户端不发送 `envRefs`，API 从持久 store 合并原引用，保证同一连接探测和保存使用相同指纹。
- 公开连接视图不返回原始 `envRefs` 或 `credentialRef` 值；客户端展示凭证是否存在和环境变量名。`authMethods` 对象显示可读的 `name` 或 `id`，没有授权方式时显示 `No authentication`。
- Agent 管理弹窗采用固定头部与内部滚动管理区，旧“当前执行器”区域不再占用管理列表空间。375×600 下管理区独立滚动、无横向溢出，键盘焦点可到达关键输入和按钮。
- `src/web/server.mjs` 提供 `/agent-connections.js`，巡检页面测试同步脚本加载顺序，避免管理模块未初始化。

## TDD 暴露并修复

- 新版 Chromium 使用 `v` 正则模式，字符类中未转义的连字符导致页面脚本错误；现使用 `pattern="[a-z0-9][a-z0-9._\\-]{0,63}"`。
- 授权方式对象曾直接插值，显示为 `[object Object]`；现从对象读取 `name` 或 `id`。
- `attachProbeEvidence()` 曾因参数遮蔽函数名而失败；已消除命名冲突。
- 已有连接重新探测时曾漏掉保存的环境引用，使探测与保存指纹不同；API 现在合并 store 中已有 `envRefs`。
- 探测后修改名称、角色或启动描述曾可能沿用旧证据；现在客户端清空探测状态，服务端继续校验冻结描述。
- 管理弹窗曾随内容增高而整体滚动，窄屏和低高度会挤压管理区；现在弹窗 `overflow:hidden`，管理区 `flex:1;min-height:0` 独立滚动。

## 验证

- 联合回归：

```powershell
node --test tests/agent-connections-ui.test.mjs tests/agent-connections.test.mjs tests/agent-connections-http.test.mjs tests/ui-workspace.test.mjs tests/desktop-webview.test.mjs
```

结果：`51/51` 通过，0 失败/取消/跳过。

- 完整回归：`npm test` 为 `642/642`，0 失败/取消/跳过，约 72 秒。
- 真实 Chromium：在 `http://127.0.0.1:5197` 使用本地 fake Agent 完成新增、探测、保存、关闭重开读取；服务不重启时新增第二个同协议 Agent；页面控制台最终 0 错误；375×600 下无横向溢出，管理区可独立滚动。
- 真实 WebView2：Runtime `157.0.4341.46`；完成新增、探测、保存，确认管理区滚动、无 `[object Object]`、授权显示 `No authentication`、renderer 无 Node `require`。官方 smoke 确认窗口可见、托盘可用、关闭隐藏及托盘恢复。
- 本轮使用本地临时截图、WebView2 smoke 报告和交互记录核对上述结果；这些运行产物不作为产品依赖提交。

上述测试使用允许本地子进程的环境。Windows 沙箱的 `spawn EPERM` 不作为通过证据。

## 证据边界

- 已证明客户端和真实桌面宿主可以管理本地 fake Agent 的连接数据，并能持久读取。
- 未证明真实 Claude、Codex、Qoder、DSH 或 TRAE 的业务握手与任务执行。
- 未调用真实付费模型，未安装 Agent，未修改原生 Agent 配置。
- 动态派发、任务级回应、取消回执、恢复、独立验收和原 Hermes 会话闭环分别归 T-211 至 T-219。

结果：PASS（客户端、HTTP、真实 Chromium/WebView2 fake Agent）。
