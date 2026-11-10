# Windows 客户端实施记录

范围与验收以 `contract.json` 及本次用户明确要求为准；共享工作区保留现状，不提交。

设计：Electron main process import 本仓库 server 与 loadEnv，原网页直接载入安全 BrowserWindow。5180 服务必须返回相同 canonical workspace 才能复用；其他情况启动自己的 loopback port 0 服务。开发默认项目目录，安装后默认 userData/workspace；原生菜单选择下次启动目录。关闭窗口驻留托盘，显式退出只关闭自身服务，有活动工作先询问并等待 stop 清理。

执行顺序：

- [x] 固定文件边界及规则 hash；先写身份、路径、启动所有权测试并观察缺失模块失败。
- [x] 实现 runtime 与 Electron 主入口，复用独立服务代码，不改后端文件。
- [x] 独立 desktop/package.json 锁定 Electron 与 builder；根目录仅新增 scripts。
- [ ] 实际构建 portable exe，检查 asar 与 unpacked bridge。
- [ ] 实际打开打包窗口，检查 identity、渲染隔离、关闭隐藏与服务存活。
- [ ] 上传 UI 最终确认后重新构建；记录最终 SHA256、测试与未验证范围。

验证不调用付费模型；启动窗口、身份与本地服务验证不能代表真实模型工作流验收。
