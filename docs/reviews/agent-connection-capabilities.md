# T-202 首版接口与能力冻结

日期：2026-11-13，北京时间。源码基线22339dd；本轮只读本机程序元数据和安装源码，无业务prompt、模型任务、服务重启或安装。此记录冻结实现边界，不声称运行协议或业务已通过。

## 首版驱动清单

| driverId | 协议/启动 | 已确认 | 仍未核验或不支持 |
|---|---|---|---|
| acp-stdio | Agent Client Protocol v1，用户选择的固定程序+明确参数 | 标准initialize/session/new/prompt/update/request_permission/cancel；同驱动可接不同品牌 | 具体Agent本机握手、loadSession可选、执行恢复及身份独立性均不从标准自动推断 |
| codex-app-server | 本机Codex0.167.0-alpha.4.1，app-server --listen stdio:// | 二进制、版本、help；本机生成的schema含initialize、thread/start/resume、turn/start/interrupt和审批请求 | 未启动模型或原生thread；运行期配置、审批、停止确认和真实身份保持unverified |
| claude-cli | Claude Code2.1.318，-p --output-format stream-json --verbose --include-partial-messages | 二进制/版本/help声明结构化输出、session-id/resume | 纯CLI approvalReply=unsupported；会话和终态解析需本地fake CLI验证，真实init/配置/工具仍unverified |

Codex固定程序：C:/Users/Windows/AppData/Local/OpenAI/Codex/bin/9e1da79431da526b/codex.exe。

SHA256：83F5C2DD2AC2902E0D96BA5D8CCDD27D513F57DF4A9AB73E06A5A518028E9A2F。PATH另有0.167.2，不能把它的能力混给实际选中的内置版本。只传transport参数，不传model/provider/profile/sandbox/approval覆盖。

Claude固定程序：C:/Users/Windows/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe。

SHA256：B9AA5B08DC2CC46EA77D334DCE792D1B8FDBB3A43BB290EFDEBDC905B1181082。不传permission-mode、dangerously-skip-permissions、bare、settings/model/tools/MCP覆盖；权限由其原生配置决定。SDK或ACP桥接不属于已安装通过能力，需要另有具体版本与配置证据才能启用。

本机Codex执行 app-server generate-json-schema --out <AGIS证据目录> 退出0，未发业务请求；stderr提示无法创建/清理全局arg0临时别名，未为此提权修改该目录。ClientRequest/ServerRequest/ServerNotification保留在.agis/agent-connections-implementation-20261113/codex-schema/。schema说明程序协议定义，不等于实际会话握手已通过。

## 能力与身份等级

版本/help/文件hash是local_metadata；对端握手为handshake；实际任务独立记录exercised。Agent自报的name/model不成为identityVerified。

可记录的原生运行身份包括driver/version、固定程序hash、nativeSessionId/nativeTurnId、Codex原生thread响应及Claude system/init字段。它们是原生元数据，不是对上游模型身份的密码学证明；不满足当前严格身份条件时在writer启动前阻断，不降低验收等级。

Claude纯CLI没有已验证的独立approve命令；需要权限提示的工具可能被原生host缺失机制拒绝，不能假造waiting_user可回应能力。Driver.respond对缺失能力返回capability_missing；若工作必须交互，运行资格检查先拒绝。

## Hermes当前GUI会话的实际边界

本机源码根：C:/Users/Windows/AppData/Local/hermes/hermes-agent；安装版本v0.22.5 canary/e82bf01。

- AGIS tools/hermes-gateway.py创建source=gui、follow_profile_config=True，沿用已有Gateway/profile。
- gateway/session_local_editor.py:15-34只接受source=acp的editor参数，初始edit_approval_policy必须ask。
- gateway/session_local_mcp.py:333-346同样禁止向现有gui会话mutation追加editor MCP。
- acp_adapter/gateway_server.py:271-291使用source=acp，传editor.mcp_servers；gateway/session_controls.py:496-505声明acp-session-mcp-v1等能力，是否由当前活进程提供仍须runtime.describe确认。
- 会话级MCP可以不写profile，但ACP平台工具/编辑审批与gui不同；存在editor_mcp_json还冻结工具清单，不再透明跟随profile工具变化。不能为了接上工具而偷换主控source并称等价。

因此本轮明确不采用“把现有GUI会话改成ACP”或“给GUI create偷偷加editor”这两条路径。profile级MCP或原生插件属于待审查的实际启用方案；在可信session/admission来源与原工具/权限等价性未证明前，T-213的真实工具启用不得称通过。离线薄客户端/工具回执测试及独立的连接管理功能可继续。

## 其他Agent的首版分类

Qoder1.1.65帮助未显示ACP；官网ACP仅作为候选，需选定新版入口再握手。DSH缓存CLI0.2.1-rc.5与桌面0.2.2-rc.1分开记录，探测不使用npx --yes下载。TRAE当前只有IDE，官方CLI/ACP存在但本机未发现traecli。

WorkBuddy有正式Local Assistant/Cloud Tasks API，需OAuth应用；本机cwd、取消、严格终态未确认，先标只读连接信息，完整专用执行驱动后续扩展。Magpie当前为model_provider，不能因OpenAI兼容接口而授予execute/verify。

## 验证与实施裁定

本轮原有回归初跑530/531：旧配额排序测试SOON写死2026-11-12，当前日期已过期；生产过期过滤是正确行为。已将该测试公共helper的now固定2026-11-10，单例显式日期仍覆盖；针对11项通过，完整531/531通过（71.4秒），未改生产路由规则。证据baseline-fixed.log保存在本工作台.agis/agent-connections-implementation-20261113/。

T-202文档核验可以以明确的支持/未知/禁止替代边界完成；真实工具加载仍在T-213/218设置闸门。T-203～210的连接数据、探测和客户端闭环不依赖该真实启用，不因它而停止独立本地工作。

原始官方来源及本机其他证据见[接口调研](2026-11-13-agent-interface-research.md)。未运行真实Agent协议握手/业务回合、独立业务验收或桌面/OS场景，不能将本地531项回归提升为新增能力验收。

独立只读复核codex_claude_interfaces：本机元数据/schema、Hermes边界与固定日期测试修复一致，无实质问题，文档REVIEWED。补充原生插件路线已证实可register_tool并取得host注入session_id/cwd，但没有公共可信admission/generation；T-213涉及写入的真实工具调用仍不得从模型参数或“当前唯一工作”猜归属。插件可在AGIS目录生成并离线验证，实际安装/启用及host isolation差异留T-218具体核验。
