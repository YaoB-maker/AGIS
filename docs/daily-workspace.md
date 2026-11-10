# 日常工作台：Windows 启动与演示

## 启动

安装 Node.js 20 或更高版本。AGIS 的 Node 服务不需要安装 npm 依赖；Hermes 使用它自己安装目录中的 Python 环境。

首次配置时，将项目根目录的 `.env.example` 复制为 `.env.local`，按本机安装情况填写。已有 `.env.local` 时直接编辑，保留原配置和凭证。环境变量优先于 `.env.local`。

双击根目录 `launch-desktop.cmd`，或在 PowerShell 中运行：

```powershell
.\launch-agis.ps1
.\launch-agis.ps1 -Port 5181
.\launch-agis.ps1 -NoOpen
```

入口会检查 Node 版本和 Hermes 的 Python、`hermes-agent/run_agent.py` 路径。默认从 `%LOCALAPPDATA%/hermes` 查找 Hermes；自定义安装使用 `AGIS_HERMES_ROOT`，必要时填写 `AGIS_HERMES_PYTHON`。这里检查的是文件路径，不能证明 Python 依赖、模型凭证或余额可用。

新服务在项目目录下以隐藏进程启动；身份确认后优先打开原生 WebView2 客户端。未构建客户端时会退回 Edge 或 Chrome 的独立窗口，找不到浏览器时使用默认浏览器。`-NoOpen` 只启动或复用服务。后台日志保存在 `.agis/launch-*.out.log` 和 `.agis/launch-*.err.log`，本次启动的 PID 保存在 `.agis/web-<port>.pid`。

端口被占用时，启动器只向 `http://127.0.0.1:<port>/api/identity` 发起 GET。必须成功返回 JSON 且 `app` 严格等于 `agis`，才会复用。其他应用、无身份接口的旧版本、HTML、重定向或超时均明确失败，不会自动换端口或结束占用进程。命令行 `web` 入口执行相同的身份确认。

只想检查路径可运行：

```powershell
node agis.mjs launch-check
```

该检查不调用模型；输出 `ok: true` 仅代表本机路径检查通过。真实连接检查和任务可能使用配置的模型额度，零成本试用请用下文演示。

## 日常使用

打开工作台后输入需求。Hermes 负责对话与计划；AGIS 派发任务、保留证据、独立验收并汇总。运行记录在 `runs/`，工作台状态在 `.agis/`。关闭 WebView2 窗口后客户端隐藏到托盘，后台服务继续运行；双击托盘恢复窗口。再次双击入口会确认身份并复用服务。

若本次启动器新建了服务，WebView2 托盘菜单提供“停止本次启动的 AGIS 服务…”；有活动工作时先确认，再调用工作停止接口并结束对应 Node PID。复用的外部服务不显示停止入口。需要手工终止后台服务时，在任务管理器中按 `.agis/web-<port>.pid` 中的 PID 核对对应 `node.exe` 的命令行确实为本项目 `agis.mjs web`，再结束该进程；不要仅凭可能过期的 PID 结束程序。也可以在前台启动，以便用 Ctrl+C 停止：

```powershell
node agis.mjs web --no-open --port 5180
```

前台命令创建新服务时保持运行；复用已有服务时直接退出，不持有多余进程。Hermes 的分工、隔离与经验记录见 [Hermes 主控说明](hermes-main-agent.md)。

## 零成本演示

```powershell
node agis.mjs demo
# 或使用 Windows 入口；此分支无需安装 Hermes，不打开工作台。
.\launch-agis.ps1 -Demo
```

演示使用两份固定任务契约，模拟并行执行、首次失败和带上下文的改派，写出报告与结束时间。规划、执行与验收均不调用真实模型，不做网络请求，不运行业务命令，不生成 `notes.md` 或 `check.mjs` 等业务文件。

模拟验收记录含 `by: "mock"`、`simulated: true`；演示元信息含 `simulated: true` 和 `finishedAt`。报告中的通过仅表示模拟状态流转，不能用于真实业务验收。输出保存在启动命令所在目录的 `runs/<id>/`，演示工作目录为该目录下的 `demo-workspace/`。Windows 入口固定在项目目录运行。

也可以模拟单个目标：

```powershell
node agis.mjs run "演示一个目标" --adapter mock
```

该命令使用固定单任务计划、mock 执行器并跳过真实独立验收，忽略真实规划器和验收器的选择，不调用模型。`plan "目标" --adapter mock` 也只输出固定模拟计划；默认 `plan`、默认 `run`、网页对话及真实连接测试不属于零成本演示范围。

## 检查与故障定位

```powershell
node --test tests/launch.test.mjs
```

启动测试在临时目录运行，覆盖身份复用、其他应用占用、非 JSON、错误响应、重定向、非法端口、Hermes 路径、Windows 含空格和中文路径、新服务启动及重复启动。演示测试禁止网络和真实执行器、子进程，检查演示收尾及 mock 单目标流程；测试服务结束后自动清理。

找不到 Node 时安装后重新运行入口。Hermes 路径检查失败时修正 `.env.local`；不要把系统 Python 路径当成已配置好 Hermes 依赖的证明。端口冲突时用 `-Port` 选择空闲端口，或自行停止已核实的占用程序。新服务未就绪时按错误消息查看本次启动日志；启动器只清理自己创建的进程。模型不可用时保留实际错误，使用 `demo` 检查本地演示流程。
