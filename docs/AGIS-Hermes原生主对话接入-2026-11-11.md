# Hermes 原生主对话接入

## 授权、范围与运行行为

用户明确要求沿用其 Hermes 框架、配置、工具和权限，任务在 Hermes 中可见与接续；授权持续实现并自行验证，常规步骤不再逐步提问。本次替换默认主对话入口，不启动被测电商项目开发，不删除旧 profile、旧历史或旧设置，不提交、推送或部署。

入口：`src/web/chat.mjs` → `src/native-hermes.mjs` → `tools/hermes-gateway.py` → 用户现有 Gateway。消息不再经过受限的 JSON 主控计划。原 profile 负责模型、工具、权限、默认 cwd 和本来具备的委派能力；AGIS 不传 model/provider/toolsets/yolo/API 配置，不重新设置全局权限。只有测试依赖显式注入 `runMain` 时保留旧主控单测入口，不作为线上故障回落。

AGIS 的工作持久记录、串行接单、整项期限和停止入口继续保留。默认主对话模型设置页明确显示沿用 Hermes，拒绝修改另一套 AGIS 设置来冒充切换 Hermes。旧“项目与目标”的阶段管线仍是原实现，未在本轮迁移；该入口的模型设置和独立验收不能与原生主对话混称。

## 会话与事件

每个 AGIS 工作区保存独立的原生会话绑定。Hermes 的标题具有身份解析语义：固定同标题创建会复用同一会话。实测发现后，新绑定改用带唯一标识的标题；后续按保存的 session_id 接续，不靠同标题猜测。

每项工作使用持久 input_id 和 admission_id，响应丢失或进程退出时不自动重发业务消息。Gateway 不可用时明确失败，不创建另一套 Agent。连接失败不算完成；停止只针对该会话与回合，确认不了停止则记录 interrupted，需要在 Hermes 核查。

公开答复流、工具名称、状态事件进入前端，内部 reasoning/thinking 事件不转发。澄清和权限请求显示回应卡片，回应由主机绑定当前 job、prompt_id、原 execution_generation；权限只能选择 Hermes 原请求给出的选项。输入框草稿、焦点和光标在状态刷新期间保留。Hermes 全局配置不在 AGIS 中更改。

## 验证与缺陷修复

- 第一次真实 HTTP 测试成功读取中文文件，但澄清事件触发 Python emit 参数名冲突而退出。修正事件函数参数名，并通过 cleanup_only 入口定向取消本测试遗留回合。第一次清理命令因可能重发任务被自动审批拒绝，最终采用不包含 create/submit 的专用清理分支。
- 修复后真实 AGIS HTTP 入口完成：中文路径 read_file、公开答复流、clarify 回应往返、工作停止。最终隔离复验文件 `.agis/native-http-IVYkoh/verification.json`；三项分别 succeeded、succeeded、cancelled。此次生成的 session_id 与此前固定标题测试不同。
- 浏览器在日常 `5180` 服务实际提交澄清测试，刷新页面后问题仍可回答。输入草稿、焦点和光标在轮询后保持；点击发送后显示 `AGIS_UI_OK`，工作结束，发送按钮恢复。
- 日常服务浏览器实际点击停止按钮，测试工作显示 cancelled，随后发送只读原项目路径核查；Hermes 实际调用 read_file 读取 `D:\跨境电商项目\跨境电商项目\远帆跨境\项目开发文档\智慧中台AI应用_08-15\18_开发计划_TODOList.md` 前三行，答复包含正确标题“补货 Agent MVP · 开发计划 TODO List（v1.0）”。记录 `e7d14bc4-493b-4b0f-9259-7076ad595483`，没有开发或修改原项目。
- 正常权限完整回归 519/519 通过，无跳过，日志 `.agis/native-gateway-final-regression.log`。随后仅调整等待回应文案及输入焦点保留，UI 单文件 10/10 通过，并完成浏览器实测。
- 空闲检查确认无活动任务后重启 AGIS 5180 服务加载新入口；未重启用户 Hermes。旧运行记录全部保留。
- 补做启动阶段预停止实测：桥接同时收到初始请求和 stop 时，返回 interrupted，不创建会话/任务状态文件，不提交模型请求。补做未确认停止的工作层回归，记录 interrupted 与 needsUser，不冒称 cancelled；新增及相关用例 23/23 通过。
- 桌面自动刷新因 Windows 工具连续返回 USER_CONTROL 未执行；没有抢占用户桌面。浏览器独立验证窗口已加载新前端，原 AGIS 桌面窗口需刷新才能加载。

## 验证边界

真实权限弹窗没有通过改变用户权限来强制触发；权限选项隔离与回应回执由单元测试覆盖，澄清请求由真实 UI 与 HTTP 测试覆盖。没有验证长时间并发工具冲突、全 Gateway 断线重连、秘密/sudo 请求、跨版本兼容或旧项目阶段管线迁移。原生任务完成只表示 Hermes 回合完成，界面明确不等同于 AGIS 独立验收通过。
