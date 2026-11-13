# T-214 连接存储、探测证据与运行指纹恢复

日期：2026-11-13。范围：存储侧本地实现与离线回归；不是 AGIS 整体验收，也不是独立验收或真实 Agent 业务验证。

## 结果

首轮新增 21 条恢复回归，5 个专项文件 85 项通过、0 失败/取消/跳过，耗时 23.944 秒。独立只读审查发现 malformed quarantine 元素影响健康连接后，新增第22条回归并修复；后续针对恢复和原存储专项 38/38 通过。最终全量 `npm test` 766/766 通过、0 失败/取消/跳过（`.agis/t214-20261113/full-test.log`，收尾复核重跑一致）；真实模型、原生配置修改或操作系统重启仍未执行。

依据：docs/superpowers/plans/2026-11-13-agent-connections.md 的 T-214；设计 CN-06/11/14；原需求第 9 节的数据迁移、兼容与回退。R-01/03/07/08 的工作租约、cwd、停止与事件恢复由主 Agent/派发分项处理，不能根据本报告单独关闭。

规则 SHA256：7DD0785A89AFF8AD980644B6BB9F6242E610296EDC4ACC276CDA2AD15BEE82E9。
范围记录：.agis/t214-20261113/storage-scope.json；未包含凭证。

## 实现与证据

| 能力 | 当前行为 | 对应回归 |
|---|---|---|
| 实际旧存储迁移 | 仅将仓库实际存在的 envelope v1 升为 v2；ConnectionDescriptor 仍为 v1；保留 id、revision、授权、墓碑及旧 alias，不自动签发授权或能力 | byte-exact backup、unchanged descriptors |
| 首次备份及日志 | 首次读/写旧 v1 时，在独占连接锁下先写 migration/connections.v1.backup.json 原始字节，再写 v1-to-v2.json；每项含 source id、原/目标 hash 与状态 | sourceHash、items、重复启动不改变完成日志 |
| 迁移中断 | after_backup、after_journal、after_replace、before_complete 四个故障注入点；重启按源/目标 hash 和 journal 对账，不重复生成连接 | 4 条独立窗口回归 |
| 单项损坏 | 合法 JSON 中损坏项/重复身份被隔离；原始条目存入 quarantined，原 v1 备份不变；其他连接可读可编辑；目标 id 返回 connection_quarantined | healthy connection + bad record |
| 整体损坏 | 未知 envelope 或无法解析的 JSON 保留原件并拒绝读写；损坏 migration journal 不影响健康 v2 连接只读查询，但禁止事务和回退 | 原存储损坏回归 + corrupt migration journal |
| 锁恢复 | 新锁保存 schema、pid、ownerToken、processStartedAt；仅确认 owner 已退出才回收。活 PID、PID 复用仍存活、权限未知或旧空锁保持 busy；不按 TTL 删除、不向 PID 发停止信号 | 注入 owner verdict；真实已退出 Node PID；当前活 PID |
| 回退 | 显式 rollbackMigration 要求主机先确认 activeWork=false；先持久 rolling_back 意图；只在当前整库 hash 等于迁移目标时恢复备份字节。后续编辑/删除/新增均返回 conflict 并保留全部字节 | 修改、墓碑、新增、未对账、活动工作、回退替换后崩溃 |
| 回退后兼容 | journal 标记 rolled_back，旧 v1 可读，不立即再次迁移；当前新版写事务拒绝 connection_store_rolled_back | rollback bytes、重开仍为原 v1 |
| 探测缓存 | 单连接独立 .cache.json 持久化；重建 cache 后校验证据、修订、指纹及原 savedAt。resumeProbeCache 只读取证据，不运行 probe/业务调用 | cache reconstruction、original TTL、跨实例迟到修订拒绝 |
| 损坏缓存 | 单项损坏返回 miss，原文件不改；即使内存曾持有旧证据也不回退使用；其他连接仍可恢复 | corrupt persisted cache、corruption stays local |
| 程序和驱动变化 | 使用规范化实际启动入口、参数文件内容 SHA256（不限 16MB）、profile/env 引用及实际 driverVersion；PATH 与相对文件按实际 cwd 解析；同 size/mtime 内容变化仍失效 | same-size/timestamp、driver upgrade、relative script cwd |
| 新工作门禁 | freezeConnection 保存 runtimeBinding；已有探测运行指纹变化、旧格式探测缺运行证据或 HTTP 探测超过十分钟时返回 probe_recheck_required；旧冻结 snapshot 不改写 | new freezing refuses stale probe、remote TTL |
| API 重启 | 持久未完成探测只恢复为 unknown/probe_execution_unknown，processReleased=false，0 次新启动；保存有效探测时持久 runtimeBinding | restarting API、原 HTTP 保存/编辑/取消回归 |

源文件：

- src/agents/connection-migrations.mjs：增量迁移、隔离、连接锁、回退。
- src/agents/connection-store.mjs：原 CRUD 委托持久层，新增 getRecoveryDiagnostics 与 rollbackMigration。
- src/agents/probe.mjs：内容/驱动运行指纹、持久缓存、resumeProbeCache。
- src/agents/registry.mjs：冻结时检查已有证据并保存 runtimeBinding。
- src/web/agent-connections-api.mjs：恢复未知态、探测运行证据与缓存衔接、连接列表返回局部恢复诊断。
- tests/agent-connections-recovery.test.mjs：本次 22 条回归。

## 与派发层的接口

captureConnectionRuntime(descriptor,{drivers,cwd}) 返回 {schemaVersion:1,fingerprint,driverVersion,verifiable}。

inspectSnapshotRuntime(snapshot,{drivers,cwd}) 返回 {matches,reasonCode,fingerprint}。snapshot.connection 必须保持原连接；runtimeBinding 必须来自冻结时。老 snapshot 缺 runtimeBinding 返回 snapshot_runtime_unknown，当前运行时无法核验返回 snapshot_runtime_unavailable，变化返回 connection_runtime_changed。只做静态文件与驱动检查，不启动 Agent。派发初次启动及重启对账使用实际冻结工作目录；freezeConnection 的上下文为 requirements.cwd ?? registry.cwd。该指纹不是操作系统隔离，也不证明登录、额度或业务结果。

resumeProbeCache(fingerprint,{cwd,plan,now,drivers}) 返回匹配的历史 ProbeReport 或 null。HTTP TTL 使用原证据时间；恢复不会重置 TTL 或重新探测。

rollbackMigration({activeWork:false}) 是主机接口，调用方必须已经完成外部任务对账；没有这个结论返回 blocked。它不自行读取/终止外部任务。

## RED → GREEN 记录

1. 初版新增 13 项：12 失败、1 已有指纹行为通过。失败点为缺迁移、四窗口、隔离、锁恢复、回退、缓存恢复及运行守卫。实现后，与原存储/探测/registry 共 66/66 通过。
2. 补充回退替换后中断、实际死亡 PID、相对 cwd、损坏缓存、API 重启：18 项中 4 失败，修复后新增项及 HTTP 共 29/29 通过。
3. 补充损坏 journal 局部限制、跨实例缓存与远程 TTL：21 项中 2 失败，修复后最终命令：

```powershell
node --test tests/agent-connections-recovery.test.mjs tests/agent-connections.test.mjs tests/agent-probe.test.mjs tests/agent-registry.test.mjs tests/agent-connections-http.test.mjs
```

最终结果：85 passed，0 failed，23.944s。测试使用临时目录、本地 fake Agent/HTTP 与一个真实启动后退出的 Node 子进程；没有真实模型请求。四窗口为故障注入后重建 store，不是断电/真实 OS 崩溃测试。原存储原子替换失败回归仍通过。

## 限定与未覆盖

- 不编造无来源的 schema v0 或外部旧格式；未知版本继续保留并拒绝。旧适配器 alias 映射不等于自动生成内置连接档案，本次没有从品牌 registry 猜测启动配置。
- 已授权但没有探测证据的连接仍沿用既有资格规则；本次阻止已有证据过期/漂移及旧工作运行指纹未知，不把缺省能力升级为实测。
- 锁检查保守对待活 PID（包括复用）和未知旧锁；没有提供自动强制删除旧空锁的通道。未做多进程同时回收同一遗留锁的压力测试。
- 回退按整库 hash 保守拒绝冲突，不提供部分连接自动反向合并。回退到 v1 后当前新版只读，防止无提示重新迁移。
- 程序检查覆盖启动入口和参数中可定位的文件内容；不遍历整个安装目录/动态依赖或远端服务内部版本，也不消除检查与启动之间的文件变更窗口。
- 未执行完整 npm test、真实协议业务闭环、Windows 桌面操作、重启后真实进程对账或产品独立验收。父任务仍需核对派发/native 集成及相应验收证据。
- 原工作树有 T-212/T-213 未提交开发改动，本次未提交、推送、覆盖这些改动；TODO/PROJECT_STATE/DEVLOG 由主 Agent 汇总。

独立只读审查来自另一执行 Agent：确认 v2 quarantined:[null] 会让健康项误入隔离、diagnostics 抛 TypeError。新增RED明确得到 0!==1，修复将坏 quarantine 元素包装为 id:null、reasonCode:invalid_quarantine_record 并保留原始元素；健康连接可读且原件在读时不改写。报告仍是实现者专项验证记录，完整独立审查结论由主 Agent 单列。
