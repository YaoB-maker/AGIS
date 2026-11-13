# T-209 可信连接管理与探测 API

日期：2026-11-13，北京时间。范围：连接 CRUD、保存前探测、探测查询与取消、本机候选发现、统一 HTTP 请求守卫及回归。真实 Agent、客户端 UI 和桌面闭环不在本任务内。

## 实现

- 新增 `GET/POST /api/agent-connections`、`PATCH/DELETE /api/agent-connections/:id`、`POST /api/agent-discovery`、`POST /api/agent-connections/probe`、`GET /api/agent-probes/:probeId` 和 `POST /api/agent-probes/:probeId/cancel`。
- CRUD 以 `expectedRevision` 做乐观并发控制；删除保留墓碑。编辑或禁用后目录读取立即反映新修订，不重启服务。
- 保存前探测只生成元数据计划；运行中同描述请求复用 `probeId`，描述或环境引用变化生成新指纹。API 不保存连接，也不发 prompt、tools/call、sampling 或安装请求。
- 探测计划固定原 owner；取消校验本次 `probeId`、owner 和描述。重复取消返回原回执，只有真实进程树关闭后才签发 `confirmed=true`，未确认时保留 `unknown`。
- 统一请求守卫在任何路由、存储写入和进程启动前检查回环 Host、同源 Origin、`Sec-Fetch-Site`、请求体上限、JSON Content-Type 与敏感 URL 参数。非法请求的 `storeWrites=0`、`spawn=0`。
- 公开连接视图保留程序、参数、能力与修订，隐藏 `credentialRef` 和 `envRefs` 的具体引用，只公开环境变量名与凭证是否存在。持久记录仍保留主机解析所需的显式引用。
- 本机发现只接受绝对目录，拒绝目录项路径穿越；扫描阶段只读文件元数据，不执行候选程序。

## TDD 暴露并修复

- 重复探测曾重新生成 owner，导致 `probeId` 无法复用；现在先按描述指纹复用活动探测。
- 探测 API 曾把内部报告嵌套返回，客户端无法直接读取状态；现在返回扁平公开报告，同时内部持久化描述供重启后核对取消。
- 取消曾重新生成计划 owner 并在缺失探测时创建取消文件；现在使用冻结 owner，未知探测在写入前返回 404。
- 取消文件曾复用进程级临时文件名，并发取消发生冲突；现在每次使用唯一临时文件并原子替换。
- 探测指纹曾漏掉 `envRefs`，仅改变凭证引用仍可能复用旧探测；现在引用变化使探测失效。
- 连接契约曾只识别部分字段的内联凭证；现在显示名、程序版本、profile 引用、程序路径、URL 参数和启动参数统一拒绝合成凭证，显式引用继续允许。
- 探测记录曾只写公开视图，重启后无法重建取消计划；现在持久化描述，API 响应仍不暴露描述。
- 原始 Host 曾被用于构造请求 URL，伪 Host 可在守卫前影响解析；现在 URL 固定使用回环基址，Host 只用于严格校验。
- 超大旧聊天请求曾从历史 `500` 变成守卫 `403`；现在保留早拒绝，同时兼容旧入口状态码。
- 取消回执与探测终态已用直接回归固定：即使 `cancel()` 返回已受理，只要报告的 `processReleased` 不是 `true`，最终状态保持 `unknown`、原因 `process_release_unconfirmed`，回执的 `confirmed` 仍为 `false`。

## 验证

- 连接、探测和 HTTP 联合回归：`35/35`，0 失败/取消/跳过，约 24.6 秒。
- T-209 计划指定 HTTP 回归：`9/9`，0 失败/取消/跳过。
- 工作区兼容回归：`19/19`，包含超大请求、持久锁和旧聊天入口。
- 完整 `npm test`：最终 `625/625`，0 失败/取消/跳过，72.3 秒；此前 `622/623` 的旧超大请求状态码兼容问题已修复。
- `node --check` 覆盖新增 API、请求守卫、服务入口与探测模块；`git diff --check` 通过，仅有既有 LF/CRLF 提示。

测试运行于允许本地子进程的环境。Windows 沙箱中的 `spawn EPERM` 不作为通过证据。未调用真实 Agent 模型，未安装 Agent，未修改原生配置，未验证浏览器或 WebView2 管理界面。

结果：PASS（本地组件、HTTP 与最终完整回归验证）；客户端与桌面验收另行记录。
