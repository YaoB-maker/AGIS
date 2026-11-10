# Windows 客户端实施记录

范围与验收以 `contract.json` 及用户明确要求为准；共享工作区保留现状，不提交。

Electron 45.2.3、44.9.3、43.3.0 和 28.3.3 在当前 Windows 10 环境中都会于 JavaScript 入口前以 `EXCEPTION_BREAKPOINT` 退出；全新解压和正确 SHA256 运行时同样复现。因此桌面入口改为 Windows 原生 WinForms + WebView2。客户端只承载现有网页，任务、上传、刷新恢复和停止仍由 AGIS HTTP 服务实现。

执行结果：

- [x] 用测试先定义 WebView2 构建、依赖文件和参数检查。
- [x] 固定 Microsoft.Web.WebView2 `1.0.3485.44` 并校验 SHA256。
- [x] 实现 WinForms 窗口、托盘、仅本机导航、权限拒绝和 smoke 截图。
- [x] 启动器优先打开 `dist-desktop/webview-client/AGIS.exe`，未构建时保留 Edge app 模式后备。
- [x] 复用服务必须同时匹配 `app=agis`、`version=1` 和规范化工作区路径。
- [x] 通过真实启动入口加载正在运行的 5180 服务。
- [x] smoke 验证窗口可见、标题正确、无 renderer `require`、上传入口和布局入口存在。
- [x] smoke 验证关闭窗口后隐藏、托盘可用、调用恢复入口后窗口重新可见。
- [x] 清理 Electron 崩溃实验目录、旧 portable 包、旧运行时和重复 SDK 缓存。

验证不调用付费模型。WebView2 窗口、上传入口和身份复用已验证；真实模型可用性仍需可用模型服务单独验证。
