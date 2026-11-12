# T-110 原生恢复、目录绑定与回执对账验证

日期：2026-11-12
任务：T-110 恢复父子任务和目录/回执绑定
结果：PASS（离线实现与本地回归）；真实 Gateway、真实模型和 Windows 重启尚未验收

## 结论

本轮关闭了重启后无证据重放、目录漂移、Gateway 实例变化、初始快照导入其他 admission、unknown 父租约提前释放和恢复破坏损坏记录等风险。恢复路径只读取或控制原回合；无法取得同一主机冻结身份下的权威终态时，工作保持 execution_unknown。

这些结论来自本地文件、真实 Python 桥接进程和受控假 Gateway 传输层测试。没有调用真实模型，没有修改或启用 Hermes 配置，没有对运行中的 Hermes 会话签发 binding，也没有执行真实 Windows 重启，因此不宣称 HC-11 真实闭环或 T-115 环境验收完成。

## 实现边界

- 首次恢复前备份原始 JSON 元数据，包括损坏记录、runs/*/meta.json 与 learning.json；不复制业务输出、模型配置或凭据。失败不发布完成标记，可保留首次失败现场后重试；完成标记不会覆盖后续活动文件。
- 原生恢复绑定实际 cwd、session、admission、Gateway instance、authority epoch 与冻结 execution generation。inspect 是只读查询；stop_existing 只向原 session/admission 发送取消，然后要求权威终态回执。两者均不创建新 session、不提交新 prompt，也不通过普通 cleanup 猜测清理。
- 初始恢复快照仅在同 session、原 admission、同 Gateway 实例和冻结执行代次下恢复问题；旧代次、其他 admission 或缺代次证据不能清除当前或恢复下一回合授权。
- /api/jobs/:id/reconcile 不接受调用方提供的 proof。主机自行执行原回合 inspect，只有在证明为 terminal、cwd/session/admission 匹配、且该父租约无子任务与活动 writer 时，才解除 unknown。
- 未结清 writer 或 children 会阻止父租约释放；显式停止在重启后仍调用原 admission，不创建替代 Agent。停止意图或纠正记录持久化失败时仍传播 abort，并保留未知状态。
- stopping、pausing 与未结清阶段租约在项目恢复中保守保持 unknown，不自动重放。损坏工作记录保留原始字节并只读展示，其他健康记录仍可读取。
- host store 合法聚合状态可超过默认 16 MiB 限制重新打开；原生设置公开字段只显示脱敏 model 标签，私有 binding 不进入公开响应。

## 测试证据

- 恢复备份：原字节与损坏记录、排除业务/凭据、不可覆盖、失败后重试和旧 run/project 元数据覆盖均有测试。
- Node 恢复协议：原 authority 校验、只读 inspect、仅原 admission 停止、cwd/session/admission/Gateway/代次漂移拒绝、排队原回合无代次取消及终态确认均有测试。
- 任务与租约：四窗口 persistence、authoritative terminal 对账、unknown 门禁、无新 Agent 停止、损坏记录保留、预算/写入者边界和主机 proof 来源均有测试。
- Python 真实桥接进程：初始快照隔离、崩溃窗口不重放、只读 inspect、stop_existing 和一般 cleanup 隔离均通过。
- 跨模块定向测试：91/91 通过。
- 最终全量 npm test：664 通过，0 失败/取消/跳过，63.085 秒。日志：`.agis/hermes-dispatch-implementation-20261112/t110-final-regression.log`。

## 审查与处置

独立只读复核确认停止/巡检、备份原子性、崩溃窗口和脱敏路径无剩余 P1/P2。复核过程中发现并修复了恢复查询经普通 cleanup 误处理、模型标签公开泄漏、损坏记录阻断健康历史、stop/inspect 调用边界以及备份失败后不可重试等问题；对应路径均有失败回归证据。

## 未执行与后续

- 未使用真实 Hermes Gateway 运行 inspect 或 stop_existing。
- 未对现有 Hermes 会话安装、启用或热加载 AGIS 工具。
- 未调用真实模型，未验证真实费用或模型预算。
- 未执行进程终止、桌面断线恢复或 Windows 整机重启。
- 下一任务 T-111 处理独立验收角色、manifest 冻结与成果采用对账；T-114/T-115 再做真实工具/Agent闭环和桌面/OS 恢复验收。
