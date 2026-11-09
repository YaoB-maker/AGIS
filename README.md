# AGIS —— Agent Guild Intelligence System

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

演示模式用 mock 执行器把整条管路跑一遍：契约校验 → 并行派发 → 验收 → 汇总，产物落在 `runs/`。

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
