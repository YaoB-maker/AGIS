# AGIS —— Agent Guild Intelligence System

> 当前后续开发入口：[客户端添加 Agent、自动检测与通用调用计划](docs/superpowers/plans/2026-11-13-agent-connections.md)、[设计补充](docs/superpowers/specs/2026-11-13-agent-connections-design.md)、[任务状态](TODO.md)、[10Router运行模式分析](docs/reviews/2026-11-13-10router-runtime-analysis.md)。连接契约、存储、静态发现、无模型探测、通用 ACP、Codex app-server、Claude 结构化 CLI fake 驱动、动态目录/冻结快照、可信连接 HTTP API、客户端管理入口及动态连接派发已通过本地组件、Chromium 和 WebView2 fake Agent 验证；派发意图、预算预留和回应先持久化，ACP 权限等待/回应和重启未知态已有回归；真实 Agent 业务调用、父子停止与原会话闭环尚未完成；下文描述现有工作台基线。

连接目录只返回 Agent 的公开能力、授权角色和证据状态，不返回原始启动环境或凭证引用。协议由驱动注册表解析，同协议的新 Agent 只需新增连接数据；任务快照固定 connectionId、revision、Driver 版本、连接契约和指纹。模型网关与 MCP 工具服务保留分类，不会因存在接口而获得 execute/verify。客户端现可发现、手动输入命令或 URL、导入声明式连接描述，并在保存前完成元数据探测；编辑、禁用、删除和重启读取均使用持久连接档案。当前证据使用本地 fake Agent，真实连接握手、业务调用和原会话闭环归 T-211 至 T-219。

当前整合版提供“项目与目标”页面：注册本机 Git 项目，生成阶段计划，核对范围、预算和验收后明确批准并启动。默认最多两个项目、两个 Agent 外层调用并发；同项目写入串行，交付后可预览并明确采用成果。原聊天与任务入口保留。阶段余额接力只使用目标选定的执行器及冻结规则，详见 [Agent 接力](docs/model-relay.md)。

文件上传：输入框支持选择、拖放与粘贴图片，单文件20MB、每任务最多8个附件。见 [上传说明](docs/uploads.md)。Windows 原生 WebView2 客户端的构建、启动和验收见 [桌面说明](docs/desktop.md)。余额不足时的主机受控模型接力、候选判断和审计边界见 [Agent 接力](docs/model-relay.md)。


当前网页已接入 Hermes 主 Agent：负责对话、规划和基于验收的经验复盘，AGIS 保留执行与独立验收。Windows 双击 `launch-desktop.cmd` 进入原生客户端，或运行 `node agis.mjs web --no-open` 只启动网页服务。详见 [日常工作台：启动与零成本演示](docs/daily-workspace.md) 和 [Hermes 主控说明](docs/hermes-main-agent.md)。下文保留基础管线与命令行用法。

首次配置参考 `.env.example`，将需要的配置填入 `.env.local`，保留已有凭证。Windows 入口检查 Node ≥ 20 与 Hermes 路径，隐藏启动后台服务并打开窗口。端口已占用时，必须 GET `/api/identity` 确认 `app=agis` 才复用，否则明确失败；旧版本无身份接口也不会复用。换端口可运行 `.\launch-agis.ps1 -Port 5181`。

模型接力只处理明确分类为余额或额度耗尽的失败。主机按冻结的“积分 → 订阅 → 免费 → 现金余额 → 按量 → 未知”顺序选择候选，每个角色最多接力一次。认证、网络、超时和验收异常不会触发接力。`node agis.mjs doctor` 和网页设置只读取库存；实际模型调用必须由用户明确触发，且本仓库的自动化测试不代表真实付费调用已经通过。

> 一个主 agent 接需求、拆活、派出去、验收、汇总的最小实现。
> 零运行时依赖，只用 Node 自带模块（Node ≥ 20，ESM）。

## 项目定位

AGIS 是一条「**接需求 → 拆活 → 派发 → 验收 → 改派 → 汇总**」的编排管线：

1. **主 agent** 拿到一句人话目标（`goal`），交给规划器拆成 1~4 个可以并行执行的子任务；
2. 每个子任务都打包成一份**任务契约**，执行者（worker）看不到主对话，所有上下文都写在契约里；
3. 执行者按并发上限被派发出去，交回结构化的**结果契约**；
4. 每个结果由**独立会话**逐条对照验收标准复核，不信执行者自述；
5. 失败或验收不过的任务不会就地咽下：带着失败三件套和验收意见**改派一次**（最多两次尝试，第三次基本是烧钱碰运气）；
6. 主 agent 汇总所有任务与验收结论，落盘成一份运行报告，报告里能看出同一条任务是第几次才做成的。

AGIS 的核心不是调度，而是两样东西：

- **任务契约**：派下去之前就定义清楚目标、验收标准、可改动路径边界，少一个字段直接拒绝派活；
- **独立验收**：worker 说「我做完了」不算数，另起一个会话去读真实文件、跑真实命令核对。

**AGIS 不是 tmux 会话管理器。** 它不管控终端窗口的创建、分屏、attach/detach；它把任务拆开、派给 worker 会话去执行，再用另一个会话验收，最后汇总成报告。全程围绕「任务契约 + 独立验收」，和 tmux 的会话复用是两回事。

## 目录结构

```
AGIS/
├── agis.mjs                  命令行入口：help / demo / run / plan / runs
├── package.json              零依赖，ESM（"type": "module"），Node ≥ 20
├── demo-workspace/           demo 命令的沙盒工作目录（运行时自动创建）
├── runs/                     运行产物：一次运行一个目录
├── tasks/                    任务/探针等辅助文件（运行时产物不落这里）
└── src/
    ├── contract.mjs          任务契约与结果契约的形状、校验、渲染
    ├── planner.mjs           规划器：把一句话目标拆成多份任务
    ├── orchestrator.mjs      执行器：按并发上限派发、收结果、挖 JSON
    ├── verifier.mjs          验收器：独立会话逐条核对验收标准
    ├── retry.mjs             改派器：失败后带着失败上下文再派一次
    ├── store.mjs             运行状态落盘：一个 run 一个目录一棵 JSON 树
    └── adapters/
        ├── mock.mjs          假执行器：不联网不花额度，验证管线本身
        └── claude.mjs        真执行器：把本机 claude 二进制当 worker
```

各文件职责：

- **`agis.mjs`** —— 唯一的命令行入口。解析参数后走主流程：规划 → 执行 → 验收 → 落盘 + 汇总。支持的命令：
  - `help` 打印用法；
  - `demo` 跑一遍零成本演示（mock 执行器）；
  - `doctor` 只读检查本机执行器、路由配置和 Magpie 库存；
  - `run "<目标>"` 跑真实编排；
  - `plan "<目标>"` 只拆任务不执行；
  - `runs` 列出历史运行。
  可选项：`--cwd <路径>`、`--adapter claude|mock`、`--concurrency <n>`、`--no-verify`。

- **`src/contract.mjs`** —— 定义两样核心形状：任务契约（`makeTask`）和结果契约（`makeResult`），并做从严校验。任务契约字段：`id`、`title`、`goal`、`acceptance`（验收标准）、`allowedPaths`（可改动路径边界）、`cwd`、`budgetMs`；状态机：`pending → running → ok / failed / rejected`。结果契约里，失败必须带三件套（`blockedAt` / `changed` / `nextApproach`），缺了会降级成可读记录而不是静默通过。`renderTaskPrompt` 把契约渲染成给 worker 看的提示词。

- **`src/planner.mjs`** —— 规划器，主 agent 唯一职责是把一句人话拆成几份能派的活。调用 claude 输出严格 JSON；解析失败重试一次，再失败就退化成单任务模式（宁可派一个大活，也不让链路卡在解析上）。故意收紧到 `MAX_TASKS = 4`，任务越少验收越认真。

- **`src/orchestrator.mjs`** —— 执行器。按 `concurrency` 上限并发派发任务，收回时用 `extractResult` 从 worker 输出里挖出结果 JSON；挖不到就当失败处理，绝不当成功。这里刻意不做重试——重试是主 agent 的判断，不是管线的默认动作。

- **`src/verifier.mjs`** —— 验收器，AGIS 和别的编排器最不一样的地方。不信执行者的自述，另起一个独立会话，按验收标准逐条核对（需要看文件就看文件、需要跑命令就跑命令），输出 `pass` / `fail` 加一句理由。执行者已经自报失败的任务直接沿用失败结论，不浪费一次验收。

- **`src/retry.mjs`** —— 改派器。失败之后干什么，是这套东西从 demo 变成能用的分水岭。规则很克制：只改派一次（`MAX_ATTEMPTS = 2`），而且新任务的 `goal` 里必须写清楚「上次卡在哪、已经改了什么、下次该换什么办法」，否则重派等于把同一件事再赌一遍，纯烧额度。验收员的意见也会一并带上——那往往比 worker 自述更准。

- **`src/store.mjs`** —— 运行状态落盘。一次运行一个目录，一棵 JSON 树，不用数据库——坏了直接删目录，人也能看懂，出事能手工回滚。提供 `createRun` / `writeJson` / `readJson` / `writeRaw` / `listRuns`。

- **`src/adapters/mock.mjs`** —— 假执行器（`runMock`）。不联网、不花额度，专门用来验证编排管线本身。不是玩具：想确认「契约写没写清楚、验收会不会误判」时，跑 mock 比跑真模型快且结果可复现。

- **`src/adapters/claude.mjs`** —— 真执行器（`runClaude`）。把本机 `claude` 二进制当 worker：直接 spawn 可执行文件（不经过 shell，避免 Windows 引号转义问题）；提示词走 stdin（不拼命令行）；stderr 单独收（不合并噪音）。`pickJson` 从 stdout 里捞出带 `result` 字段的 JSON。

- **`runs/`** —— 运行产物目录。每次 `run` / `demo` 生成一个以时间戳 + 随机后缀命名的子目录，里面有：
  - `meta.json` 运行元信息（目标、执行器、并发、起止时间）；
  - `plan.json` 拆好的任务列表；
  - `plan.raw.txt` 规划器的原始输出（事后查规划有没有跑偏）；
  - `report.md` 汇总报告；
  - `tasks/<id>.task.json`、`tasks/<id>.result.json`、`tasks/<id>.verify.json` 每个任务的契约、执行结果与验收结论。

- **`tasks/`** —— 任务与探针等辅助文件（如 `_probe/probe.txt`，用来验证运行环境）。运行时代码不往这里写，运行产物统一落在 `runs/`。

## 使用示例

环境要求：Node ≥ 20，`run` 命令还需要本机装好 `claude` 命令。

**1. 零成本演示（不联网、不花额度）：**

```bash
node agis.mjs demo
```

演示模式用固定契约和 mock 执行器演示：契约校验 → 并行派发 → 模拟验收 → 失败改派 → 汇总，产物落在 `runs/`。不调用真实模型或验收、不生成业务文件；报告会标注模拟，元信息记录结束时间。Windows 也可运行 `.\launch-agis.ps1 -Demo`，无需安装 Hermes。

`node agis.mjs run "演示一个目标" --adapter mock` 使用固定单任务计划并跳过真实独立验收，同样不调用模型。默认 `run`、`plan` 和网页对话可能消耗模型额度。

**2. 接一个真实目标（run 后跟一个用引号括起来的目标）：**

```bash
node agis.mjs run "给项目补一份 README.md，说明用途和用法"
```

会依次打印「① 规划 → ② 执行 → ③ 验收 → ④ 汇总」，并把全部产物写到 `runs/<运行ID>/`。常用选项：

```bash
node agis.mjs run "修一下登录接口的超时处理" --concurrency 3
node agis.mjs run "给核心模块补测试" --no-verify
node agis.mjs plan "把这件事拆开看看"        # 只拆任务，不执行
node agis.mjs runs                            # 看历史运行
```

## 设计约定

- **worker 看不到主对话**：所有上下文都必须写进任务契约，契约外不传任何信息。
- **结果必须结构化**：交差是 JSON，必须带证据（改了哪些文件、跑了哪些命令）。
- **验收是独立的**：不信执行者的自述，另起会话按标准查真实文件、跑真实命令。
- **失败必须回答三件事**：

  > **卡在哪 / 改了什么 / 下次怎么办**

  也就是 `blockedAt`（卡在哪一步）、`changed`（已经改了什么、能不能回滚）、`nextApproach`（下次换什么办法）。少了任何一件，都不算一次合格的失败交差；交差格式不合规（挖不出 JSON）也会被当失败处理，绝不静默通过。
