// Contract baseline: AGENTS.md SHA256 8947209F4C861D03042CC2B57AD683DD9DF7EF592E4D85AA7BDC2C08FC99C7A5.
// Scope: ui.mjs, styles.mjs, discovery.js and this test only. No model/install/commit.
// Acceptance: isolated page, read-only polling, explicit reviewed retry, draft events,
// escaped source text, stale-source rejection and recoverable failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { PAGE } from '../src/web/ui.mjs';

const scriptURL = new URL('../src/web/discovery.js', import.meta.url);
const candidate = (extra = {}) => ({ id: 'c/1', revision: 'rev1', kind: 'incomplete', title: '补齐验收', summary: '缺少验收记录', priority: 'high', status: 'proposed', action: 'retry', source: { runId: 'run1', jobId: 'job1' }, evidence: [{ path: 'runs/run1/state.json', field: 'status', value: 'failed' }], suggestedPaths: ['src/demo.mjs'], acceptance: ['原检查通过'], ...extra });
const state = (candidates = [candidate()], extra = {}) => ({ config: { enabled: false, intervalMinutes: 10 }, scan: { status: 'never', startedAt: null, finishedAt: null, nextScanAt: null, reason: '' }, candidates, ...extra });
const preview = (extra = {}) => ({ id: 'c/1', revision: 'rev1', reviewToken: 'token1', action: 'retry', title: '补齐验收', goal: '原目标', tasks: [{ id: 't1', title: '原任务', goal: '原任务目标', allowedPaths: ['src/original.mjs'], acceptance: ['原验收标准'] }], source: { runId: 'run1', jobId: 'job1' }, policy: { version: '1.1.0', maxCost: 2 }, notices: ['沿用主机预算'], ...extra });
const unescape = value => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Only DOM and network boundaries are faked; execute the shipped classic script.
function browser(initial = state()) {
  class Element {
    constructor(id = '') { Object.assign(this, { id, innerHTML: '', textContent: '', value: '', checked: false, hidden: false, disabled: false, open: false, dataset: {}, attrs: {}, listeners: new Map() }); }
    addEventListener(type, fn) { const handlers = this.listeners.get(type) || []; handlers.push(fn); this.listeners.set(type, handlers); }
    async emit(type, event = {}) { const e = { target: this, preventDefault() {}, ...event }; await this['on' + type]?.(e); for (const fn of this.listeners.get(type) || []) await fn(e); await flush(); }
    setAttribute(key, value) { this.attrs[key] = String(value); }
    removeAttribute(key) { delete this.attrs[key]; }
    focus() { document.activeElement = this; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    querySelectorAll() { return []; }
  }
  const elements = new Map([...PAGE.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], new Element(m[1])]));
  const get = id => { assert.ok(elements.has(id), `页面缺少 #${id}`); return elements.get(id); };
  const document = new Element();
  document.readyState = 'loading'; document.hidden = false; document.visibilityState = 'visible';
  document.getElementById = id => elements.get(id) || null;
  document.activeElement = null;
  get('discovery-filter').value = 'proposed';
  const window = new Element(), calls = [], events = [], timers = [];
  window.dispatchEvent = event => { events.push(event); return true; };
  let respond = url => url.endsWith('/preview') ? preview() : initial;
  const context = vm.createContext({ document, window, console, Intl, Date, Set, Map, CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } }, setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearInterval() {}, fetch: async (url, options = {}) => { calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined }); const data = await respond(url, options); return { ok: !data.httpError, status: data.httpError || 200, json: async () => data }; } });
  assert.ok(fs.existsSync(scriptURL), '独立 discovery.js 尚未实现');
  vm.runInContext(fs.readFileSync(scriptURL, 'utf8'), context);
  async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve(); }
  const click = id => get(id).emit('click');
  async function action(name, id = 'c/1') {
    const buttons = [...get('discovery-list').innerHTML.matchAll(/<button\b([^>]*)>/g)];
    const button = buttons.map(m => Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(a => [a[1], unescape(a[2])]))).find(a => a['data-discovery-action'] === name && a['data-id'] === id);
    assert.ok(button, `缺少候选动作 ${name}: ${id}`);
    const target = new Element(); target.dataset = { discoveryAction: name, id }; target.closest = selector => selector === '[data-discovery-action]' ? target : null;
    await get('discovery-list').emit('click', { target });
  }
  return { get, document, window, calls, events, timers, click, action, flush, respond: fn => respond = fn, refresh: () => window.agisDiscovery.refresh(), async start() { await document.emit('DOMContentLoaded'); await window.emit('DOMContentLoaded'); } };
}

test('页面提供独立隐藏主视图、计数与按序加载的 classic 脚本', () => {
  assert.match(PAGE, /data-view="discovery"[^>]*>[\s\S]*?待办建议[\s\S]*?id="discovery-count"/);
  assert.match(PAGE, /<main[^>]*id="discovery-view"[^>]*hidden/);
  assert.ok(PAGE.indexOf('id="discovery-view"') > PAGE.indexOf('id="history-view"'));
  assert.match(PAGE, /src="\/app.js"><\/script><script src="\/discovery.js"><\/script><script src="\/projects.js"><\/script><script src="\/agent-connections.js"><\/script><script type="module" src="\/layout.js"/);
});

test('DOMReady 只读计数，15 秒可见轮询只 GET，隐藏暂停读取', async () => {
  const b = browser(state([candidate(), candidate({ id: 'ignored', status: 'dismissed' })]));
  assert.equal(b.calls.length, 0); await b.start();
  assert.equal(b.get('discovery-count').textContent, '1');
  assert.deepEqual(b.calls.map(c => [c.method, c.url]), [['GET', '/api/discovery']]);
  assert.equal(b.timers.length, 1); assert.equal(b.timers[0].ms, 15000);
  await b.timers[0].fn(); await b.flush();
  b.document.hidden = true; b.document.visibilityState = 'hidden';
  await b.timers[0].fn(); await b.flush();
  assert.equal(b.calls.length, 2); assert.ok(b.calls.every(c => c.method === 'GET'));
});

test('状态筛选、空态与来源事件不发写请求', async () => {
  const b = browser(state([candidate(), candidate({ id: 'done', title: '已提交建议', status: 'submitted' })])); await b.start();
  assert.match(b.get('discovery-list').innerHTML, /补齐验收/); assert.doesNotMatch(b.get('discovery-list').innerHTML, /已提交建议/);
  await b.action('run'); assert.equal(b.events[0].type, 'agis:discovery-run'); assert.equal(b.events[0].detail.runId, 'run1');
  b.get('discovery-filter').value = 'submitted'; await b.get('discovery-filter').emit('change');
  assert.match(b.get('discovery-list').innerHTML, /已提交建议/);
  b.get('discovery-filter').value = 'resolved'; await b.get('discovery-filter').emit('change');
  assert.match(b.get('discovery-list').innerHTML, /没有/); assert.equal(b.calls.length, 1);
});

test('手动扫描、启用开关和间隔保存只在明确操作后写入；失败回退配置', async () => {
  const b = browser(); await b.start();
  b.respond((url, options) => url.endsWith('/config') ? state([], { config: JSON.parse(options.body), scan: { status: 'deferred', reason: '主机忙碌' } }) : state([]));
  await b.click('discovery-scan'); assert.equal(b.calls.at(-1).url, '/api/discovery/scan'); assert.equal(b.calls.at(-1).method, 'POST');
  b.get('discovery-enabled').checked = true; await b.get('discovery-enabled').emit('change');
  assert.deepEqual(b.calls.at(-1).body, { enabled: true, intervalMinutes: 10 }); assert.equal(b.calls.at(-1).method, 'PATCH');
  assert.match(b.get('discovery-scan-status').textContent, /主机忙碌/);
  b.get('discovery-interval').value = '20'; await b.get('discovery-config').emit('submit');
  assert.deepEqual(b.calls.at(-1).body, { enabled: true, intervalMinutes: 20 });
  b.respond(() => ({ httpError: 503, error: '<img>配置保存失败' })); b.get('discovery-enabled').checked = false;
  await b.get('discovery-enabled').emit('change'); assert.equal(b.get('discovery-enabled').checked, true);
  assert.match(b.get('discovery-status').textContent, /配置保存失败/);
});

test('预览显示服务器原范围、验收、规则与费用；明确确认才 submit 并派发 job', async () => {
  const b = browser(); await b.start(); await b.action('preview');
  assert.equal(b.calls.at(-1).url, '/api/discovery/c%2F1/preview'); assert.ok(b.calls.every(c => c.method === 'GET'));
  assert.equal(b.get('discovery-preview-dialog').open, true);
  const html = b.get('discovery-preview-content').innerHTML;
  for (const text of ['原目标', 'src/original.mjs', '原验收标准', '1.1.0', '费用']) assert.ok(html.includes(text), text);
  assert.equal(b.get('discovery-confirm').disabled, false);
  b.respond(url => url.endsWith('/submit') ? { job: { id: 'created-job', status: 'queued' } } : state([candidate({ status: 'submitted', submittedJobId: 'created-job' })]));
  await b.click('discovery-confirm');
  const sent = b.calls.find(c => c.method === 'POST'); assert.equal(sent.url, '/api/discovery/c%2F1/submit'); assert.deepEqual(sent.body, { reviewToken: 'token1' });
  assert.equal(b.events.at(-1).type, 'agis:discovery-submitted'); assert.equal(b.events.at(-1).detail.job.id, 'created-job');
  await b.click('discovery-confirm'); assert.equal(b.calls.filter(c => c.url.endsWith('/submit')).length, 1);
});

test('提交失败保留预览和令牌，允许再次明确点击；忙碌期间拒绝重复请求', async () => {
  const b = browser(); await b.start(); await b.action('preview'); let finish;
  b.respond(() => new Promise(resolve => finish = resolve));
  const first = b.click('discovery-confirm'); await b.flush();
  assert.equal(b.get('discovery-confirm').disabled, true); await b.click('discovery-confirm');
  assert.equal(b.calls.filter(c => c.method === 'POST').length, 1);
  finish({ httpError: 503, error: '主机暂时忙碌' }); await first;
  assert.equal(b.get('discovery-preview-dialog').open, true); assert.match(b.get('discovery-preview-content').innerHTML, /原验收标准/);
  assert.match(b.get('discovery-preview-status').textContent, /主机暂时忙碌/); assert.equal(b.get('discovery-confirm').disabled, false);
  b.respond(url => url.endsWith('/submit') ? { job: { id: 'j2' } } : state([])); await b.click('discovery-confirm');
  assert.equal(b.calls.filter(c => c.url.endsWith('/submit')).length, 2);
});

test('409 禁止旧令牌重试，必须显式刷新预览再确认', async () => {
  const b = browser(); await b.start(); await b.action('preview');
  b.respond(() => ({ httpError: 409, error: '证据已变化' })); await b.click('discovery-confirm');
  assert.match(b.get('discovery-preview-status').textContent, /刷新/); assert.equal(b.get('discovery-confirm').disabled, true);
  await b.click('discovery-confirm'); assert.equal(b.calls.filter(c => c.url.endsWith('/submit')).length, 1);
  b.respond(url => url.endsWith('/preview') ? preview({ reviewToken: 'new-token' }) : state()); await b.click('discovery-preview-refresh');
  assert.equal(b.get('discovery-confirm').disabled, false);
  b.respond(url => url.endsWith('/submit') ? { job: { id: 'j2' } } : state([])); await b.click('discovery-confirm');
  assert.deepEqual(b.calls.findLast(c => c.url.endsWith('/submit')).body, { reviewToken: 'new-token' });
});

test('草稿只 GET 服务端草稿并派发 message，不 POST、不自动发送或展示确认', async () => {
  const b = browser(state([candidate({ action: 'draft' })])); await b.start();
  b.respond(() => preview({ action: 'draft', reviewToken: undefined, tasks: [], draftMessage: '请诊断 <script>，先核对原记录。' }));
  await b.action('draft'); assert.ok(b.calls.every(c => c.method === 'GET'));
  assert.equal(b.events.at(-1).type, 'agis:discovery-draft'); assert.equal(b.events.at(-1).detail.message, '请诊断 <script>，先核对原记录。');
  assert.equal(b.get('discovery-preview-dialog').open, false); await b.click('discovery-confirm'); assert.ok(b.calls.every(c => c.method === 'GET'));
});

test('忽略提交当前 revision，使用完整 state 更新列表及计数', async () => {
  const b = browser(); await b.start(); b.respond(() => state([candidate({ status: 'dismissed' })])); await b.action('dismiss');
  assert.deepEqual(b.calls.at(-1), { url: '/api/discovery/c%2F1/dismiss', method: 'POST', body: { revision: 'rev1' } });
  assert.equal(b.get('discovery-count').textContent, '0'); assert.match(b.get('discovery-list').innerHTML, /没有/);
});

test('候选、证据、预览、规则与属性内文本全部转义', async () => {
  const attack = '<img src=x onerror="boom()">&\' <script>x</script>';
  const b = browser(state([candidate({ id: attack, title: attack, summary: attack, kind: attack, source: { runId: attack }, evidence: [{ path: attack, field: attack, value: attack }], suggestedPaths: [attack], acceptance: [attack] })])); await b.start();
  const html = b.get('discovery-list').innerHTML;
  assert.doesNotMatch(html, /<img|<script|data-id="<|data-id="[^"]*"boom/); assert.match(html, /&lt;img/);
  b.respond(() => preview({ id: attack, title: attack, goal: attack, tasks: [{ id: 't', title: attack, goal: attack, allowedPaths: [attack], acceptance: [attack] }], policy: { version: attack }, notices: [attack] }));
  await b.action('preview', attack); assert.doesNotMatch(b.get('discovery-preview-content').innerHTML, /<img|<script/); assert.match(b.get('discovery-preview-content').innerHTML, /&lt;img/);
});

test('只读刷新失败保留候选，来源修订改变使已打开预览失效', async () => {
  const b = browser(); await b.start(); await b.action('preview');
  b.respond(() => ({ httpError: 500, error: '读取失败' })); await b.refresh(); assert.match(b.get('discovery-list').innerHTML, /补齐验收/);
  b.respond(() => state([candidate({ revision: 'rev2' })])); await b.refresh();
  assert.equal(b.get('discovery-confirm').disabled, true); assert.match(b.get('discovery-preview-status').textContent, /刷新/);
  await b.click('discovery-confirm'); assert.ok(b.calls.every(c => c.method === 'GET'));
});

test('关闭预览后延迟响应不能重新打开或留下可提交令牌', async () => {
  const b = browser(); await b.start(); let finish;
  b.respond(() => new Promise(resolve => finish = resolve)); const opening = b.action('preview'); await b.flush();
  await b.click('discovery-preview-close'); finish(preview()); await opening;
  assert.equal(b.get('discovery-preview-dialog').open, false); await b.click('discovery-confirm'); assert.ok(b.calls.every(c => c.method === 'GET'));
});

test('不完整或类型不符的预览不提供提交权限', async () => {
  for (const data of [preview({ reviewToken: '' }), preview({ action: 'draft' }), preview({ tasks: [] }), preview({ revision: 'rev2' }), preview({ id: 'different' })]) {
    const b = browser(); await b.start(); b.respond(() => data); await b.action('preview');
    assert.equal(b.get('discovery-confirm').disabled, true); await b.click('discovery-confirm'); assert.ok(b.calls.every(c => c.method === 'GET'));
  }
});

test('后端间隔边界 5–1440 分钟之外拒绝写入', async () => {
  const b = browser(); await b.start();
  for (const value of ['0', '4', '1441', '5.5', '']) {
    b.get('discovery-interval').value = value; await b.get('discovery-config').emit('submit');
  }
  assert.equal(b.calls.length, 1); assert.match(b.get('discovery-status').textContent, /5.*1440/);
});

test('预览内容支持键盘聚焦，不让定时刷新覆盖正在编辑的间隔', async () => {
  assert.match(PAGE, /id="discovery-preview-content"[^>]*tabindex="-1"/);
  const b = browser(); await b.start();
  b.get('discovery-interval').value = '25'; b.get('discovery-interval').focus();
  await b.refresh(); assert.equal(b.get('discovery-interval').value, '25');
});
