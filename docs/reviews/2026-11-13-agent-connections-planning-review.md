# T-201 客户端 Agent 接入计划审查

日期：2026-11-13，北京时间。环境：Windows，AGIS基线22339dd。范围：设计补充、实施计划、接口调研、历史TODO归档、三份接力文件及README导航；产品代码未改。

用户授权：编写实施计划并上传GitHub；本轮不启动产品实现、安装、原生配置变更、真实模型或部署。

## 内容与一致性

自查已覆盖客户端添加、自动发现/握手、能力分级、无模型探测、配置修订/失效、协议复用、原配置/权限、停止恢复、Hermes分配与回传、独立验收和旧问题映射。

设计定义CN-01～CN-16；实施计划定义T-201～T-219；根TODO保留两项历史文档事实，产品任务未执行。旧TODO按基线原样归档。未知driver可保存未就绪描述，执行前拒绝；不从导入描述执行代码。

## 独立审查

独立只读审查 review_connection_plan 初审提出三项：子任务提问/权限缺少主机回应入口、异步探测缺少取消API、客户端角色授权缺少持久字段。已分别补入设计和T-203/204/208/209/210/211/213/214/216及根TODO。

定向复核确认三项均在文档层关闭，无剩余实质缺口。明确任务回应绑定实际调用与generation/responseId，权限只经可信用户界面；probe取消确认进程结束后才释放；allowedRoles默认空，与能力及工作授权取交集。该结论只覆盖文档可实施性。

## 静态检查

- 接力检查初次运行退出0：21任务，结构通过；不验证业务或证据真实性。
- git diff --check发现TODO末尾多余空行，已清理；重新运行退出0，仅既有LF/CRLF提示。
- node .agis/agent-connections-plan-20261113/check-docs.cjs退出0：检查9份文件、24个相对链接、16项CN、19项新任务；无缺失链接或TODO映射，旧TODO与22339dd基线归档一致，跟踪改动仅为文档。
- 临时检查器首次因Node子进程spawn git EPERM中止；改为由Shell只读导出Git输入后运行成功。未因此运行产品测试或更改产品实现。

## 发布

已通过GitHub连接器发布到[codex/agent-connections-plan-20261113](https://github.com/YaoB-maker/AGIS/tree/codex/agent-connections-plan-20261113)，首发提交[39b9e23](https://github.com/YaoB-maker/AGIS/commit/39b9e23b0d6655d37966236bd2f65b82f85d00f3)，以22339dd为父提交，只包含9份文档更新。

首发后通过fetch_file逐份读取9份远端文件，9/9与已审查本地内容精确相等。随后补记本次发布事实和T-201完成状态；最终远端核对保存在本工作台.agis/agent-connections-plan-20261113/publication.json，不提交运行状态。

Git CLI网络读取遇schannel凭据错误，本地分支创建遇.git写入权限，因此使用连接器发布；本地分支不变且未创建本地提交，原远端快照和默认分支未合并/覆盖。

文档审查结果：REVIEWED；GitHub首发与9份内容比对通过。未执行产品测试、真实Agent协议握手或模型任务；本轮源码只读核对、CLI帮助和官方文档不是业务验收。Mermaid仅检查源码，未做浏览器渲染验收。
