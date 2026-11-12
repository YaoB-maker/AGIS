// Independent candidate UI. View navigation and chat/run events belong to app.js.
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const list = value => Array.isArray(value) ? value : [];
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const statuses = { proposed: '待处理', dismissed: '已忽略', submitted: '已提交', resolved: '已解决' };
  const scanStatuses = { never: '尚未巡检', completed: '巡检完成', partial: '部分记录未读取', deferred: '巡检已延后', failed: '巡检失败' };
  let state = null, busy = false, reading = null, generation = 0, mounted = false;
  let reviewed = null, previewId = null, previewVersion = 0, stale = false;
  const candidate = id => list(state?.candidates).find(item => item.id === id);
  const endpoint = id => '/api/discovery/' + encodeURIComponent(id);
  const emit = (type, detail) => window.dispatchEvent(new CustomEvent(type, { detail }));

  async function request(url, method = 'GET', body) {
    const options = { method };
    if (body !== undefined) { options.headers = { 'Content-Type': 'application/json' }; options.body = JSON.stringify(body); }
    const response = await (window.agisFetch || fetch)(url, options);
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(typeof data.error === 'string' ? data.error : '请求失败，请稍后重试。');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function notice(message = '', error = false, preview = false) {
    const node = $(preview ? 'discovery-preview-status' : 'discovery-status');
    node.textContent = message;
    node.setAttribute('data-error', String(error));
  }

  function syncBusy() {
    $('discovery-view').setAttribute('aria-busy', String(busy || !!reading));
    for (const id of ['discovery-scan', 'discovery-refresh']) $(id).disabled = busy || !!reading;
    for (const id of ['discovery-enabled', 'discovery-interval', 'discovery-save']) $(id).disabled = busy || !state;
    $('discovery-list').querySelectorAll('button').forEach(button => { button.disabled = busy; });
    $('discovery-confirm').disabled = busy || !reviewed || stale;
    $('discovery-preview-refresh').disabled = busy || !previewId;
    // Closing an in-flight preview is safe; a submitted request cannot be cancelled here.
    $('discovery-preview-close').disabled = busy && !!reviewed;
    $('discovery-preview-cancel').disabled = busy && !!reviewed;
  }

  function invalidate() {
    stale = true;
    notice('来源或规则已变动，请刷新预览后重新确认。', true, true);
    syncBusy();
  }

  function time(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '时间未核实' : date.toLocaleString('zh-CN', { hour12: false });
  }

  function renderConfig(force = false) {
    if (!state) return;
    $('discovery-enabled').checked = state.config.enabled === true;
    if (force || document.activeElement !== $('discovery-interval')) $('discovery-interval').value = String(state.config.intervalMinutes);
    const scan = state.scan || {};
    $('discovery-scan-status').textContent = [scanStatuses[scan.status] || '巡检状态未核实', scan.startedAt ? '开始：' + time(scan.startedAt) : '', '上次完成：' + time(scan.finishedAt), '下次巡检：' + time(scan.nextScanAt), scan.reason || ''].filter(Boolean).join(' · ');
  }

  const lines = values => esc(list(values).join('\n') || '未提供');
  function renderList() {
    if (!state) return;
    const items = list(state.candidates);
    $('discovery-count').textContent = String(items.filter(item => item.status === 'proposed').length);
    const filter = $('discovery-filter').value;
    const visible = items.filter(item => filter === 'all' || item.status === filter);
    $('discovery-list').innerHTML = visible.length ? visible.map(item => {
      const button = (action, label, primary = false) => `<button type="button" class="${primary ? 'primary-action' : 'secondary-action'}" data-discovery-action="${action}" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>${label}</button>`;
      const proposed = item.status === 'proposed';
      return `<article class="discovery-card"><div class="discovery-card-heading"><h2>${esc(item.title)}</h2><span class="discovery-badge">${esc(statuses[item.status] || '状态未核实')}</span>${item.priority === 'high' ? '<span class="discovery-priority">优先处理</span>' : ''}</div><p class="discovery-summary">${esc(item.summary)}</p><details><summary>依据与建议范围</summary><dl><dt>来源工作</dt><dd>${esc(item.source?.jobId || '未提供')}</dd><dt>来源运行</dt><dd>${esc(item.source?.runId || '未提供')}</dd><dt>事实依据</dt><dd>${list(item.evidence).map(e => `<div>${esc(e.path)} · ${esc(e.field)} = ${esc(e.value)}</div>`).join('') || '未提供'}</dd><dt>建议范围</dt><dd>${lines(item.suggestedPaths)}</dd><dt>建议验收</dt><dd>${lines(item.acceptance)}</dd>${item.submittedJobId ? `<dt>已提交工作</dt><dd>${esc(item.submittedJobId)}</dd>` : ''}</dl></details><div class="discovery-actions">${item.source?.runId ? button('run', '查看源运行') : ''}${proposed && item.action === 'retry' ? button('preview', '预览原契约', true) : ''}${proposed && item.action === 'draft' ? button('draft', '带入聊天', true) : ''}${proposed ? button('dismiss', '忽略') : ''}</div></article>`;
    }).join('') : '<div class="discovery-empty"><h2>没有符合此状态的建议</h2><p>可切换筛选，或手动巡检已有记录。</p></div>';
    syncBusy();
  }

  function applyState(data) {
    if (!data || !data.config || !data.scan || !Array.isArray(data.candidates)) throw new Error('巡检状态格式不完整，请刷新。');
    state = data;
    if (reviewed) {
      const current = candidate(reviewed.id);
      if (!current || current.revision !== reviewed.revision || current.status !== 'proposed' || current.action !== 'retry') invalidate();
    }
    renderConfig(); renderList();
  }

  function refresh() {
    if (!mounted || busy) return Promise.resolve();
    if (reading) return reading;
    const version = generation;
    reading = (async () => {
      try {
        const data = await request('/api/discovery');
        if (version !== generation) return;
        applyState(data); notice();
      } catch (error) {
        if (version === generation) notice(error.message, true);
      } finally { reading = null; syncBusy(); }
    })();
    syncBusy();
    return reading;
  }

  async function operation(message, action, inPreview = false) {
    if (busy) return;
    busy = true; ++generation; notice(message, false, inPreview); syncBusy();
    try { await action(); }
    catch (error) {
      if (error.status === 409) {
        if (previewId) invalidate();
        notice('来源或规则已变动，请刷新状态和预览后重试。' + (error.message ? ' ' + error.message : ''), true, inPreview);
      } else notice(error.message || '操作失败，请明确点击重试。', true, inPreview);
    } finally { busy = false; renderConfig(true); syncBusy(); }
  }

  function renderPreview(p) {
    const policy = typeof p.policy === 'string' ? p.policy : JSON.stringify(p.policy ?? {}, null, 2);
    const limits = p.policy?.limits;
    const ruleSummary = limits ? `每项工作最多 ${Math.round(limits.jobBudgetMs / 60000)} 分钟，最多 ${limits.maxTasks} 个任务；每任务最多 ${limits.maxAttempts} 次尝试，最多继续 ${limits.maxContinuations} 次。` : '沿用当前主机规则和暂停接单限制。';
    $('discovery-preview-content').innerHTML = `<h3>${esc(p.title)}</h3><p class="preserve-text">${esc(p.goal)}</p>${list(p.tasks).map(task => `<article class="contract-preview"><h3>${esc(task.title)}</h3><dl><dt>原任务目标</dt><dd>${esc(task.goal)}</dd><dt>原允许修改范围</dt><dd>${lines(task.allowedPaths)}</dd><dt>原验收标准</dt><dd>${lines(task.acceptance)}</dd></dl></article>`).join('')}<h3>当前规则</h3><p>${esc(ruleSummary)}</p><details><summary>查看规则详情 · ${esc(p.policy?.version ?? '')}</summary><pre>${esc(policy)}</pre></details><p class="discovery-cost">确认后会调用执行器，可能产生模型费用；沿用当前主机规则、预算和暂停限制。</p>${list(p.notices).length ? `<ul>${p.notices.map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}`;
  }

  async function openPreview(id) {
    const item = candidate(id);
    if (busy || !item || item.status !== 'proposed' || item.action !== 'retry') return;
    previewId = id; reviewed = null; stale = false;
    const version = ++previewVersion;
    $('discovery-preview-content').textContent = '';
    $('discovery-preview-content').innerHTML = '';
    if (!$('discovery-preview-dialog').open) $('discovery-preview-dialog').showModal();
    await operation('正在读取原契约…', async () => {
      const p = await request(endpoint(id) + '/preview');
      if (version !== previewVersion) return;
      if (p.id !== id || p.revision !== item.revision) { invalidate(); return; }
      renderPreview(p);
      if (p.action !== 'retry' || typeof p.reviewToken !== 'string' || !p.reviewToken || !list(p.tasks).length || !p.tasks.every(task => list(task.allowedPaths).length && list(task.acceptance).length)) {
        notice('原契约不完整或不支持继续，请刷新后核对。', true, true); return;
      }
      reviewed = p; notice('', false, true);
    }, true);
    if (version === previewVersion && reviewed) $('discovery-preview-content').focus();
  }

  function closePreview() {
    if (busy && reviewed) return;
    ++previewVersion; previewId = null; reviewed = null; stale = false;
    $('discovery-preview-dialog').close(); syncBusy();
  }

  async function submit() {
    if (busy || !reviewed || stale) return;
    const p = reviewed, item = candidate(p.id);
    if (!item || item.status !== 'proposed' || item.revision !== p.revision || item.action !== 'retry') { invalidate(); return; }
    let job;
    await operation('正在提交…', async () => {
      const data = await request(endpoint(p.id) + '/submit', 'POST', { reviewToken: p.reviewToken });
      if (!data.job?.id) throw new Error('未收到工作记录，请保留预览并刷新状态核对。');
      job = data.job;
      item.status = 'submitted'; item.submittedJobId = job.id;
      reviewed = null; previewId = null; ++previewVersion;
      $('discovery-preview-dialog').close(); renderList();
      notice('已提交工作。');
    }, true);
    if (job) { emit('agis:discovery-submitted', { job }); await refresh(); }
  }

  async function draft(id) {
    const item = candidate(id);
    if (busy || !item || item.status !== 'proposed' || item.action !== 'draft') return;
    await operation('正在读取聊天草稿…', async () => {
      const p = await request(endpoint(id) + '/preview');
      if (p.id !== id || p.revision !== item.revision || p.action !== 'draft') {
        const error = new Error('草稿来源已变动'); error.status = 409; throw error;
      }
      if (typeof p.draftMessage !== 'string' || !p.draftMessage.trim()) throw new Error('未收到聊天草稿，请刷新后重试。');
      notice('草稿已带入聊天，请核对后自行发送。');
      emit('agis:discovery-draft', { message: p.draftMessage });
    });
  }

  async function saveConfig() {
    if (busy || !state) return;
    const intervalMinutes = Number($('discovery-interval').value);
    if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 1440) {
      notice('巡检间隔须为 5–1440 的整数分钟。', true); renderConfig(true); return;
    }
    const body = { enabled: $('discovery-enabled').checked, intervalMinutes };
    await operation('正在保存巡检设置…', async () => {
      applyState(await request('/api/discovery/config', 'PATCH', body)); notice('巡检设置已保存。');
    });
  }

  function mount() {
    if (mounted || !$('discovery-view')) return;
    mounted = true;
    $('discovery-refresh').addEventListener('click', refresh);
    $('discovery-scan').addEventListener('click', () => operation('正在只读巡检…', async () => {
      applyState(await request('/api/discovery/scan', 'POST')); notice('巡检状态已更新。');
    }));
    $('discovery-enabled').addEventListener('change', saveConfig);
    $('discovery-config').addEventListener('submit', event => { event.preventDefault(); return saveConfig(); });
    $('discovery-filter').addEventListener('change', renderList);
    $('discovery-list').addEventListener('click', event => {
      const button = event.target.closest('[data-discovery-action]');
      if (!button || busy) return;
      const { id, discoveryAction: action } = button.dataset;
      const item = candidate(id);
      if (!item) return;
      if (action === 'run' && item.source?.runId) { emit('agis:discovery-run', { runId: item.source.runId }); return; }
      if (action === 'preview') return openPreview(id);
      if (action === 'draft') return draft(id);
      if (action === 'dismiss' && item.status === 'proposed') return operation('正在忽略建议…', async () => {
        applyState(await request(endpoint(id) + '/dismiss', 'POST', { revision: item.revision })); notice('已忽略此建议。');
      });
    });
    $('discovery-confirm').addEventListener('click', submit);
    $('discovery-preview-close').addEventListener('click', closePreview);
    $('discovery-preview-cancel').addEventListener('click', closePreview);
    $('discovery-preview-dialog').addEventListener('cancel', event => { event.preventDefault(); closePreview(); });
    $('discovery-preview-refresh').addEventListener('click', async () => {
      if (busy || !previewId) return;
      const id = previewId; await refresh();
      if (id === previewId) await openPreview(id);
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    refresh();
    setInterval(() => { if (!document.hidden) return refresh(); }, 15000);
  }
  window.agisDiscovery = { refresh };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
