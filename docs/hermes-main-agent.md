# Hermes 主 Agent

## 分工

AGIS 网页默认使用 Hermes 主控。Hermes 负责对话、理解项目、生成任务契约、选择执行器和复盘；AGIS 校验计划、执行任务、检查改动范围、独立验收和保存记录。

主控支持四种结构化动作：直接答复、提交计划、查询已有运行、按原验收标准继续失败运行。主控宣称成功不能覆盖独立验收。

## 启动

```powershell
node agis.mjs web --no-open
```

打开 `http://127.0.0.1:5180/`。右上角会显示配置的主控名称；每次真实任务结束后，详情可以查看经验复盘是否完成、是否确实写入了记忆或技能。

命令行的 `run`、`plan` 和 `demo` 保留直接调用管线的用法。带持续对话、状态查询和经验复盘的主控入口是网页对话。

## 运行方式与隔离

本机 Hermes 通过官方恢复流程恢复到已安装的 `v0.22.5+1606.ge82bf01`，并使用官方 `hermes pm install` 同步依赖。个人配置、凭证和记忆未重置。

当前 Windows 安装的 CLI gateway 后台启动链路出现 worker 超时，因此默认直接调用同一安装中的 `AIAgent` 运行内核，桥接文件为 `tools/hermes-main.py`。每个回合在独立的有限进程中执行，保留 Hermes 的记忆、技能和会话检索能力；不通过 CLI 静默回退。

主控使用官方 profile 布局：

```text
%LOCALAPPDATA%/hermes/profiles/agis-<工作目录哈希>/
```

各项目分开保存记忆、技能和会话，同时复用原安装的依赖。不会复用个人助手的默认 home。业务回合不会触发 Hermes 软件更新。

主控仅启用 `memory`、`skills`、`session_search`。项目代码修改和命令执行仍由 AGIS 派给执行器；Hermes 不直接接管这些权限。默认关闭内核的后台自动复盘，由 AGIS 在拿到验收证据后明确发起复盘。

当前执行器共享同一工作目录，所以主控提交的写任务按顺序执行，避免多个任务的改动互相干扰边界取证。可靠并行需先引入工作区隔离。

## 可选配置

可在本机 `.env.local` 配置下列项目，不要提交真实凭证：

| 变量 | 默认值或用途 |
|---|---|
| `AGIS_MAIN_AGENT` | `hermes`；显式设为 `magpie` 可使用原主控 |
| `AGIS_HERMES_MODEL` | `deepseek/deepseek-flash` |
| `AGIS_HERMES_BASE_URL` | AGIS 当前 Magpie 网关地址加 `/v1` |
| `AGIS_HERMES_API_KEY` | 未设置时沿用 `MAGPIE_KEY`；密钥只通过进程环境传入 |
| `AGIS_HERMES_ROOT` | Hermes 安装与 profiles 的根目录 |
| `AGIS_HERMES_PYTHON` | Hermes 自带 Python；Windows 默认从安装启动器中识别 |

Hermes 不可用时会明确报告，不会自动改用另一个主控。

2026-11-09 的完整任务验证已通过，但随后当前 DeepSeek 网关返回 HTTP 402（Insufficient Balance）。在余额恢复或配置其他可用模型前，新对话暂不可用。网页会明确说明余额不足，保留用户请求，不派发任务。验证记录见 [接入验收记录](hermes-main-agent-verification.md)。

## 记录

- `.agis/main-history.json`：当前项目最近对话，不加入版本控制。
- `runs/<id>/main-agent.json`：主控、会话标识和任务来源。
- `runs/<id>/learning.json`：复盘结果和实际变动的记忆/技能文件。
- 原有任务、结果和独立验收记录仍在同一运行目录中。

`learning.saved` 依据文件内容变化判断，不能仅凭模型说“已记住”认定成功。记录表示经验已写入，不代表未来任务质量必然提高。

## 检查

```powershell
npm test
```

如果当前工具环境限制 Node 启动测试子进程，可使用：

```powershell
node --test --test-isolation=none tests/*.test.mjs
```
