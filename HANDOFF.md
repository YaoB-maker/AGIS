# AGIS 最新交接

2026-11-15 · 开发分支 `codex/hermes-dispatch` · 产品代码基线 `edb6118`

HC-11/T-114 已有真实 pass，详见 [r2 记录](docs/handoffs/2026-11-13-hc11-r2.md)。成果采用仍未记录。

T-115 保持 OPEN。新增真实 Chrome → HTTP → 磁盘证据：粘贴路径选择、空授权设置保存、刷新保留、工作区隔离和旧版本保存拒绝。模型调用为 0，测试服务、客户端、选择器与陈旧锁已清理。详见 [最新检查点](docs/handoffs/2026-11-15-t115-browser-checkpoint.md)。此前 WebView2 smoke 和断线恢复证据见 [11 月 13 日记录](docs/handoffs/2026-11-13-t115-partial.md)。

系统选择器实际选择/取消、启用 Agent 的设置交互、5 次真实小任务、真实停止/采用冲突和 Windows 重启仍待核验。自动审批拦截了启用 codex/docs 的测试授权，未绕过；本轮只验证空授权。新模型调用须明确新范围与预算，旧 r2 预算不得复用；Windows 重启须另行约定窗口。
