# AGIS Windows 桌面客户端

Electron 原生窗口载入 AGIS 本地 HTTP 服务。服务端仍保持零运行时 npm 依赖；Electron 和 electron-builder 只装在 `desktop/node_modules/`。

## 安装工具与构建

Windows x64、Node >= 22.16（桌面构建工具要求）和 npm，联网下载依赖：

```powershell
$env:ELECTRON_CACHE = Join-Path $PWD 'desktop/.cache/electron'
npm run desktop:install
npm run test:desktop
npm run desktop:build
```

产物：`dist-desktop/AGIS-0.1.0-win-x64-portable.exe`。无签名、无发布，构建脚本明确 `--publish never`。开发运行 `npm run desktop`；已有 demo/run/doctor/web/test scripts 保留。

版本锁定 Electron 45.2.3、electron-builder 26.18.1，使用 npm 官方 registry 查询；依据 [Electron 安全设置](https://www.electronjs.org/docs/latest/tutorial/security) 与 [electron-builder v26 配置](https://www.electron.build/v26/docs/configuration/)。builder 的配置 schema 使用 v26，不混用 v27 的重命名字段。

## 工作区与服务身份

开发模式默认仓库目录；打包后默认 `%APPDATA%/AGIS/workspace`（具体路径以“AGIS → 显示工作区路径”为准）。菜单可选择下次启动的目录，也可使用绝对路径参数：

```powershell
.\dist-desktop\AGIS-0.1.0-win-x64-portable.exe --agis-workspace="D:\MyAGIS"
```

`.env.local`、`.agis/`、`runs/`、上传等都属于所选工作区，不能位于 app.asar/程序资源目录。客户端不会自动复制旧项目凭证；需要时在所选目录配置 `.env.local`，或使用已有项目目录。loadEnv 在 import server 前执行。Hermes/Python、外部 agent CLI 与模型连接仍需要环境中单独配置，并未随桌面包安装。

只探测 `http://127.0.0.1:5180/api/identity`；`app=agis`、`version=1`、`workspace` canonical 实际路径一致才复用。旧版缺少 workspace、其他项目或未知服务均不会载入，客户端另起 port 0 服务并核实身份。若另有非 5180 服务持有相同工作区写锁，启动会明确失败，不抢锁或停止对方。

## 关闭与退出

窗口右上角关闭和 Alt+F4 隐藏到托盘，工作继续。双击托盘恢复窗口；托盘或 AGIS 菜单“退出 AGIS…”/Ctrl+Q 显式退出。有自身活动工作时默认继续后台运行，选择“停止工作并退出”才请求停止，等待任务清理后关闭服务。复用的共享服务始终不关闭。选择新目录在下次启动生效，不中断当前任务。

BrowserWindow 明确 `contextIsolation:true`、`nodeIntegration:false`、`sandbox:true`；无 renderer 到主进程任意 IPC 桥。拒绝新窗口、跨来源导航、权限请求。工具 `tools/**` 放在 app.asar.unpacked；Hermes adapter 由后端所有者将 Python bridge 参数转换为解包路径。

## 验证证据

`npm run test:desktop` 仅运行 `tests/desktop*.test.mjs`。不更改或代跑上传、jobs、后端验收范围。可用以下参数将冒烟数据、截图和 report 保存在工作区内：

```powershell
.\dist-desktop\AGIS-0.1.0-win-x64-portable.exe --agis-user-data="C:\absolute\AGIS\desktop\.cache\smoke-user" --agis-smoke-dir="C:\absolute\AGIS\dist-desktop\smoke"
```

report 包含打包状态、workspace、服务所有权、identity、实际 webPreferences、页面文本、可见窗口、关闭隐藏与关闭后服务存活。不会记录环境变量或凭证。此参数仅用于本地诊断，不自动退出、不调用模型。

本轮最终构建状态与证据待实际构建后补充；上传 UI 仍在并行开发期间的包仅为流程验证版。
