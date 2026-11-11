# AGIS 余额感知 Agent 接力实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 当 Hermes 主控、执行器、验收器或复盘模型明确耗尽余额时，AGIS 按角色和独立性规则自动选择有可用额度的候选接力，并保留完整证据。

**Architecture:** 新增纯函数路由选择器和 Magpie 只读库存适配器。主控与复盘通过 Hermes 运行时切换底层模型；执行与验收在 `runPipeline` 中按角色创建独立接力尝试。设置接口、工作事件和运行详情共享同一份脱敏路由证据，模型输出不能修改路由规则。

**Tech Stack:** Node.js >= 20、ES modules、`node:test`、原生 HTML/CSS/JavaScript、`.agis/` 本地 JSON 存储、Magpie 本地 HTTP API。

**Spec:** `docs/superpowers/specs/2026-11-10-model-relay-design.md`

## Global Constraints

- 保持零运行时依赖；不得新增 npm 包。
- 保持 Windows 本地、单用户、单项目；同一项目继续串行执行。
- 默认来源顺序固定为 `credits, subscription, free, cash_balance, metered, unknown`。
- 自动接力只处理分类为 `balance` 的明确余额、额度或积分错误。
- 每个角色每次调用最多自动接力一次；用户停止后不得启动候选。
- 主控链、执行链和复盘使用原任务契约；验收继续使用原验收标准。
- 验收独立性要求模型或可信账户身份至少一项不同，身份无法确认时严格遵守 `allowUnverifiedIdentity`。
- 配置在工作开始时冻结；实时库存可以刷新，但当前工作的规则、候选上限和优先级不能中途改变。
- 所有凭证、Cookie、Authorization、原始 Provider 用户标识和请求头不得进入 JSON、事件、浏览器或错误文本。
- 不同单位不得合并比较；Provider 将订阅窗口按 credits 计量时按 `credits` 处理。
- 多个已知硬额度窗口中任一耗尽时，候选不可自动使用；关系不明时保守排除。
- 保留现有任务状态、停止、继续、范围快照和工作事件接口。
- 根据项目规则，未获明确要求不得 commit、push 或 deploy；本计划的检查点不执行 Git 提交。

## Review Focus

- 原生 CLI 没有运行时身份证据时，界面和记录不得把配置别名说成“已验证独立”；测试放在 Task 1 和 Task 5。
- 执行器在余额失败前已经改动文件时，不得清空、回滚或盲目重做未知工作；测试放在 Task 4。
- 同一 Provider 有多个周期窗口或“总积分”聚合窗口时，不得把已耗尽硬窗口误判为可用；测试放在 Task 2。
- 配置文件在活动工作期间被修改时，不得改变当前工作的候选顺序或独立性规则；测试放在 Task 3。
- 余额、认证、限流和网络错误必须分别处理，接力成功不能覆盖验收异常；测试放在 Task 3、Task 5 和 Task 7。

---

### Task 1: 路由配置与候选选择

**Files:**

- Create: `src/model-routing.mjs`
- Test: `tests/model-routing.test.mjs`

**Interfaces:**

- Produces: `defaultRoutingConfig(): RoutingConfig`
- Produces: `loadRoutingConfig(cwd): RoutingConfig`
- Produces: `saveRoutingConfig(cwd, patch): RoutingConfig`
- Produces: `selectModelCandidate({ role, candidates, config, executionIdentities = [], usedCandidateIds = [] }): Selection`
- Produces: `candidateIdentity(candidate): Identity`
- Produces: `relayDecision(error, { relays = [], maxHopsPerRole = 1 }): RelayDecision`
- `RoutingConfig`: `{version, enabled, maxHopsPerRole, fundingOrder, minimumCredits, minimumCashBalance, allowUnverifiedIdentity, roleOrder}`
- `Selection`: `{candidate, eligibleCount, excluded, reason}`
- `RelayDecision`: `{relay, category, reason}`

- [ ] **Step 1: Write the failing routing tests**

```js
test('credits outrank balance and expiring credits break ties', () => {
  const result = selectModelCandidate({
    role: 'main',
    config: defaultRoutingConfig(),
    candidates: [
      candidate({ id: 'cash', funding: 'cash_balance', remaining: 500 }),
      candidate({ id: 'late', funding: 'credits', remaining: 8, runsOutAt: '2026-12-01T00:00:00Z' }),
      candidate({ id: 'soon', funding: 'credits', remaining: 3, runsOutAt: '2026-11-12T00:00:00Z' }),
    ],
  });
  assert.equal(result.candidate.candidateId, 'soon');
});

test('exhausted hard windows and unverified verifier identities are excluded', () => {
  const result = selectModelCandidate({
    role: 'verify',
    config: defaultRoutingConfig(),
    executionIdentities: [candidate({ id: 'writer', identityVerified: true })],
    candidates: [
      candidate({ id: 'exhausted', windows: [{ remaining: 1 }, { remaining: 0 }] }),
      candidate({ id: 'same', modelId: 'writer', accountId: 'writer', identityVerified: true }),
      candidate({ id: 'unknown', identityVerified: false, funding: 'credits', remaining: 10 }),
    ],
  });
  assert.equal(result.candidate, null);
  assert.match(JSON.stringify(result.excluded), /hard window|same|identity/);
});

test('only balance failures relay and maxHopsPerRole is enforced', () => {
  assert.equal(relayDecision(new Error('HTTP 402 Insufficient Balance')).relay, true);
  assert.equal(relayDecision(new Error('HTTP 401 invalid key')).relay, false);
  assert.equal(relayDecision({ category: 'balance', retryable: false }, {
    relays: [{ role: 'main' }],
  }).relay, false);
});
```

- [ ] **Step 2: Run the routing tests and verify they fail**

Run: `node --test tests/model-routing.test.mjs`

Expected: FAIL because `src/model-routing.mjs` does not exist.

- [ ] **Step 3: Implement validated local config and pure candidate selection**

Use `zod`-free explicit validation. Reject unknown config fields, enable only boolean values, cap `maxHopsPerRole` at `1`, and accept only the fixed funding enum. Persist `.agis/routing.json` with temporary-file plus rename semantics consistent with `src/store.mjs`. Candidate filtering must apply role capability, health, hard windows, cooldown, expiry, used IDs, hop limit, and verifier independence. Sort by funding rank, `runsOutAt`, same-unit remaining descending, recent success, latency, configured role order, then `candidateId`.

- [ ] **Step 4: Run the routing tests and verify they pass**

Run: `node --test tests/model-routing.test.mjs`

Expected: PASS.

- [ ] **Step 5: Checkpoint without committing**

Run: `git diff --check`

Expected: no output.

---

### Task 2: Magpie 只读库存与额度归一化

**Files:**

- Create: `src/model-inventory.mjs`
- Modify: `src/adapters/registry.mjs`
- Test: `tests/model-inventory.test.mjs`

**Interfaces:**

- Consumes: `loadRoutingConfig(cwd)` and `defaultRoutingConfig()` from `src/model-routing.mjs`
- Produces: `collectModelInventory({ cwd, config, fetchImpl = fetch, now = new Date() }): Promise<Inventory>`
- Produces: `normalizeQuotaProvider(entry): NormalizedProvider`
- Produces: `adapterRoleCandidates(config): Candidate[]`
- `Inventory`: `{source, gatewayReachable, candidates, warnings, collectedAt}`

- [ ] **Step 1: Write failing inventory tests with a local fake Magpie service**

```js
test('maps Magpie credit windows ahead of cash balance and redacts account ids', async () => {
  const inventory = await collectModelInventory({
    cwd,
    config: defaultRoutingConfig(),
    fetchImpl: fakeMagpie({
      models: [{ id: 'auto/good', owned_by: 'workbuddy', tool_call: true, structured_output: true }],
      quotas: [
        { provider: 'workbuddy', kind: 'subscription', user: 'private-user', windows: [
          { name: 'Credits', unit: 'credits', remaining: 30, runsOutAt: '2026-11-12T00:00:00Z' },
        ] },
        { provider: 'deepseek', kind: 'balance', balance: '¥10.00', windows: [] },
      ],
    }),
  });
  assert.equal(inventory.candidates.find(c => c.modelId === 'auto/good').funding, 'credits');
  assert.ok(!JSON.stringify(inventory).includes('private-user'));
});

test('normalizes credits by unit and excludes any exhausted hard window', () => {
  const provider = normalizeQuotaProvider({ provider: 'x', kind: 'subscription', windows: [
    { name: 'Credits', unit: 'credits', remaining: 4 },
    { name: 'tokens', remaining: 0 },
  ] });
  assert.equal(provider.funding, 'credits');
  assert.equal(provider.health, 'exhausted');
});
```

- [ ] **Step 2: Run the inventory tests and verify they fail**

Run: `node --test tests/model-inventory.test.mjs`

Expected: FAIL because `src/model-inventory.mjs` does not exist.

- [ ] **Step 3: Add explicit role capabilities to adapters and implement inventory**

Give each executable adapter explicit `roleCapabilities`; do not infer capability from installation. Read `/v1/models` and `/v1/magpie/quotas` with timeout and no redirects. Accept the documented field set only, hash normalized provider/account identity with SHA-256, parse known currency/credits amounts, preserve units, and report malformed/unsupported responses as warnings. A top-level subscription with credit-unit windows is normalized to `credits`. Merge local adapters without issuing paid probes.

- [ ] **Step 4: Run focused inventory and registry tests**

Run: `node --test tests/model-inventory.test.mjs tests/settings.test.mjs tests/policy.test.mjs`

Expected: PASS; no test makes a paid model call.

- [ ] **Step 5: Checkpoint without committing**

Run: `git diff --check`

Expected: no output.

---

### Task 3: 主控与复盘的受控接力

**Files:**

- Create: `src/model-relay.mjs`
- Modify: `src/adapters/hermes.mjs`
- Modify: `src/main-agent.mjs`
- Modify: `src/jobs.mjs`
- Test: `tests/model-relay.test.mjs`
- Modify: `tests/main-agent.test.mjs`
- Modify: `tests/main-policy.test.mjs`

**Interfaces:**

- Consumes: `relayDecision`, `selectModelCandidate`, `collectModelInventory`
- Produces: `runRoleWithRelay({ role, initialCandidate, invoke, inventory, config, executionIdentities, usedCandidateIds, onRelay, signal }): Promise<RelayResult>`
- `RelayResult`: `{result, candidate, relays, stoppedReason}`
- `buildHermesInvocation` accepts optional `model` and uses it as `AGIS_HERMES_INFERENCE_MODEL`

- [ ] **Step 1: Write failing relay and main-agent tests**

```js
test('main role relays once on 402 and emits structured evidence', async () => {
  const result = await runRoleWithRelay({
    role: 'main',
    initialCandidate: candidate({ id: 'first', modelId: 'first-model' }),
    config: defaultRoutingConfig(),
    inventory: async () => ({ candidates: [candidate({ id: 'second', modelId: 'second-model' })] }),
    invoke: async candidate => candidate.candidateId === 'first'
      ? { ok: false, error: 'HTTP 402 Insufficient Balance' }
      : { ok: true, text: '{"action":"reply","text":"ok"}' },
    onRelay: event => events.push(event),
  });
  assert.equal(result.result.ok, true);
  assert.equal(result.relays.length, 1);
  assert.equal(events[0].type, 'model_relay');
});

test('reflection does not relay after partial memory writes', async () => {
  const result = await runRoleWithRelay({
    role: 'reflect',
    initialCandidate: candidate({ id: 'first' }),
    inventory: async () => ({ candidates: [candidate({ id: 'second' })] }),
    invoke: async () => ({ ok: false, error: 'insufficient credits', learningChanges: ['memories/x.md'] }),
  });
  assert.equal(result.relays.length, 0);
  assert.match(result.stoppedReason, /经验文件/);
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test tests/model-relay.test.mjs tests/main-agent.test.mjs tests/main-policy.test.mjs`

Expected: FAIL because the relay API and new behavior are absent.

- [ ] **Step 3: Implement the role relay wrapper and connect Hermes purpose calls**

Freeze routing config once per `handle()` call. Invoke the current model first; on a balance result collect fresh live quota state, select one candidate, emit `model_relay` before the second call, and invoke Hermes with the selected model while preserving the same prompt, attachment snapshot and working directory. Do not relay auth, timeout, network, parse or format failures. During reflection, require `learningChanges.length === 0` before relay and mark partial writes as incomplete. Keep secrets out of event and error serialization.

- [ ] **Step 4: Run the main, relay and jobs tests**

Run: `node --test tests/model-relay.test.mjs tests/main-agent.test.mjs tests/main-policy.test.mjs tests/web-jobs.test.mjs tests/hermes.test.mjs`

Expected: PASS, including one-hop enforcement and persisted `model_relay` events.

- [ ] **Step 5: Checkpoint without committing**

Run: `git diff --check`

Expected: no output.

---

### Task 4: 执行器余额接力与现场保护

**Files:**

- Modify: `src/contract.mjs`
- Modify: `src/pipeline.mjs`
- Modify: `src/orchestrator.mjs`
- Modify: `src/retry.mjs`
- Modify: `src/store.mjs`
- Test: `tests/model-relay-execution.test.mjs`
- Modify: `tests/pipeline-main.test.mjs`

**Interfaces:**

- Consumes: `selectModelCandidate`, `collectModelInventory`, `relayDecision`
- Produces: `makeRelayTask({ task, result, candidate, role = 'execute' }): Task`
- Produces: `taskBaseId(id): string`, stripping both `-rN` and `-relayN`
- Run evidence adds `routing/initial.json` and `routing/relays.json`

- [ ] **Step 1: Write failing execution-relay tests**

```js
test('executor balance failure relays to another capable adapter without changing scope', async () => {
  const result = await runPipeline({
    goal: '写一个受控文件并验收',
    cwd,
    taskPlan: [task({ adapterId: 'writer-a' })],
    routingConfig,
    modelInventory: async () => inventoryWithAdapter('writer-b'),
    verifierAdapter: 'reviewer',
  });
  const relay = result.tasks.find(t => t.id === 't1-relay1');
  assert.equal(relay.adapterId, 'writer-b');
  assert.deepEqual(relay.allowedPaths, ['out.txt']);
  assert.deepEqual(relay.acceptance, ['out.txt contains ok']);
});

test('unknown files changed before a balance failure stop automatic relay', async () => {
  const result = await runPipeline({ /* writer changes an undeclared file then returns 402 */ });
  assert.equal(result.tasks.some(t => t.relayOf === 't1'), false);
  assert.match(JSON.stringify(result), /未知改动|越界/);
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test tests/model-relay-execution.test.mjs tests/pipeline-main.test.mjs`

Expected: FAIL because execution routing metadata and relay attempts are absent.

- [ ] **Step 3: Add relay task metadata and execute safe candidates**

Allow `makeTask` to preserve `relayOf`, `relayRole`, `originalAdapterId` and `executionSource`. After the first execution batch, inspect failed results classified as `balance`. Relay only when no user cancellation, interruption, timeout, boundary failure or unknown change exists; with known in-scope changes, pass the exact observed files in the new goal and keep the current workspace. Create `tN-relay1`, run it as a new persisted attempt, and exclude already used candidates. Write each decision and result atomically to `routing/relays.json`.

- [ ] **Step 4: Run execution, boundary and continuation tests**

Run: `node --test tests/model-relay-execution.test.mjs tests/pipeline-main.test.mjs tests/guard.test.mjs tests/guard-content.test.mjs tests/cancellation-hardening.test.mjs tests/main-agent.test.mjs`

Expected: PASS; no relay occurs after unknown changes or user stop.

- [ ] **Step 5: Checkpoint without committing**

Run: `git diff --check`

Expected: no output.

---

### Task 5: 独立验收接力

**Files:**

- Modify: `src/verifier.mjs`
- Modify: `src/pipeline.mjs`
- Modify: `src/model-inventory.mjs`
- Test: `tests/model-relay-verifier.test.mjs`
- Modify: `tests/web-jobs.test.mjs`

**Interfaces:**

- `verify(...)` keeps `{verdict, reason, by}` and adds `{category, retryable, incomplete, relayUsed}` when relevant
- Consumes execution identities from every attempt whose `observedChanges` contains a file
- Produces a second independent verifier only when the first verifier result is categorically `balance`

- [ ] **Step 1: Write failing verifier tests**

```js
test('verifier balance failure relays only to an independent candidate', async () => {
  const result = await runPipeline({
    goal: '执行并独立验收',
    cwd,
    taskPlan: [task({ adapterId: 'writer' })],
    verifierAdapter: 'reviewer-a',
    routingConfig: config({ allowUnverifiedIdentity: true }),
    modelInventory: async () => ({ candidates: [
      candidate({ id: 'reviewer-a', adapterId: 'reviewer-a', modelId: 'm1', accountId: 'a' }),
      candidate({ id: 'reviewer-b', adapterId: 'reviewer-b', modelId: 'm2', accountId: 'b' }),
    ] }),
  });
  assert.equal(result.verdicts.get('t1').by, 'reviewer-b');
  assert.equal(result.verdicts.get('t1').verdict, 'pass');
});

test('no independent verifier leaves execution complete but verification incomplete', async () => {
  const result = await runPipeline({ /* only same-identity verifier exists */ });
  assert.equal(result.tasks[0].status, 'rejected');
  assert.match(result.verdicts.get('t1').reason, /独立验收/);
});
```

- [ ] **Step 2: Run the focused tests and verify they fail**

Run: `node --test tests/model-relay-verifier.test.mjs`

Expected: FAIL because verifier failures do not carry categories or relay.

- [ ] **Step 3: Add verifier failure classification and one-hop selection**

Catch balance errors from CLI adapters even when exit text is unstructured. Before selecting, require model or verified account difference from every execution attempt that contributed changes. If `allowUnverifiedIdentity` is false, exclude unknown identities. Record the verifier relay as `role: "verify"`; never mark a task passed when no independent verifier remains.

- [ ] **Step 4: Run verifier, pipeline and state tests**

Run: `node --test tests/model-relay-verifier.test.mjs tests/pipeline-main.test.mjs tests/cancellation-hardening.test.mjs tests/web-jobs.test.mjs`

Expected: PASS.

- [ ] **Step 5: Checkpoint without committing**

Run: `git diff --check`

Expected: no output.

---

### Task 6: API、运行证据和设置界面

**Files:**

- Modify: `src/web/server.mjs`
- Modify: `src/web/ui.mjs`
- Modify: `src/web/app.js`
- Modify: `src/web/styles.mjs`
- Test: `tests/model-relay-http.test.mjs`
- Modify: `tests/ui-workspace.test.mjs`
- Modify: `tests/rules-ui.test.mjs`

**Interfaces:**

- `GET /api/routing`: returns config, funding order and role order without secrets
- `PATCH /api/routing`: validates a supported config patch
- `GET /api/model-inventory`: returns current normalized read-only inventory
- `GET /api/run/:id`: adds `routing.initial`, `routing.relays` and task relay metadata
- UI renders model relay chain and distinguishes `credits`, `cash_balance`, amount-known and identity-verified

- [ ] **Step 1: Write failing HTTP and browser tests**

```js
test('routing endpoints expose limits and inventory without secrets', async () => {
  const routing = await fetchJson('/api/routing');
  assert.deepEqual(routing.fundingOrder, [
    'credits', 'subscription', 'free', 'cash_balance', 'metered', 'unknown',
  ]);
  const inventory = await fetchJson('/api/model-inventory');
  assert.doesNotMatch(JSON.stringify(inventory), /private-key|Authorization|Cookie/);
});

test('run detail and UI render relay evidence in order', async () => {
  assert.equal((await detail()).routing.relays[0].role, 'execute');
  assert.match(b.get('detail').innerHTML, /积分优先/);
  assert.match(b.get('detail').innerHTML, /writer-a/);
  assert.match(b.get('detail').innerHTML, /writer-b/);
});
```

- [ ] **Step 2: Run the HTTP and UI tests and verify they fail**

Run: `node --test tests/model-relay-http.test.mjs tests/ui-workspace.test.mjs tests/rules-ui.test.mjs`

Expected: FAIL because the routes and UI fields are absent.

- [ ] **Step 3: Add routing APIs, detail loading and compact interface**

Keep the existing light workbench. Add an `Agent 接力` section inside model settings with an on/off control, fixed funding order, role candidate summaries and latest inventory. Show the current work as a vertical evidence chain in task detail. Errors include candidate exclusions without dumping raw provider responses. PATCH validation rejects secrets and malformed limits.

- [ ] **Step 4: Run HTTP, UI, layout and desktop static tests**

Run: `node --test tests/model-relay-http.test.mjs tests/ui-workspace.test.mjs tests/rules-ui.test.mjs tests/layout.test.mjs tests/ekko-ui.test.mjs tests/desktop-webview.test.mjs`

Expected: PASS.

- [ ] **Step 5: Checkpoint without committing**

Run: `git diff --check`

Expected: no output.

---

### Task 7: 规则、文档与整体回归

**Files:**

- Modify: `AGENTS.md`
- Modify: `agis.mjs`
- Modify: `src/policy.mjs`
- Modify: `tests/policy.test.mjs`
- Modify: `tests/main-policy.test.mjs`
- Modify: `tests/launch.test.mjs`
- Create: `docs/model-relay.md`
- Modify: `README.md`

**Interfaces:**

- Policy text explicitly allows one host-controlled relay on a classified balance failure and forbids model-selected routes or mid-job rule changes
- Documentation explains funding order, role independence, supported Magpie endpoints, no-secret behavior and failure boundaries
- `agis.mjs doctor` performs read-only adapter health and Magpie inventory checks without a paid model call

- [ ] **Step 1: Write failing policy tests**

```js
test('policy permits one host-controlled balance relay and still stops auth failures', () => {
  const policy = policySnapshot();
  assert.match(policy.rulesText, /主机.*余额.*接力/);
  assert.match(policy.rulesText, /每个角色.*1 次/);
  assert.equal(relayDecision({ category: 'auth' }).relay, false);
});

test('doctor includes routing inventory without claiming an actual model call', async () => {
  const output = await runDoctorForTest();
  assert.match(output, /Agent 接力/);
  assert.match(output, /积分优先/);
  assert.match(output, /实际调用.*另行/);
});
```

- [ ] **Step 2: Run the policy tests and verify they fail**

Run: `node --test tests/policy.test.mjs tests/main-policy.test.mjs`

Expected: FAIL because the current policy forbids automatic switching.

- [ ] **Step 3: Update the project rules and operating documentation**

Replace the blanket “never switch models” rule with the approved balance-only, one-hop, host-controlled rule. Extend `doctor` to print the frozen funding order, role candidates, routing enablement, Magpie inventory warnings and the separation between local checks and actual model calls. Document credits priority, strict verifier independence, dynamic inventory versus frozen config, endpoints, audit files and how to disable routing. Do not claim real paid validation.

- [ ] **Step 4: Run the full automated suite**

Run: `npm test`

Expected: all tests pass, including the original suite and the new routing, inventory, relay, boundary, verifier, HTTP and UI tests.

- [ ] **Step 5: Run read-only live environment verification**

Run: `node agis.mjs doctor`

Expected: local adapter and Magpie inventory checks complete without paid model calls; any unavailable or unknown status is reported as such.

- [ ] **Step 6: Final repository checks**

Run: `git diff --check`

Expected: no output.

Run: `git status --short`

Expected: only the files named by this plan are modified or untracked.

- [ ] **Step 7: Review and hand off**

Review the complete diff against the design document. Report implemented behavior, automated validation, read-only live validation, untested paid-model path and any remaining limitation. Do not commit or push.
