# AGIS Windows 桌面客户端

AGIS 使用原生 WinForms 外壳承载 Microsoft Edge WebView2，并继续加载现有本地网页。任务计划、执行、停止、刷新恢复、文件上传和经验记录仍只在 HTTP 服务中实现，客户端不复制业务逻辑。

## 前置条件

- Windows 10/11 x64。
- Node.js 20 或更高版本。
- Microsoft Edge WebView2 Runtime。当前 Windows 和 Edge 通常已经安装。
- Hermes 或其他主 Agent 的 Python、源码和模型配置已经按 `.env.local` 配好。

客户端不安装模型、Python、Hermes 或外部 Agent CLI。网页仍支持选择、拖放和粘贴图片，单文件上限 20MB，每任务最多 8 个附件。

## 构建

```powershell
npm run desktop:build
```

产物位于 `dist-desktop/webview-client/`。构建脚本下载并校验 Microsoft.Web.WebView2 `1.0.3485.44`，使用 Windows 自带的 .NET Framework 编译器生成 `AGIS.exe`，同时复制托管程序集和 x64 loader。

也可以直接运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File desktop/webview/build.ps1
```

`desktop-webview` 测试会从空输出目录构建一次，并验证 EXE、运行库和启动参数；它不调用模型。

## 启动

双击 `launch-desktop.cmd`，或者运行：

```powershell
npm run desktop
```

启动器依次检查 Node 和 Hermes 本地配置，然后：

1. 探测 `http://127.0.0.1:5180/api/identity`。
2. 只有身份请求成功，且 `app=agis`、`version=1`、规范化工作区路径与当前项目一致时才复用现有服务。
3. 端口没有服务时，在后台启动 `node agis.mjs web --no-open --port 5180`。
4. 等待身份接口可用后，打开 WebView2 客户端。

端口被其他程序占用、身份不匹配或 Hermes 配置缺失时，启动器会报错，不会打开未知页面。未构建 WebView2 客户端时，启动器会退回 Edge `--app` 独立窗口模式。

当前桌面入口使用仓库根目录作为工作目录。网页、`.agis/`、`runs/`、上传文件和 `.env.local` 均留在该目录；不会从旧安装自动复制凭证。

## 窗口、托盘与退出

窗口关闭按钮和 Alt+F4 会把客户端隐藏到系统托盘，Node 服务继续运行。双击托盘图标可以恢复窗口。

托盘菜单中的“退出客户端（工作继续）”只关闭原生窗口。若本次启动器新建了 Node 服务，菜单还会显示“停止本次启动的 AGIS 服务…”；存在活动工作时会先要求确认，再调用各工作的 stop 接口并等待服务进程结束。复用的外部服务永不显示停止入口。

客户端拒绝跨来源导航、新窗口和 WebView2 权限请求。页面 JavaScript 没有 Node `require`，文件上传通过标准 WebView2 文件选择器完成。

## Smoke 验收

通过实际启动入口打开窗口并保存截图：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File launch-agis.ps1 `
  -SmokeDirectory "C:\absolute\AGIS\dist-desktop\smoke-webview"
```

也可以直接调用客户端：

```powershell
.\dist-desktop\webview-client\AGIS.exe `
  --url="http://127.0.0.1:5180" `
  --agis-user-data="C:\absolute\AGIS\.agis\webview2-smoke" `
  --workspace="C:\absolute\AGIS" `
  --smoke-dir="C:\absolute\AGIS\dist-desktop\smoke-webview"
```

smoke 会生成 `report.json` 和真实窗口截图 `window.png`，检查标题、页面文本、没有 renderer `require`、上传入口和布局入口，再触发关闭隐藏与托盘恢复，最后只关闭客户端窗口，不停止服务。`report.json` 不记录环境变量或凭证。

2026-11-10 实测使用 WebView2 Runtime `157.0.4341.42`：窗口可见，标题为 `AGIS · AI 协作工作台`，`node` 为 `undefined`，`uploadAdd` 与 `layoutReset` 均为 `true`；`trayAvailable`、`windowHiddenAfterClose` 和 `windowRestoredAfterTrayShow` 均为 `true`。完整套件 200 项通过，桌面专项 1 项通过，该专项内部构建客户端并覆盖普通与 `owned-pid` 启动参数。

## Electron 停止使用的原因

桌面原型曾使用 Electron。当前机器上 Electron 45.2.3、44.9.3、43.3.0 和 28.3.3 都在应用 JavaScript 执行前以 `0x80000003`（`EXCEPTION_BREAKPOINT`）退出；全新解压并通过 SHA256 校验的运行时仍能复现。继续降级会增加不受支持版本的安全风险，因此正式入口改用 WebView2。
