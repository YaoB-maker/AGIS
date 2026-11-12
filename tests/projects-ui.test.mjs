// Rule baseline: AGENTS.md SHA256 8947209F4C861D03042CC2B57AD683DD9DF7EF592E4D85AA7BDC2C08FC99C7A5.
// Authorized scope: projects.js, projects-ui.mjs, projects-styles.mjs, this test.
// Acceptance: isolated UI, GET-only boot/poll, explicit approval/start/adopt,
// revision fencing, recoverable forms, idempotent writes; no model/install/commit.
// Project Hermes settings: click-only read/save, blank key preserves, explicit
// apiKey:'' clearing, scoped late-response fencing and refreshed/revoked approvals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const base = new URL('../src/web/', import.meta.url);
const project = { id: 'p/1', name: '演示项目', root: 'C:/demo', status: 'active' };
const goal = (extra = {}) => ({ id: 'g/1', projectId: 'p/1', revision: 3, goal: '完成页面', acceptance: ['检查通过'], allowedPaths: ['src/'], adapters: ['codex'], budget: { maxActiveMs: 3600000, maxCalls: 20 }, permissions: { commit: false, push: false, deploy: false, paidServices: false, install: false }, status: 'planned', stages: [{ id: 's1', title: '实现', goal: '实现页面', acceptance: ['检查通过'], allowedPaths: ['src/'], adapterId: 'codex' }], approval: null, ledger: { calls: 2, activeMs: 12000 }, delivery: { hash: 'hash-1', manifestHash: 'manifest-1', contractRevision: 3 }, ...extra });
const unescape = value => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function artifacts() {
  for (const file of ['projects-ui.mjs', 'projects-styles.mjs', 'projects.js']) assert.ok(fs.existsSync(new URL(file, base)), `${file} 尚未实现`);
  return { ...(await import(new URL('projects-ui.mjs', base))), ...(await import(new URL('projects-styles.mjs', base))) };
}

// Execute the shipped classic script; only DOM, network and clock boundaries are faked.
async function browser(initialGoal = goal()) {
  const { PROJECTS_PAGE } = await artifacts();
  class Element {
    constructor(id = '') { Object.assign(this, { id, innerHTML: '', textContent: '', value: '', hidden: false, checked: false, disabled: false, open: false, dataset: {}, attrs: {}, listeners: new Map() }); }
    addEventListener(type, fn) { const handlers = this.listeners.get(type) || []; handlers.push(fn); this.listeners.set(type, handlers); }
    async emit(type, event = {}) { const e = { target: this, preventDefault() {}, ...event }; for (const fn of this.listeners.get(type) || []) await fn(e); await flush(); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    focus() { document.activeElement = this; }
    querySelectorAll() { return []; }
    reportValidity() { return true; }
  }
  const elements = new Map([...PROJECTS_PAGE.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], new Element(m[1])]));
  elements.set('projects-count', new Element('projects-count'));
  const get = id => { assert.ok(elements.has(id), `缺少 #${id}`); return elements.get(id); };
  const document = new Element(), window = new Element(), calls = [], events = [], timers = [];
  document.readyState = 'loading'; document.hidden = false; document.visibilityState = 'visible';
  document.getElementById = id => elements.get(id) || null;
  window.dispatchEvent = e => { events.push(e); return true; };
  let uuid = 0, currentGoal = initialGoal;
  const overview = () => ({ projects: [project], control: { paused: false }, limits: { maxProjects: 2, maxAgentCalls: 2 } });
  let respond = (url, options) => {
    if (url === '/api/projects') return options.method === 'POST' ? { project } : overview();
    if (url.endsWith('/goals')) return options.method === 'POST' ? { goal: currentGoal } : { goals: [currentGoal] };
    if (url.endsWith('/delivery')) return { goal: currentGoal, changes: [{ path: 'src/a.js', status: 'modified', diff: '+hello' }], hash: currentGoal.delivery?.hash, conflicts: [] };
    if (url.endsWith('/preview')) return { goal: currentGoal, preview: { url: 'http://127.0.0.1:3000', status: 'running' } };
    return { goal: currentGoal };
  };
  vm.runInNewContext(fs.readFileSync(new URL('projects.js', base), 'utf8'), { document, window, console, URL, crypto: { randomUUID: () => `uuid-${++uuid}` }, CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } }, setInterval(fn, ms) { timers.push({ fn, ms }); return timers.length; }, clearInterval() {}, fetch: async (url, options = {}) => { calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined }); const data = await respond(url, options); return { ok: !data?.httpError, status: data?.httpError || 200, json: async () => data }; } });
  async function flush() { for (let i = 0; i < 40; i++) await Promise.resolve(); }
  const click = id => get(id).emit('click');
  async function action(name, pid = 'p/1', gid = '') {
    const html = get('projects-list').innerHTML + get('projects-goals').innerHTML;
    const attrs = [...html.matchAll(/<button\b([^>]*)>/g)].map(m => Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(a => [a[1], unescape(a[2])]))).find(a => a['data-project-action'] === name && a['data-project-id'] === pid && (!gid || a['data-goal-id'] === gid));
    assert.ok(attrs, `缺少 ${name} 按钮`);
    const target = new Element(); target.dataset = { projectAction: name, projectId: pid, goalId: gid }; target.closest = () => target;
    await get('projects-view').emit('click', { target });
  }
  const b = { get, click, action, calls, events, timers, document, window, flush, overview, setGoal: g => currentGoal = g, respond: fn => respond = fn, refresh: () => window.agisProjects.refresh(), start: () => document.emit('DOMContentLoaded'), writes: () => calls.filter(c => c.method !== 'GET') };
  b.open = async () => { await b.start(); await b.action('select'); await b.action('detail', 'p/1', 'g/1'); };
  b.fill = (fields) => { for (const [id, value] of Object.entries(fields)) get(id).value = value; };
  return b;
}

test('独立隐藏主视图和三个原生 dialog；详情默认折叠，低高度仅中间滚动', async () => {
  const { PROJECTS_PAGE, PROJECTS_STYLES } = await artifacts();
  assert.match(PROJECTS_PAGE, /<main[^>]*id="projects-view"[^>]*hidden/);
  for (const id of ['projects-register-dialog', 'projects-goal-dialog', 'projects-detail-dialog']) assert.match(PROJECTS_PAGE, new RegExp(`<dialog[^>]*id="${id}"`));
  assert.match(PROJECTS_PAGE, /<details/); assert.doesNotMatch(PROJECTS_PAGE, /<details[^>]*\bopen\b|<pre|阶段JSON/);
  assert.match(PROJECTS_STYLES, /Segoe UI/); assert.match(PROJECTS_STYLES, /min-height:\s*0/);
  assert.match(PROJECTS_STYLES, /overflow-y:\s*auto/); assert.match(PROJECTS_STYLES, /dvh/);
});

test('DOMReady 和可见 15s 刷新只 GET，隐藏不轮询；无旧聊天事件', async () => {
  const b = await browser(); assert.equal(b.calls.length, 0); await b.start();
  assert.equal(typeof b.window.agisProjects.refresh, 'function'); assert.equal(b.get('projects-count').textContent, '1');
  assert.equal(b.timers[0].ms, 15000); await b.timers[0].fn(); await b.flush();
  const count = b.calls.length; b.document.hidden = true; await b.timers[0].fn(); await b.flush();
  assert.equal(b.calls.length, count); assert.ok(b.calls.every(c => c.method === 'GET')); assert.equal(b.events.length, 0);
});

test('注册提交可改名称和路径，失败保留表单，丢失响应重用 requestId', async () => {
  const b = await browser(); await b.start(); await b.click('projects-register');
  b.fill({ 'projects-name': '新项目', 'projects-root': 'C:/work/new' });
  b.respond(() => { throw new Error('响应丢失'); });
  await b.get('projects-register-form').emit('submit'); await b.get('projects-register-form').emit('submit');
  assert.equal(b.writes()[0].body.requestId, b.writes()[1].body.requestId);
  assert.deepEqual(b.writes()[0].body, { name: '新项目', root: 'C:/work/new', requestId: 'uuid-1' });
  assert.equal(b.get('projects-root').value, 'C:/work/new'); assert.equal(b.get('projects-register-dialog').open, true);
  b.get('projects-name').value = '改名'; await b.get('projects-register-form').emit('submit');
  assert.notEqual(b.writes()[2].body.requestId, b.writes()[1].body.requestId);
});

test('创建目标无需阶段 JSON，冻结 payload 与权限，无计划或执行连带写入', async () => {
  const b = await browser(); await b.start(); await b.action('select'); await b.click('projects-new-goal');
  b.fill({ 'projects-goal': '交付页面', 'projects-acceptance': '首页可用\n检查通过', 'projects-paths': 'src/\ntests/', 'projects-adapters': 'codex,claude', 'projects-minutes': '60', 'projects-calls': '20' });
  await b.get('projects-goal-form').emit('submit');
  assert.equal(b.writes().length, 1); assert.deepEqual(b.writes()[0], { method: 'POST', url: '/api/projects/p%2F1/goals', body: { goal: '交付页面', acceptance: ['首页可用', '检查通过'], allowedPaths: ['src/', 'tests/'], adapters: ['codex', 'claude'], budget: { maxActiveMs: 3600000, maxCalls: 20 }, permissions: { commit: false, push: false, deploy: false, paidServices: false, install: false }, requestId: 'uuid-1' } });
});

test('生成计划明确提示 prepare 单独额度且只发 plan；approve 与 start 独立', async () => {
  const b = await browser(); await b.open();
  assert.match(b.get('projects-plan-note').textContent, /prepare|规划/); assert.match(b.get('projects-plan-note').textContent, /单独/);
  await b.click('projects-plan'); assert.deepEqual(b.writes().map(c => c.url), ['/api/projects/p%2F1/goals/g%2F1/plan']);
  await b.click('projects-review-approval'); assert.equal(b.writes().length, 1);
  const html = b.get('projects-approval-content').innerHTML;
  for (const word of ['完成页面', 'src/', '检查通过', 'codex', '实现', '60', '20', 'commit', 'push', 'deploy', 'paidServices', 'install']) assert.ok(html.includes(word), word);
  b.get('projects-approval-check').checked = true; await b.click('projects-approve');
  assert.equal(b.writes().at(-1).url.endsWith('/approve'), true); assert.equal(b.writes().at(-1).body.revision, 3);
  assert.ok(b.writes().every(c => !c.url.endsWith('/start')));
});

test('未经批准或批准版本过期不能启动，空计划不可批准', async () => {
  for (const g of [goal(), goal({ approval: { revision: 2 } })]) { const b = await browser(g); await b.open(); await b.click('projects-start'); assert.equal(b.writes().length, 0); }
  const b = await browser(goal({ stages: [] })); await b.open(); await b.click('projects-review-approval'); b.get('projects-approval-check').checked = true; await b.click('projects-approve'); assert.equal(b.writes().length, 0);
});

test('已批准目标显式启动；状态操作发送 revision，事件自含项目与目标', async () => {
  const b = await browser(goal({ approval: { revision: 3, approved: true } })); await b.open(); await b.click('projects-start');
  assert.equal(b.writes()[0].url, '/api/projects/p%2F1/goals/g%2F1/start');
  for (const e of b.events) { assert.equal(e.detail.projectId, 'p/1'); assert.equal(e.detail.goalId, 'g/1'); assert.match(e.type, /^agis:projects-/); }
});

test('编辑保留原字段、PATCH revision；running 禁止编辑，保存不沿用批准', async () => {
  const b = await browser(); await b.open(); await b.click('projects-edit'); assert.equal(b.get('projects-goal').value, '完成页面');
  b.get('projects-goal').value = '调整目标'; await b.get('projects-goal-form').emit('submit');
  assert.equal(b.writes()[0].method, 'PATCH'); assert.equal(b.writes()[0].body.revision, 3); assert.equal(b.writes()[0].body.goal, '调整目标');
  assert.ok(b.writes().every(c => !c.url.endsWith('/approve') && !c.url.endsWith('/start')));
  const running = await browser(goal({ status: 'running' })); await running.open(); await running.click('projects-edit'); assert.equal(running.get('projects-goal-dialog').open, false);
});

test('extend 使用绝对累计新上限，不能提交相对增量', async () => {
  const b = await browser(); await b.open(); b.fill({ 'projects-extend-minutes': '90', 'projects-extend-calls': '30' }); await b.get('projects-extend-form').emit('submit');
  assert.deepEqual(b.writes()[0].body, { maxActiveMs: 5400000, maxCalls: 30, revision: 3, requestId: 'uuid-1' });
});

test('采用先 GET delivery 确认差异；hash/revision 锁定且不自动采用', async () => {
  const b = await browser(); await b.open(); await b.click('projects-review-adopt');
  assert.equal(b.writes().length, 0); assert.ok(b.calls.some(c => c.url.endsWith('/delivery'))); assert.match(b.get('projects-adopt-content').innerHTML, /src\/a.js|hello/);
  b.get('projects-adopt-check').checked = true; await b.click('projects-adopt');
  assert.deepEqual(b.writes()[0], { url: '/api/projects/p%2F1/goals/g%2F1/adopt', method: 'POST', body: { revision: 3, deliveryHash: 'hash-1', manifestHash: 'manifest-1', contractRevision: 3, requestId: 'uuid-1' } });
});

test('交付冲突或 hash 不符禁止采用，刷新改变 revision 使确认失效', async () => {
  for (const data of [{ hash: 'different', conflicts: [] }, { hash: 'hash-1', conflicts: ['src/a.js'] }]) {
    const b = await browser(); await b.open(); b.respond(() => ({ goal: goal(), changes: [], ...data })); await b.click('projects-review-adopt'); b.get('projects-adopt-check').checked = true; await b.click('projects-adopt'); assert.equal(b.writes().length, 0);
  }
  const b = await browser(); await b.open(); await b.click('projects-review-adopt'); b.setGoal(goal({ revision: 4 })); await b.refresh(); b.get('projects-adopt-check').checked = true; await b.click('projects-adopt'); assert.equal(b.writes().length, 0);
});

test('409 刷新只 GET，保留输入及记录，不自动再提交；下一次显式提交使用新 revision', async () => {
  const b = await browser(); await b.open(); await b.click('projects-edit'); b.get('projects-goal').value = '未保存内容';
  b.respond((url, options) => options.method === 'PATCH' ? { httpError: 409, error: '版本冲突' } : url === '/api/projects' ? b.overview() : url.endsWith('/goals') ? { goals: [goal({ revision: 4 })] } : { goal: goal({ revision: 4 }) });
  await b.get('projects-goal-form').emit('submit'); assert.equal(b.writes().length, 1); assert.equal(b.get('projects-goal').value, '未保存内容'); assert.equal(b.get('projects-goal-dialog').open, true); assert.match(b.get('projects-goal-status').textContent, /409|版本|刷新/);
  b.respond((url, options) => url === '/api/projects' ? b.overview() : url.endsWith('/goals') ? { goals: [goal({ revision: 4 })] } : { goal: goal({ revision: 5 }) });
  await b.get('projects-goal-form').emit('submit'); assert.equal(b.writes().at(-1).body.revision, 4); assert.notEqual(b.writes()[0].body.requestId, b.writes().at(-1).body.requestId);
});

test('双击写请求被锁住；关闭详情后旧响应不重新打开', async () => {
  const b = await browser(); await b.open(); let finish; b.respond(() => new Promise(resolve => finish = resolve));
  const first = b.click('projects-plan'); await b.flush(); await b.click('projects-plan'); assert.equal(b.writes().length, 1);
  await b.click('projects-detail-close'); b.respond(url => url === '/api/projects' ? b.overview() : url.endsWith('/goals') ? { goals: [goal()] } : { goal: goal() }); finish({ goal: goal() }); await first; assert.equal(b.get('projects-detail-dialog').open, false);
});

test('全局和项目暂停分开，所有写操作有 UUID', async () => {
  const b = await browser(); await b.start(); await b.click('projects-global-pause'); await b.action('pause-project');
  assert.deepEqual(b.writes().map(c => [c.url, c.body.paused]), [['/api/projects/control', true], ['/api/projects/p%2F1/control', true]]);
  assert.ok(b.writes().every(c => /^uuid-/.test(c.body.requestId)));
});

test('preview 只显式 POST；危险链接不渲染且不触发旧聊天', async () => {
  const b = await browser(); await b.open(); b.respond(() => ({ goal: goal(), preview: { url: 'javascript:alert(1)', status: 'running' } })); await b.click('projects-preview');
  assert.equal(b.writes()[0].url.endsWith('/preview'), true); assert.doesNotMatch(b.get('projects-preview-content').innerHTML, /href="javascript:/); assert.ok(b.events.every(e => e.type.startsWith('agis:projects-')));
});

test('old/new goal shape 容错、未知状态不推断成功，原生调用次数与未知费用分别展示', async () => {
  const b = await browser(goal({ status: 'mystery', acceptance: null, allowedPaths: null, adapters: null, stages: null, budget: null, ledger: [{ adapterId: 'codex', nativeRequests: null, cost: null }], reason: '等待核对', needsUser: true })); await b.open();
  const html = b.get('projects-detail-content').innerHTML; assert.match(html, /等待核对/); assert.match(html, /未知|未核实/); assert.match(html, /原生|内部/); assert.doesNotMatch(html, /已验收通过|<pre/);
  await b.click('projects-edit'); assert.equal(b.get('projects-goal').value, '完成页面');
});

test('来自项目、阶段、交付的文本转义；读取失败不清空原记录', async () => {
  const attack = '<img src=x onerror="boom()">'; const b = await browser(goal({ goal: attack, reason: attack, stages: [{ title: attack }] })); await b.open();
  assert.doesNotMatch(b.get('projects-detail-content').innerHTML, /<img/); assert.match(b.get('projects-detail-content').innerHTML, /&lt;img/);
  b.respond(() => { throw new Error('读取失败'); }); await b.refresh(); assert.match(b.get('projects-detail-content').innerHTML, /&lt;img/);
});

test('批准和采用响应丢失保留确认区，重试使用原 requestId', async () => {
  for (const [kind, review, action] of [['approval', 'projects-review-approval', 'projects-approve'], ['adopt', 'projects-review-adopt', 'projects-adopt']]) {
    const b = await browser(); await b.open(); await b.click(review); b.get('projects-' + kind + '-check').checked = true;
    b.respond((url, options) => { if (options.method === 'POST') throw new Error('响应丢失'); return url === '/api/projects' ? b.overview() : url.endsWith('/goals') ? { goals: [goal()] } : { goal: goal() }; });
    await b.click(action); assert.equal(b.get('projects-' + kind + '-panel').hidden, false); assert.equal(b.get('projects-' + kind + '-check').checked, true);
    await b.click(action); assert.equal(b.writes().length, 2); assert.equal(b.writes()[0].body.requestId, b.writes()[1].body.requestId);
  }
});

test('刷新后的未对账采用沿用持久化原 requestId，不生成重复采用请求', async () => {
  const pending = goal({ status: 'delivered', adoptionIntent: { status: 'unknown', requestId: 'original-adoption-request', contractRevision: 3 } });
  const b = await browser(pending); await b.open();
  assert.match(b.get('projects-detail-content').innerHTML, /采用对账|original-adoption-request/);
  await b.click('projects-review-adopt'); b.get('projects-adopt-check').checked = true; await b.click('projects-adopt');
  assert.equal(b.writes().length, 1); assert.equal(b.writes()[0].body.requestId, 'original-adoption-request');
});

test('详情 goal.projectId 必须匹配，不能覆盖当前项目数据', async () => {
  const b = await browser(); await b.open();
  b.respond(url => url === '/api/projects' ? b.overview() : url.endsWith('/goals') ? { goals: [goal()] } : { goal: goal({ projectId: 'p2', goal: '别的项目数据' }) });
  await b.refresh(); assert.doesNotMatch(b.get('projects-detail-content').innerHTML, /别的项目数据/);
});

test('只读轮询有新目标版本时不能覆盖正在编辑的输入，running 阻止旧表单 PATCH', async () => {
  const b = await browser(); await b.open(); await b.click('projects-edit'); b.get('projects-goal').value = '保留草稿';
  b.setGoal(goal({ revision: 4, status: 'running' })); await b.refresh(); assert.equal(b.get('projects-goal').value, '保留草稿');
  await b.get('projects-goal-form').emit('submit'); assert.equal(b.writes().length, 0);
});

test('阶段采用按钮不能在无 changes 证据时提交', async () => {
  const b = await browser(); await b.open(); b.respond(() => ({ goal: goal(), hash: 'hash-1', conflicts: [] })); await b.click('projects-review-adopt');
  b.get('projects-adopt-check').checked = true; await b.click('projects-adopt'); assert.equal(b.writes().length, 0);
});

test('演练只显式 POST 并带 UUID，goalSpec 预填可编辑，不自动创建或 plan/approve/start', async () => {
  const b = await browser(); await b.start();
  const rehearsal = { ...project, rehearsal: { kind: 'local', goalSpec: { goal: '实现本机演练页面', acceptance: ['本机启动', '可核对证据'], allowedPaths: ['demo/'], adapters: ['codex'], budget: { maxActiveMs: 1200000, maxCalls: 8 } } } };
  assert.equal(b.writes().length, 0);
  b.respond(url => url === '/api/projects/rehearsal' ? { projects: [rehearsal] } : url === '/api/projects' ? { ...b.overview(), projects: [rehearsal] } : { goals: [] });
  await b.click('projects-rehearsal'); assert.deepEqual(b.writes(), [{ method: 'POST', url: '/api/projects/rehearsal', body: { requestId: 'uuid-1' } }]);
  await b.action('select'); await b.click('projects-new-goal');
  assert.equal(b.get('projects-goal').value, '实现本机演练页面'); assert.equal(b.get('projects-acceptance').value, '本机启动\n可核对证据'); assert.equal(b.get('projects-paths').value, 'demo/'); assert.equal(b.get('projects-adapters').value, 'codex'); assert.equal(b.get('projects-minutes').value, '20'); assert.equal(b.get('projects-calls').value, '8');
  b.get('projects-goal').value = '改成另一个演练目标'; assert.equal(b.writes().length, 1);
});

test('执行与 preparation 分别显示 callsUsed、预留用量、实际和估算费用', async () => {
  const b = await browser(goal({ ledger: { callsUsed: 7, activeMs: 12000, reservedMs: 60000, reservations: [], cost: { kind: 'unknown', actual: null, estimate: 1.25 } }, preparation: { callsUsed: 1, activeMs: 5000, reservedMs: 0, reservations: [], cost: { kind: 'unknown', actual: null, estimate: null } }, stageStates: { s1: { status: 'passed' } } })); await b.open();
  const html = b.get('projects-detail-content').innerHTML;
  assert.match(html, /已用外层调用<\/dt><dd>7<\/dd>/); assert.match(html, /预留活动时间<\/dt><dd>60 秒<\/dd>/); assert.match(html, /估算费用<\/dt><dd>1.25<\/dd>/); assert.match(html, /实际费用<\/dt><dd>未知<\/dd>/); assert.match(html, /prepare[\s\S]*已用外层调用<\/dt><dd>1<\/dd>/); assert.match(html, /阶段检查通过/);
});

test('切换项目后迟到 GET 详情响应丢弃，不恢复旧弹窗', async () => {
  const b = await browser(); await b.start();
  const second = { id: 'p2', name: '另一个项目', root: 'C:/second' };
  b.respond(url => url === '/api/projects' ? { ...b.overview(), projects: [project, second] } : { goals: [goal()] }); await b.refresh(); await b.action('select');
  let finish; b.respond(url => url.endsWith('/g%2F1') ? new Promise(resolve => finish = resolve) : { goals: [] });
  const opening = b.action('detail', 'p/1', 'g/1'); await b.flush(); await b.action('select', 'p2'); finish({ goal: goal({ goal: '迟到的数据' }) }); await opening;
  assert.equal(b.get('projects-detail-dialog').open, false); assert.equal(b.get('projects-selected-title').textContent, '另一个项目'); assert.doesNotMatch(b.get('projects-goals').innerHTML, /迟到的数据/);
});

test('长时间 plan 请求期间仍可显式 stop，重复 stop 不重复发送，迟到 plan 不恢复弹窗', async () => {
  const b = await browser(); await b.open(); let finishPlan, finishStop;
  b.respond((url, options) => {
    if (url.endsWith('/plan')) return new Promise(resolve => finishPlan = resolve);
    if (url.endsWith('/stop')) return new Promise(resolve => finishStop = resolve);
    return url === '/api/projects' ? b.overview() : url.endsWith('/goals') ? { goals: [goal({ status: 'stopped' })] } : { goal: goal({ status: 'stopped' }) };
  });
  const planning = b.click('projects-plan'); await b.flush(); assert.equal(b.get('projects-stop').disabled, false);
  const stopping = b.click('projects-stop'); await b.flush(); await b.click('projects-stop'); assert.equal(b.writes().filter(c => c.url.endsWith('/stop')).length, 1);
  finishStop({ goal: goal({ status: 'stopped' }) }); await stopping; await b.click('projects-detail-close'); finishPlan({ goal: goal({ status: 'planned' }) }); await planning;
  assert.equal(b.get('projects-detail-dialog').open, false);
});

const hermesSettings = { baseUrl: 'https://example.test/v1', model: 'project-hermes', hasApiKey: true, profiles: [] };
function settingsResponses(b, settingsRequest = () => ({ settings: hermesSettings }), latestGoal = goal()) {
  b.respond((url, options) => url.endsWith('/settings') ? settingsRequest(url, options) : url === '/api/projects' ? b.overview() : url.endsWith('/goals') ? { goals: [latestGoal] } : { goal: latestGoal });
}

test('主控设置只有选中项目后可用；启动、选中及轮询不读取设置，显式点击才 GET', async () => {
  const b = await browser(); await b.start(); assert.equal(b.get('projects-settings').disabled, true);
  await b.action('select'); await b.refresh(); await b.timers[0].fn(); await b.flush();
  assert.equal(b.get('projects-settings').disabled, false); assert.ok(b.calls.every(c => !c.url.endsWith('/settings')));
  settingsResponses(b); await b.click('projects-settings');
  assert.deepEqual(b.calls.filter(c => c.url.endsWith('/settings')), [{ url: '/api/projects/p%2F1/settings', method: 'GET', body: undefined }]);
  assert.equal(b.get('projects-settings-dialog').open, true); assert.equal(b.get('projects-settings-url').value, hermesSettings.baseUrl); assert.equal(b.get('projects-settings-model').value, hermesSettings.model); assert.equal(b.get('projects-settings-key').value, ''); assert.equal(b.writes().length, 0);
});

test('主控设置复用固定头尾的 modal 布局，仅控制 Hermes，密码不回填及不插入 HTML', async () => {
  const { PROJECTS_PAGE } = await artifacts();
  assert.match(PROJECTS_PAGE, /<dialog[^>]*id="projects-settings-dialog"[\s\S]*?class="projects-modal-layout"[\s\S]*?projects-modal-header[\s\S]*?projects-modal-body[\s\S]*?projects-modal-footer/);
  assert.match(PROJECTS_PAGE, /type="password"[^>]*id="projects-settings-key"|id="projects-settings-key"[^>]*type="password"/);
  const b = await browser(); await b.start(); await b.action('select');
  const attack = '<img src=x onerror="bad()">'; settingsResponses(b, () => ({ settings: { ...hermesSettings, model: attack, apiKey: 'server-secret-fixture' } }));
  await b.click('projects-settings'); assert.equal(b.get('projects-settings-model').value, attack); assert.equal(b.get('projects-settings-key').value, '');
  assert.match(b.get('projects-settings-note').textContent, /Hermes/); assert.match(b.get('projects-settings-note').textContent, /CLI/); assert.match(b.get('projects-settings-note').textContent, /批准/);
  assert.doesNotMatch(b.get('projects-settings-dialog').innerHTML, /<img|server-secret-fixture/);
});

test('只有明确保存才 PATCH 项目设置，空密钥省略以保留；不测试连接或改 native CLI', async () => {
  const b = await browser(); await b.start(); await b.action('select'); settingsResponses(b); await b.click('projects-settings');
  b.fill({ 'projects-settings-url': 'https://new.example.test/v1', 'projects-settings-model': 'new-project-model' });
  await b.get('projects-settings-form').emit('submit');
  assert.deepEqual(b.writes(), [{ url: '/api/projects/p%2F1/settings', method: 'PATCH', body: { baseUrl: 'https://new.example.test/v1', model: 'new-project-model', requestId: 'uuid-1' } }]);
  assert.ok(b.calls.every(c => !/test|health|check|select/.test(c.url))); assert.match(b.get('projects-settings-status').textContent, /保存/);
});

test('新密钥明确保存，清空只传 apiKey 空字符串、不传 clearApiKey，成功后密码擦除', async () => {
  for (const clear of [false, true]) {
    const b = await browser(); await b.start(); await b.action('select'); settingsResponses(b); await b.click('projects-settings');
    b.get('projects-settings-key').value = 'new-secret-fixture'; b.get('projects-settings-clear-key').checked = clear;
    await b.get('projects-settings-form').emit('submit');
    const body = b.writes()[0].body;
    assert.ok(!Object.hasOwn(body, 'clearApiKey'));
    if (clear) { assert.equal(body.apiKey, ''); } else { assert.equal(body.apiKey, 'new-secret-fixture'); }
    assert.equal(b.get('projects-settings-key').value, ''); assert.equal(b.get('projects-settings-clear-key').checked, false);
  }
});

test('设置保存 409 保留所有表单内容且只读刷新，不自动 PATCH 或重新 GET 设置', async () => {
  const b = await browser(); await b.open(); settingsResponses(b); await b.click('projects-settings');
  b.fill({ 'projects-settings-model': 'unsaved-model', 'projects-settings-key': 'unsaved-secret-fixture' }); b.get('projects-settings-clear-key').checked = true;
  settingsResponses(b, (url, options) => options.method === 'PATCH' ? { httpError: 409, error: '项目正在执行' } : { settings: hermesSettings });
  await b.get('projects-settings-form').emit('submit');
  assert.equal(b.get('projects-settings-dialog').open, true); assert.equal(b.get('projects-settings-model').value, 'unsaved-model'); assert.equal(b.get('projects-settings-key').value, 'unsaved-secret-fixture'); assert.equal(b.get('projects-settings-clear-key').checked, true);
  assert.equal(b.writes().length, 1); assert.equal(b.calls.filter(c => c.url.endsWith('/settings') && c.method === 'GET').length, 1); assert.match(b.get('projects-settings-status').textContent, /409/); assert.match(b.get('projects-settings-status').textContent, /保留/);
});

test('关闭后丢弃迟到 GET，新打开的设置不被旧响应覆盖', async () => {
  const b = await browser(); await b.start(); await b.action('select'); let finish;
  settingsResponses(b, () => new Promise(resolve => finish = resolve)); const opening = b.click('projects-settings'); await b.flush();
  assert.equal(b.get('projects-settings-save').disabled, true); await b.click('projects-settings-close');
  settingsResponses(b, () => ({ settings: { ...hermesSettings, model: 'reopened-model' } })); await b.click('projects-settings');
  finish({ settings: { ...hermesSettings, model: 'late-old-model' } }); await opening;
  assert.equal(b.get('projects-settings-dialog').open, true); assert.equal(b.get('projects-settings-model').value, 'reopened-model');
  await b.click('projects-settings-cancel'); assert.equal(b.get('projects-settings-dialog').open, false);
});

test('设置写入去重；丢失响应保留草稿与 UUID，改变表单后才换 requestId，错误不回显密钥', async () => {
  const b = await browser(); await b.start(); await b.action('select'); settingsResponses(b); await b.click('projects-settings'); b.get('projects-settings-key').value = 'retry-secret-fixture';
  settingsResponses(b, () => { throw new Error('failed retry-secret-fixture'); });
  await b.get('projects-settings-form').emit('submit'); await b.get('projects-settings-form').emit('submit');
  assert.equal(b.writes()[0].body.requestId, b.writes()[1].body.requestId); assert.equal(b.get('projects-settings-key').value, 'retry-secret-fixture'); assert.doesNotMatch(b.get('projects-settings-status').textContent, /retry-secret-fixture/);
  b.get('projects-settings-model').value = 'changed-model'; await b.get('projects-settings-form').emit('submit'); assert.notEqual(b.writes()[2].body.requestId, b.writes()[1].body.requestId);
});

test('保存设置会撤销已打开确认，刷新目标；服务返回旧 approval 也不能直接启动', async () => {
  const approved = goal({ approval: { revision: 3, hash: 'old-approval' } }); const b = await browser(approved); await b.open(); await b.click('projects-review-approval');
  settingsResponses(b, () => ({ settings: { ...hermesSettings, model: 'changed-model' } }), approved); await b.click('projects-settings'); b.get('projects-settings-model').value = 'changed-model-2';
  await b.get('projects-settings-form').emit('submit'); assert.ok(b.calls.filter(c => c.method === 'GET' && c.url.endsWith('/g%2F1')).length >= 2);
  assert.equal(b.get('projects-approval-panel').hidden, true); assert.equal(b.get('projects-start').disabled, true); await b.click('projects-settings-close'); await b.click('projects-start'); assert.equal(b.writes().length, 1);
});

test('关闭在途 PATCH 后迟到响应不会重开弹窗或覆盖新 GET 的草稿', async () => {
  const b = await browser(); await b.start(); await b.action('select'); settingsResponses(b); await b.click('projects-settings'); let finish;
  settingsResponses(b, (url, options) => options.method === 'PATCH' ? new Promise(resolve => finish = resolve) : { settings: hermesSettings });
  const saving = b.get('projects-settings-form').emit('submit'); await b.flush(); await b.get('projects-settings-form').emit('submit'); assert.equal(b.writes().length, 1);
  await b.click('projects-settings-close'); finish({ settings: { ...hermesSettings, model: 'saved-late' } }); await saving; assert.equal(b.get('projects-settings-dialog').open, false);
  settingsResponses(b); await b.click('projects-settings'); assert.equal(b.get('projects-settings-model').value, hermesSettings.model); assert.equal(b.get('projects-settings-key').value, '');
});

test('切换项目取消旧设置读取；新项目设置请求隔离', async () => {
  const b = await browser(); await b.start(); const second = { id: 'p2', name: '第二个项目', root: 'C:/second' };
  b.respond(url => url === '/api/projects' ? { ...b.overview(), projects: [project, second] } : { goals: [] }); await b.refresh(); await b.action('select'); let finish;
  b.respond(url => url.endsWith('/settings') ? new Promise(resolve => finish = resolve) : { goals: [] }); const opening = b.click('projects-settings'); await b.flush(); await b.action('select', 'p2');
  finish({ settings: hermesSettings }); await opening; assert.equal(b.get('projects-settings-dialog').open, false);
  settingsResponses(b, () => ({ settings: { ...hermesSettings, model: 'second-project-model' } })); await b.click('projects-settings'); assert.equal(b.calls.at(-1).url, '/api/projects/p2/settings'); assert.equal(b.get('projects-settings-model').value, 'second-project-model');
});
