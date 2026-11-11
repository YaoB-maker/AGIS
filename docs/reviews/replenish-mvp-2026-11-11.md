# replenish_mvp 测试与问题复核

日期：2026-11-11。范围为用户指定的 `D:\跨境电商项目\跨境电商项目\远帆跨境\项目开发文档\智慧中台AI应用_08-15\replenish_mvp`，参考上层08–18文档，重点15、16、18。测试全部使用mock；未调用真实ERP、真实业务LLM或生产写接口，未修复原项目代码。

## 结果与版本

- 原有测试：初始副本16/16通过；原目录同期更新后重新取样，当前副本仍16/16通过。
- 补充复现：确认下面6类问题，当前取样版本均仍存在。可用复现脚本、JSON结果及命令输出位于 `.agis/replenish-review-20261111/`。
- AGIS实际调用了Codex并运行既有测试，原运行`2026-11-11T02-44-02-vsq1`及继续运行`2026-11-11T02-48-17-z0o0`均保留。两轮达到单任务180秒上限，报告未完成；最终问题判断由当前Agent追加本机复核完成，不称AGIS自主完成或独立验收通过。AGIS自动验收另有身份无法确认的限制。
- 初次venv解释器不可读、执行器内Windows WMI异常以及其复现脚本阻断内部socketpair，均为本轮环境/工具问题，不计为目标项目缺陷。已修复本机测试运行时；最终复核正常执行。
- 初始33个原项目/文档文件中，`app/api/gateway.py`及`app/web/index.html`在测试期间发生变化。测试副本业务文件未变；本轮命令没有写原目录。当前结论以第二次取样清单`current-source-manifest.json`为准，不覆盖或回滚同期变化。

## 已复现问题

### 1. [P1] 补货建议量没有扣减到货供给

位置：`app/agent/skill.py:35`、`:39`，`app/engine.py:34`。

复现：基于BOX-B，将首个需求日的在途到货改为10000件，仅修改进程内数据副本。原建议20件，增加到货后仍建议20件。逐日余额会计入到货，但`recommend_qty`只接收现货、均需、覆盖天数及MOQ。

预期：按覆盖窗口内的净缺口计算，足够且及时到货应消除本次补货缺口。依据15§口径锚点、16§4/§5.2的逐日余额及最大负余额缺口算法。影响是重复采购和积压。

建议：统一使用按日期累积需求与合格到货形成的净缺口，再应用安全缓冲和包装/MOQ取整；补充“到货充足、到货过晚、部分到货”回归。

### 2. [P1] 模型解释没有经过数字一致性审校

位置：`app/agent/replenish_agent.py:24`–32。

复现：替换为不联网的测试LLM，返回“请补货999999件，保证不会断货”。引擎实际qty=0，草案仍保留此解释并进入PENDING。

预期：16§6.4/§10要求数字不一致、无依据断言被拒绝或降级，模型不能覆盖引擎事实。当前直接保存`llm.explain`结果，没有相应审校调用。

建议：在草案创建前校验数字、引用和不确定性；不通过时使用确定性解释并标明降级，禁止把未审校解释呈现为可执行事实。模型本身无需连真实服务即可测试此分支。

### 3. [P1] 数据覆盖水位落后时没有按要求降级

位置：`app/agent/skill.py:27`，`app/source.py:12`，`app/agent/replenish_agent.py:19`。

复现：BOX-A，`as_of=2026-11-11`、`coverage_through=2026-10-01`。返回“数据覆盖至2026-10-01；关键数据完整。”，没有水位落后降级。另观察到变更日期只改变快照/幂等键，BOX-B的计划数字和断货日不变。

预期：16§6.1明确把`coverage_through < as_of`列为降级条件。18阶段1还要求变更数据截止影响可复现计算。当前降级仅看字段是否partial/None。

建议：校验日期与水位关系，落后时明确限制结论；按截止日期筛选和组装需求/供给。对于固定演示数据无法回溯的日期，返回明确“不支持该历史快照”，不要只改标签。

### 4. [P2] 审批成功后列表仍显示待审批且没有回执

位置：`app/agent/replenish_agent.py:34`–37；当前`app/api/gateway.py:69`–70。

复现：查询BOX-B→审批→读取建议单列表。审批响应为`SUCCEEDED`且有`PO-…`回执，同ID列表仍为`PENDING`、`external_ref=null`。TestClient与实际本机HTTP均复现。

原因：执行中心返回新的回执Draft，但Agent没有把该结果写回`_drafts`。建议成功审批后同步状态和回执，重复查询同执行键时保留已执行状态；增加审批后GET列表的接口回归。

### 5. [P2] 小数需求被截断，可能少补或误判不需补货

位置：`app/engine.py:22`–24。

复现：`recommend_qty(0, 0.5, 1, 1)`返回0；覆盖需求为0.5件且包装/MOQ为1，需至少1件才能覆盖。

原因是`int(required)`先向下截断。16§5.2示例采用ceil取整。建议保留浮点缺口至最后统一向上取整，覆盖小于1、恰为整数、接近包装倍数的边界。

### 6. [P2] 不存在的审批单返回500

位置：`app/agent/replenish_agent.py:35`；当前`app/api/gateway.py:65`–66。

复现：`POST /api/replenish/decisions/not-exist/approve`返回500 Internal Server Error。未知ID直接索引字典，未转换为可解释业务错误。

建议：返回404及稳定错误结构；对请求字段采用明确的校验模型，并测试不存在ID、重复审批、空值和类型错误。

初始版本的未知SKU也返回500，但当前同期更新版本已返回带`error`及`status=ERROR`的200响应；不能再把“未知SKU返回500”当作当前缺陷。是否调整为4xx属于接口契约选择。

## 文档差异与未验证项

- README的BOX-A演示为补0，16/18使用不同数据示例和目标数量；不能直接以示例数字差异判定引擎错误，应统一演示数据版本。
- ERP真实连接在18中明确属于尚未完成的可选阶段，不把未接真实ERP单独算作本轮缺陷。
- 未完成浏览器端到端交互和真实ERP/业务LLM验证；只做静态页面检查、进程内API及本机HTTP。内存Outbox重启丢失属于文档已声明的MVP边界。
- 环境为Python3.14.9，pytest9.2.0、FastAPI0.162.4、Pydantic2.14.3、httpx0.28.1；尚未验证Python3.11各版本组合。requirements未锁版本会影响复现环境，建议后续固定已验依赖。

## 证据与复现

- `.agis/replenish-review-20261111/current-pytest.log`：当前取样版本16项测试。
- `current-independent-check.json`：当前6类问题观测值。
- `independent-check.py`：本机独立复现脚本；`http-smoke.json`：实际HTTP审批状态证据。
- `source-manifest.json`、`integrity.json`、`current-source-manifest.json`：初始取样、同期漂移和最新取样哈希。
- `workspace/review-results/`：AGIS产生的契约、测试输出、报告草稿和复现脚本；保留其未完成状态。

在AGIS根目录运行：

```powershell
& '.agis/replenish-review-20261111/venv/Scripts/python.exe' -B .agis/replenish-review-20261111/independent-check.py .agis/replenish-review-20261111/current-workspace
```

推荐修复顺序：先补货净缺口与解释审校，再水位降级，然后审批状态、取整及接口错误处理。本轮只发现和复核问题，没有修改业务实现。
