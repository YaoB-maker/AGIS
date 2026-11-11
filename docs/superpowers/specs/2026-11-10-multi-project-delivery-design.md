# 多项目持续开发与本机交付：批准设计

来源：用户2026-11-10明确要求实施已确认计划。规则基线AGENTS.md SHA256 `8947209F4C861D03042CC2B57AD683DD9DF7EF592E4D85AA7BDC2C08FC99C7A5`，policy 1.1.0；本次范围扩展以用户批准计划为准，不追溯修改旧工作授权。保留原checkout未提交改动，不提交/推送/部署。

目标：Windows单用户多项目；长期目标先批准计划/范围/执行器/预算后持续推进；独立工作区开发；本机运行和证据交付；确认采用基线到交付的增量，源项目冲突不覆盖。先两个隔离Git演练项目，真实模型演练单独批准。

默认：最多2项目、2个Agent调用同时运行，同项目写串行；60分钟累计活动预算、20次Agent外层调用。费用实际/估算/未知分别呈现；原生内部模型请求不能当作主机可核算次数。调用前落盘预留，异常不退还；手动停止/暂停跨重启保持；恢复先核对规则、授权、工作区、存活进程和剩余额度。既有单项15分钟、4任务、2尝试、3继续上限不放宽。

接口：项目{id,name,root,status,defaultProject}; 目标{id,projectId,revision,goal,acceptance,allowedPaths,adapters,budget:{maxActiveMs,maxCalls},stages:[{id,title,goal,acceptance,allowedPaths,adapterId,dependsOn}],permissions:{commit,push,deploy,paidServices,install},status,reason,needsUser,workspace,baseline,approval,ledger,stageStates,delivery}。未知/缺失能力不推断成功。

接口使用/api/projects与/api/projects/:projectId/goals，目标操作后缀plan/approve/start/pause/resume/stop/extend/preview/adopt；写请求requestId幂等，approve/adopt必须revision；GET无副作用。全局/project暂停和当前工作停止分离。

阶段复用runPipeline执行与独立验收；阶段之间由Hermes在批准契约内细化，主机再次校验；最终独立核对完整目标。未经明确点击生成计划不调Hermes；规划预算单独记录；无自动学习/模型切换/技能安装。跨项目不共享业务上下文，通用偏好/已验证方法仅由显式记录复用。

验收：未批准/过期批准/预算和并发/重启不重放/取消清理/源漂移/路径别名与链接/脏基线/采用冲突与中断/双项目两阶段本地可运行/旧287项回归/浏览器低高度。源与执行工作区是应用层分离，不声称OS隔离。
