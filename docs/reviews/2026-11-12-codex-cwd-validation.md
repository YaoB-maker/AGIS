# T-114：执行 cwd 大小写诊断与修复

日期：2026-11-12（Asia/Shanghai）。结果：路径缺陷已通过回归与实际 Codex 无模型执行验证；HC-11 真实两 Agent 验收仍 OPEN。

## 结论与范围

已定位 AGIS 把 Windows 路径比较键用于执行 cwd 的问题。host/bindings 为身份匹配将目录转小写；普通 `fs.realpathSync` 保留这种拼写，最终进入 task.cwd、模型提示词与原生进程。文件系统把它们视为同一目录，但本机 bundled Codex `0.167.0-alpha.4.1` 的原生受限沙箱对该目录的小写拼写报 split writable roots，对文件系统规范大小写可运行。

修复只在新执行契约边界使用 `fs.realpathSync.native(context.workspaceRoot)`。所有者比较、可信来源校验、旧记录、授权和账本路径保持，不修改原生 profile、模型、配置、权限或沙箱实现。当前代码基线 `23905caa33337c4c4a5971c9679cfe146a6d9f3d`，本次源改动保留在工作副本，并用 [恢复补丁](../handoffs/2026-11-12-codex-cwd-fix.patch) 随交接发布。

## 无模型 A—B—A 对照

固定实际二进制 `C:/Users/Windows/AppData/Local/OpenAI/Codex/bin/9e1da79431da526b/codex.exe`，固定原 r3 同一物理目录，固定 Node 输出 `AGIS_POLICY_PROBE_OK` 的命令；只改变 cwd 的大小写拼写。stat 的 dev/ino 相同，大小写折叠后相同；没有写入业务文件。

| command/exec 策略 | A：小写 cwd | B：native 规范 cwd | 再次 A |
|---|---|---|---|
| 用户配置默认策略 | split-roots 拒绝 | exit 0，标记出现 | 同样拒绝 |
| 显式 workspaceWrite、两个 exclude=true | 同样拒绝 | exit 0，标记出现 | 同样拒绝 |
| 内置 `:workspace` profile ID | 同样拒绝 | exit 0，标记出现 | 同样拒绝 |

完整错误仍为 `windows unelevated restricted-token sandbox cannot enforce split writable root sets directly; refusing to run unsandboxed`。这是本机、该版本和当前目录的可重复对照，不概括为所有 Windows 或 Codex 版本都有相同问题。

实际 CLI 导出的 experimental schema 明确 `command/exec.permissionProfile` 为 string ID，与 `sandboxPolicy` 互斥；不能直接传 rollout 的 managed 对象。探针使用已支持的 RPC，不靠猜测 opaque state。

[OpenAI App Server 文档](https://learn.chatgpt.com/docs/app-server)定义无模型 command/exec；[权限文档](https://learn.chatgpt.com/docs/permissions)说明 profile 路径和只读规则。这些文档用于接口语义，当前机器的结论来自上述运行证据。

## 修复及验证

- 新 Windows 回归先在旧代码上 RED：lowercase cwd 与实际 native 路径断言不等。随后仅修改一处解析调用，定向 55/55 通过。
- 回归使用真实大小写保留目录，检查任务与契约 cwd 为真实拼写、目录别名 fingerprint 一致、传入可信 context 不变。
- 从修正后的真实 `prepareDispatch` 读取 task.cwd，再运行实际 CLI 的上述三组 command/exec，全部 exit 0、标记出现；输入仍是原 lowercase host context。这里只执行 schema preparation，没有提交 dispatch、没有使用或重置原工作账本。
- `npm test`：Node v24.19.0，725/725，0 失败/取消/跳过，92.8099894 秒。之后只补了测试文件末尾换行，无语义变化。
- 独立只读审查 `cwd_fix_review`：无实质阻断。规范路径同步传入执行/验收提示词与 selected.run.cwd；历史读取、恢复和 submit(existing) 不重算旧契约 fingerprint。

本轮真实模型/Agent 调用为 0，没有创建模型回合。原 r3 的 hello.txt 仍不存在，原失败记录不追改为通过。

## 证据与限制

原聊天工作区 `.agis/codex-sandbox-diagnosis-20261112/` 保存三组策略对照、第一次/第二次 lowercase 失败、canonical 成功、prepared contract 成功和实际 CLI schema；`.agis/codex-cwd-fix-20261112/` 保存新契约、定向与完整日志。开发工作区同名 `.agis/` 目录保存必要归档副本；原始 runtime 不上传 GitHub。

清理了本轮工具生成的未跟踪 .serena 元数据和冗余 schema 输出，只保留必要证据。临时 stdio app-server 已退出，原业务工作区仍为空；没有启动 AGIS 测试主服务或重启 Hermes Gateway。

旧冻结任务仍保留原小写 cwd，修复只作用于新建执行契约，不迁移或重放历史任务。尚未重新运行真实 Hermes→Codex→Claude 全链，因此 HC-11/T-114 不能打完成钩；完整桌面和 OS 验收也未执行。跨版本和其他电脑兼容性未另行验证。
