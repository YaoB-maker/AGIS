# AGIS WebView2 客户端

Windows 客户端使用 WebView2 载入现有 AGIS 网页，不复制界面或任务逻辑。窗口关闭后隐藏到托盘，本地服务继续运行；托盘可以重新打开窗口，并可停止本次启动的服务。

构建：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop/webview/build.ps1
```

输出目录为 `dist-desktop/webview-client/`。构建固定使用 Microsoft.Web.WebView2 `1.0.3485.44`，校验 SHA256 后从 NuGet 解包；运行依赖机器已安装的 Microsoft Edge WebView2 Runtime 和 Node.js 20+。

smoke：

```powershell
dist-desktop/webview-client/AGIS.exe `
  --url=http://127.0.0.1:5180 `
  --agis-user-data=dist-desktop/smoke-webview-profile `
  --smoke-dir=dist-desktop/smoke-webview
```

smoke 会保存实际窗口截图和页面状态，完成后只关闭客户端窗口，不停止服务。
