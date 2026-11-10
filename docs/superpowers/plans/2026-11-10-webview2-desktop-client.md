# WebView2 Windows 客户端实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用可在当前 Windows 10 环境运行的 WebView2 客户端替换入口前崩溃的 Electron 包装。

**Architecture:** C# WinForms 只承载 WebView2 窗口和托盘，继续加载现有 AGIS HTTP 工作台。PowerShell 负责选择本机 Node、确认或启动服务并把 URL 交给客户端；网页、任务和上传逻辑保持唯一实现。

**Tech Stack:** Windows .NET Framework 4.x、C#、WinForms、Microsoft.Web.WebView2 1.0.3485.44、Node.js 20+

**Spec:** 本次用户明确授权的 Windows 客户端目标，以及 `docs/desktop.md` 中的身份校验、工作区、上传、关闭后继续运行和 smoke 证据要求。

## Global Constraints

- 只监听 `127.0.0.1`，外部来源导航和权限请求默认拒绝。
- 不复制 AGIS 业务逻辑；客户端必须载入现有网页。
- 凭证不回显，测试和 manifest 不记录 `.env.local` 内容。
- 关闭窗口继续运行；只有明确停止本次启动的服务时才结束 Node 进程。
- 输出和 SDK 缓存保持在 `.gitignore` 覆盖目录。

## Review Focus

- 占用的 5180 端口不是 AGIS 时不能打开客户端。
- WebView2 Runtime 缺失时给出明确错误，不能留下后台服务。
- 文件上传按钮必须在一个真实 WebView2 窗口中出现。
- 刷新和断线恢复继续依赖服务端任务管理，不由客户端持有任务生命周期。
- 只停止本次启动的 PID，不得停止复用的外部服务。

### Task 1: 构建和参数校验

**Files:**
- Create: `desktop/webview/AGIS.WebView2.cs`
- Create: `desktop/webview/build.ps1`
- Test: `tests/desktop-webview.test.mjs`

**Interfaces:**
- Produces: `AGIS.exe --url <loopback-url> --agis-user-data <path> --smoke-dir <path> --owned-pid <pid>`
- Produces: `AGIS.exe --check <report.json>` 供自动化验证参数解析。

- [x] 写测试并要求构建脚本、EXE、WebView2 DLL 和 launch-check 报告存在。
- [x] 运行测试并观察因构建入口缺失而失败。
- [x] 实现固定 SDK 校验、C# 编译和参数检查。
- [x] 运行桌面客户端测试并确认通过。

### Task 2: 真实窗口与服务

**Files:**
- Modify: `launch-agis.ps1`
- Modify: `launch-desktop.cmd`
- Modify: `package.json`

**Interfaces:**
- Consumes: `AGIS.exe --url ... --owned-pid ...`
- Produces: 已确认身份的 AGIS URL 和客户端启动行为。

- [x] 复用现有启动器身份检查，并增加客户端优先打开逻辑。
- [x] 通过实际 `-SmokeDirectory` 入口验证客户端存在、服务复用和 smoke 输出。
- [x] 保留 Edge app 模式作为未构建时的后备。
- [x] 运行启动器相关测试及 `npm run test:desktop`。

### Task 3: 真实窗口验收

**Files:**
- Modify: `docs/desktop.md`
- Modify: `desktop/plan.md`
- Modify: `desktop/contract.json`

- [x] 构建客户端。
- [x] 用隔离 profile 启动 smoke，读取 `report.json` 并查看 `window.png`。
- [x] 验证页面标题、上传入口、布局入口、无 renderer `require`。
- [x] 运行 `npm test`、`npm run test:desktop`、`git diff --check`。
- [ ] 清理本轮临时崩溃目录和隔离 profile，提交并推送。
