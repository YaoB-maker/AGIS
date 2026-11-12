// Independent classic script. Navigation and API routing are integration-owned.
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const arr = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const esc = value => text(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const lines = value => String(value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const permissions = () => Object.fromEntries(['commit','push','deploy','paidServices','install'].map(k=>[k,$('projects-permission-'+k)?.checked===true]));
  const statuses = { draft: '待生成计划', planning: '正在生成计划', planned: '待批准', approved: '已批准', queued: '排队中', running: '运行中', paused: '已暂停', stopping: '正在停止', stopped: '已停止', completed: '工作完成', delivered: '已交付，待核对', adopted: '已采用', failed: '失败', blocked: '阻塞', needs_user: '需要确认', partial: '部分完成', interrupted: '已中断', pending: '待执行', passed: '阶段检查通过', corrupt: '记录损坏，待核查' };
  const stateLabel = value => statuses[value] || ('未知状态' + (text(value) ? ' · ' + text(value) : ''));
  const endpoint = (pid, gid) => '/api/projects/' + encodeURIComponent(pid) + '/goals' + (gid ? '/' + encodeURIComponent(gid) : '');
  let state = null, projectId = null, goals = [], current = null, selectedId = null;
  let mounted = false, writing = false, reading = null, readVersion = 0, selectionVersion = 0, detailVersion = 0, actionVersion = 0;
  let approvalReview = null, adoptReview = null, editing = null;
  const pending = new Map();
  const activeWrites = new Set();
  let settingsContext = null;
  const revokedApprovals = new Map();
  const approvalKey = g => (g.projectId || projectId) + '\0' + g.id;
  const approvalSignature = g => JSON.stringify(g.approval);

  function notice(id, message = '', error = false) {
    if (!$(id)) return;
    $(id).textContent = message; $(id).setAttribute('data-error', String(error));
  }
  async function request(url, method = 'GET', body) {
    const options = { method };
    if (body !== undefined) { options.headers = { 'Content-Type': 'application/json' }; options.body = JSON.stringify(body); }
    const response = await (window.agisFetch || fetch)(url, options);
    let data;
    try { data = await response.json(); } catch { throw new Error('响应未完整收到。请保留内容，再次点击会重用同一请求。'); }
    if (!response.ok) {
      const error = new Error(text(data?.error?.message || data?.error || data?.message) || '请求失败，请稍后重试。');
      error.status = response.status; throw error;
    }
    return data || {};
  }
  function goalShape(value) {
    if (!value || typeof value !== 'object') return null;
    const fields = value.fields || value.contract || {};
    return { ...fields, ...value, acceptance: value.acceptance ?? fields.acceptance ?? [], allowedPaths: value.allowedPaths ?? fields.allowedPaths ?? [], adapters: value.adapters ?? fields.adapters ?? [], stages: value.stages ?? value.plan?.stages ?? fields.stages ?? [], budget: value.budget ?? fields.budget ?? {} };
  }
  const project = () => arr(state?.projects).find(p => p.id === projectId);
  const hasRevision = g => g?.revision !== undefined && g?.revision !== null;
  const approved = g => hasRevision(g) && g.approval && g.approval.revision === g.revision && g.approval.approved !== false && g.approval.status !== 'revoked' && !revokedApprovals.get(approvalKey(g))?.has(approvalSignature(g));
  const sameReview = r => r && current && r.projectId === projectId && r.goalId === current.id && r.revision === current.revision;
  const reviewKey = () => ({ projectId, goalId: current.id, revision: current.revision });

  function sync() {
    if (!$('projects-view')) return;
    $('projects-view').setAttribute('aria-busy', String(writing || !!reading));
    for (const id of ['projects-register', 'projects-register-save', 'projects-goal-save', 'projects-global-pause', 'projects-startup', 'projects-rehearsal', 'projects-extend']) $(id).disabled = writing;
    $('projects-refresh').disabled = writing || !!reading;
    $('projects-new-goal').disabled = writing || !projectId;
    $('projects-settings').hidden = !projectId;
    $('projects-settings').disabled = writing || !projectId;
    for (const id of ['projects-settings-save', 'projects-settings-url', 'projects-settings-model', 'projects-settings-key', 'projects-settings-clear-key']) $(id).disabled = writing || !settingsContext?.loaded;
    for (const id of ['projects-plan', 'projects-edit', 'projects-review-approval', 'projects-preview', 'projects-review-adopt', 'projects-stop', 'projects-pause', 'projects-resume']) $(id).disabled = writing || !current;
    $('projects-edit').disabled = writing || !current || current.status === 'running';
    $('projects-plan').disabled = writing || !current || current.status === 'running' || !hasRevision(current);
    $('projects-review-approval').disabled = writing || !hasRevision(current) || !arr(current?.stages).length || current?.status === 'running';
    $('projects-approve').disabled = writing || !sameReview(approvalReview) || !$('projects-approval-check').checked;
    $('projects-adopt').disabled = writing || !sameReview(adoptReview) || adoptReview.hash !== current?.delivery?.hash || adoptReview.manifestHash !== current?.delivery?.manifestHash || adoptReview.contractRevision !== current?.delivery?.contractRevision || !$('projects-adopt-check').checked;
    $('projects-start').disabled = writing || !approved(current) || !arr(current?.stages).length || !['planned', 'approved', 'queued', 'ready'].includes(current?.status);
    $('projects-pause').disabled = writing || !current || !['running', 'queued'].includes(current.status);
    $('projects-resume').disabled = writing || !approved(current) || !['paused', 'stopped', 'interrupted', 'blocked'].includes(current?.status);
    const planning = current && activeWrites.has('POST ' + endpoint(projectId, current.id) + '/plan');
    const stopping = current && activeWrites.has('POST ' + endpoint(projectId, current.id) + '/stop');
    $('projects-stop').disabled = !current || stopping || (!planning && !['planning', 'running', 'queued', 'paused', 'blocked'].includes(current.status));
    for (const node of $('projects-view').querySelectorAll('[data-project-action]')) node.disabled = writing;
  }
  function invalidateReviews() {
    approvalReview = null; adoptReview = null;
    for (const kind of ['approval', 'adopt']) { $('projects-' + kind + '-panel').hidden = true; $('projects-' + kind + '-check').checked = false; }
  }
  function replaceGoal(value) {
    const next = goalShape(value); if (!next || next.id !== selectedId || (next.projectId && next.projectId !== projectId)) return;
    if (!current || next.revision !== current.revision || next.delivery?.hash !== current.delivery?.hash) invalidateReviews();
    current = next;
    goals = goals.map(g => g.id === next.id ? next : g);
    renderGoals(); renderDetail(); sync();
  }

  function renderProjects() {
    const projects = arr(state?.projects);
    if ($('projects-count')) $('projects-count').textContent = String(projects.length);
    if($('projects-startup')){$('projects-startup').textContent=state?.startup?.enabled?'取消登录启动':'启用登录后台运行';$('projects-startup').disabled=!state?.startup?.supported;}
    $('projects-global-pause').textContent = state?.control?.paused ? '恢复全局接单' : '暂停全局接单';
    $('projects-limits').textContent = '已注册 ' + projects.length + ' 个项目 · 同时推进上限 ' + (state?.limits?.maxProjects ?? '未知') + ' · 同时 Agent 外层调用上限 ' + (state?.limits?.maxAgentCalls ?? '未知') + '。暂停接单与停止当前目标分开。';
    $('projects-list').innerHTML = projects.map(p => {
      const button = (action, label) => '<button type="button" data-project-action="' + action + '" data-project-id="' + esc(p.id) + '">' + label + '</button>';
      return '<article class="projects-project" data-selected="' + (p.id === projectId) + '"><h3>' + esc(p.name || p.id) + '</h3><p class="projects-muted">' + esc(p.root) + '</p><p>' + esc(p.control?.paused || p.paused || p.status === 'paused' ? '项目已暂停接单' : p.status || '状态未知') + '</p><div class="projects-actions">' + button('select', '查看目标') + button('pause-project', p.control?.paused || p.paused || p.status === 'paused' ? '恢复项目接单' : '暂停项目接单') + '</div></article>';
    }).join('') || '<p class="projects-empty">尚未注册项目。先添加一个本机 Git 项目。</p>';
    $('projects-selected-title').textContent = project()?.name || '选择一个项目'; $('projects-selected-root').textContent = project()?.root || '';
  }
  function renderGoals() {
    if (!projectId) return;
    $('projects-goals').innerHTML = goals.map(g => '<article class="projects-goal-card"><span class="projects-badge">' + esc(stateLabel(g.status)) + '</span><h3>' + esc(g.goal || g.title || g.id) + '</h3>' + (g.reason ? '<p>' + esc(g.reason) + '</p>' : '') + (g.needsUser ? '<p>需要用户确认</p>' : '') + '<button type="button" data-project-action="detail" data-project-id="' + esc(projectId) + '" data-goal-id="' + esc(g.id) + '">查看详情</button></article>').join('') || '<p class="projects-empty">此项目还没有目标。</p>';
  }
  const itemList = items => '<ul>' + arr(items).map(v => '<li>' + esc(typeof v === 'object' ? v?.title || v?.description || v?.path || v?.id || '未核实' : v) + '</li>').join('') + '</ul>';
  const row = (title, value) => '<dt>' + esc(title) + '</dt><dd>' + esc(value) + '</dd>';
  const stageList = g => '<ol>' + arr(g.stages).filter(s => s && typeof s === 'object').map(s => '<li><strong>' + esc(s.title || s.id || '未命名阶段') + '</strong><p>' + esc(s.goal) + '</p><p>阶段状态：' + esc(stateLabel(g.stageStates?.[s.id]?.status || s.status || 'pending')) + '</p><p>执行器：' + esc(s.adapterId || s.adapter || '未指定') + '</p><p>范围</p>' + itemList(s.allowedPaths) + '<p>验收</p>' + itemList(s.acceptance) + (arr(s.dependsOn).length ? '<p>依赖：' + esc(s.dependsOn.join('、')) + '</p>' : '') + '</li>').join('') + '</ol>';
  function contractHTML(g) {
    return '<h3>' + esc(g.goal || g.title || '未填写目标') + '</h3><p>目标范围</p>' + itemList(g.allowedPaths) + '<p>验收标准</p>' + itemList(g.acceptance) + '<dl>' + row('执行器', arr(g.adapters).join('、') || '未知') + row('活动时间上限', Number.isFinite(g.budget?.maxActiveMs) ? (g.budget.maxActiveMs / 60000) + ' 分钟（累计）' : '未知') + row('调用上限', Number.isFinite(g.budget?.maxCalls) ? g.budget.maxCalls + ' 次 Agent 外层调用（累计）' : '未知') + row('权限', Object.keys(permissions()).map(k => k + ': ' + (g.permissions?.[k] === true ? '允许' : g.permissions?.[k] === false ? '关闭' : '未知')).join('\n')) + '</dl><h3>阶段计划</h3>' + (arr(g.stages).length ? stageList(g) : '<p>尚无阶段计划，请先点击生成计划。</p>');
  }
  function ledgerHTML(g) {
    const ledger = g.ledger || {}, entries = Array.isArray(ledger) ? ledger : arr(ledger.entries || ledger.calls);
    const calls = ledger.callsUsed ?? (typeof ledger.calls === 'number' ? ledger.calls : ledger.usedCalls ?? ledger.totalCalls ?? (entries.length || null));
    const active = ledger.activeMs ?? ledger.usedActiveMs ?? g.budget?.activeMs;
    const cost = ledger.cost || ledger.costs || {};
    const amount = v => typeof v === 'number' ? String(v) : typeof v?.amount === 'number' ? String(v.amount) + ' ' + text(v.currency) : '未知';
    return '<dl>' + row('已用外层调用', calls ?? '未知') + row('已用活动时间', Number.isFinite(active) ? Math.round(active / 1000) + ' 秒' : '未知') + row('预留活动时间', Number.isFinite(ledger.reservedMs) ? Math.round(ledger.reservedMs / 1000) + ' 秒' : '未知') + row('实际费用', amount(ledger.actualCost ?? cost.actual)) + row('估算费用', amount(ledger.estimatedCost ?? cost.estimate ?? cost.estimated)) + '</dl><p class="projects-muted">原生 CLI 内部模型请求不可精确计数；Agent 外层调用次数不等于模型请求次数。未返回费用为未知，不计作 0。</p>';
  }
  function renderDetail() {
    if (!current) return;
    $('projects-detail-project').textContent = project()?.name || projectId;
    $('projects-detail-title').textContent = current.goal || current.title || '目标详情';
    $('projects-detail-dialog').setAttribute('data-status',current.status||'');$('projects-execution-hint').textContent=current.status==='delivered'?'交付已通过独立检查，体验后可确认采用。':current.status==='adopted'?'此交付已采用。':current.status==='stopped'?'目标已停止，如需修改请编辑后重新批准。':'批准与启动是两个独立操作。';
    const adoptionIntent = current.adoptionIntent;
    $('projects-detail-content').innerHTML = '<span class="projects-badge">' + esc(stateLabel(current.status)) + '</span>' + (current.needsUser ? '<p>需要用户确认</p>' : '') + (current.reason ? '<p>' + esc(current.reason) + '</p>' : '') + '<p class="projects-muted">版本 ' + esc(current.revision ?? '未知') + ' · ' + (approved(current) ? '此版本已有批准' : '此版本尚无有效批准') + '</p><h3>执行用量</h3>' + ledgerHTML(current) + (current.preparation ? '<details><summary>规划 prepare 用量（单独额度）</summary>' + ledgerHTML({ ledger: current.preparation }) + '</details>' : '') + (arr(current.questions).length?'<section class="projects-review"><h3>需要补充的关键要求</h3>'+itemList(current.questions)+'<p>请编辑目标补充答案，再生成计划。</p></section>':'') + '<details><summary>目标、范围与阶段详情</summary>' + contractHTML(current) + '</details>' + (current.delivery ? '<details><summary>交付记录</summary><dl>' + row('状态', current.delivery.status || '未核实') + row('交付哈希', current.delivery.hash || '未知') + row('契约修订', current.delivery.contractRevision ?? '未知') + row('验收manifest', current.delivery.manifestHash || '未知') + row('说明', current.delivery.summary || current.delivery.reason || '请查看变更并核对验收证据') + '</dl></details>' : '') + (adoptionIntent && adoptionIntent.status !== 'adopted' ? '<details open><summary>采用对账</summary><dl>' + row('状态', adoptionIntent.status === 'unknown' ? '结果待核查' : '正在对账') + row('原请求', adoptionIntent.requestId || '未知') + row('绑定修订', adoptionIntent.contractRevision ?? '未知') + row('最近错误', adoptionIntent.lastError || current.adoption?.message || '无') + '</dl><p>重新核对交付后会沿用原请求标识，无需生成新采用请求。</p></details>' : '');
    $('projects-plan-note').textContent = '生成计划会明确调用 Hermes prepare，规划使用单独额度；不会批准或启动目标。';
    // Budget inputs are drafts: polling must not reset user edits.
    if (!$('projects-extend-minutes').value) $('projects-extend-minutes').value = String((current.budget?.maxActiveMs || 3600000) / 60000);
    if (!$('projects-extend-calls').value) $('projects-extend-calls').value = String(current.budget?.maxCalls || 20);
  }

  async function refresh() {
    if (!mounted || writing) return;
    if (reading) return reading;
    const version = readVersion, selection = selectionVersion, pid = projectId, gid = selectedId, detail = detailVersion;
    reading = (async () => {
      try {
        const data = await request('/api/projects');
        if (version !== readVersion) return;
        state = data; renderProjects();
        if (pid && selection === selectionVersion) {
          const result = await request(endpoint(pid));
          if (version !== readVersion || selection !== selectionVersion) return;
          goals = arr(result.goals).map(goalShape).filter(Boolean); renderGoals();
          if (gid && detail === detailVersion && $('projects-detail-dialog').open) {
            const result = await request(endpoint(pid, gid));
            if (version === readVersion && selection === selectionVersion && detail === detailVersion) replaceGoal(result.goal);
          }
        }
      } catch (error) { notice('projects-status', '读取失败，保留原记录：' + error.message, true); }
      finally { reading = null; sync(); }
    })();
    sync(); return reading;
  }
  async function selectProject(pid) {
    if (writing || !arr(state?.projects).some(p => p.id === pid)) return;
    closeSettings();
    projectId = pid; selectedId = null; current = null; goals = []; selectionVersion++; detailVersion++; readVersion++;
    invalidateReviews(); $('projects-detail-dialog').close(); renderProjects(); renderGoals(); sync();
    const selection = selectionVersion;
    try { const data = await request(endpoint(pid)); if (selection === selectionVersion) { goals = arr(data.goals).map(goalShape).filter(Boolean); renderGoals(); } }
    catch (error) { notice('projects-status', error.message, true); }
  }
  async function openDetail(pid, gid) {
    if (writing || pid !== projectId || !goals.some(g => g.id === gid)) return;
    selectedId = gid; current = goals.find(g => g.id === gid); const version = ++detailVersion; readVersion++;
    invalidateReviews(); notice('projects-detail-status'); $('projects-preview-content').innerHTML = '';
    $('projects-extend-minutes').value = ''; $('projects-extend-calls').value = '';
    renderDetail(); $('projects-detail-dialog').showModal(); sync();
    try { const data = await request(endpoint(pid, gid)); if (version === detailVersion && pid === projectId) replaceGoal(data.goal); }
    catch (error) { if (version === detailVersion) notice('projects-detail-status', error.message, true); }
  }

  // A failed/uncertain write retains its UUID until method/url/body changes.
  async function write(url, body, options = {}) {
    const { method = 'POST', status = 'projects-detail-status', success, urgent = false, isCurrent = () => true, successMessage = '操作已记录。', errorMessage, conflictMessage, fixedRequestId = null } = options;
    const key = method + ' ' + url, fingerprint = JSON.stringify(body);
    if ((writing && !urgent) || activeWrites.has(key)) return;
    let attempt = pending.get(key);
    if (!attempt || attempt.fingerprint !== fingerprint || (fixedRequestId && attempt.requestId !== fixedRequestId)) { attempt = { fingerprint, requestId: fixedRequestId || crypto.randomUUID() }; pending.set(key, attempt); }
    const tell = (message, error = false) => { if (isCurrent()) notice(status, message, error); };
    activeWrites.add(key); writing = true; readVersion++; sync(); tell('正在处理…');
    let conflict = false, succeeded = false;
    try {
      const data = await request(url, method, { ...body, requestId: attempt.requestId });
      pending.delete(key); if (success) success(data); succeeded = true;
      tell(successMessage);
    } catch (error) {
      conflict = error.status === 409;
      if (conflict) { pending.delete(key); invalidateReviews(); }
      tell(conflict ? conflictMessage || '409：版本已变化，正在只读刷新。保留输入，请核对后再次明确提交。' : errorMessage || error.message + '；内容已保留，再次点击可重试同一请求。', true);
    } finally { activeWrites.delete(key); writing = activeWrites.size > 0; sync(); }
    // Invalidate an older GET already in flight before the mutation.
    if (reading) await reading;
    await refresh();
    return succeeded;
  }
  async function goalAction(action, extra = {}, options = {}) {
    if (!current || (writing && action !== 'stop') || !hasRevision(current)) return;
    const pid = projectId, gid = current.id, version = detailVersion, sequence = ++actionVersion;
    return write(endpoint(pid, gid) + '/' + action, { revision: current.revision, ...extra }, { urgent: action === 'stop', ...options, success(data) {
      if (pid === projectId && gid === selectedId && version === detailVersion && sequence === actionVersion) {
        replaceGoal(data.goal);
        if (action === 'preview') renderPreview(data.preview);
      }
      window.dispatchEvent(new CustomEvent('agis:projects-change', { detail: { projectId: pid, goalId: gid, action } }));
    } });
  }
  function renderPreview(preview) {
    let url;
    try { const parsed = new URL(preview?.url); if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) url = parsed.href; } catch { /* Unknown URLs stay plain text. */ }
    $('projects-preview-content').innerHTML = '<p>预览状态：' + esc(preview?.status || '未知') + '</p>' + (url ? '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">打开本机预览</a>' : '<p>暂无可打开的预览链接。</p>');
  }
  function showGoalForm(edit = false) {
    if (writing || !projectId || (edit && (!current || current.status === 'running'))) return;
    editing = edit ? { projectId, goalId: current.id } : { projectId, goalId: null };
    const g = edit ? current : goalShape(project()?.rehearsal?.goalSpec) || {};
    $('projects-goal-title').textContent = edit ? '编辑目标' : '创建目标'; $('projects-goal-context').textContent = project()?.name || projectId;
    const values = { 'projects-goal': g.goal || g.title || '', 'projects-acceptance': arr(g.acceptance).join('\n'), 'projects-paths': arr(g.allowedPaths).join('\n'), 'projects-adapters': arr(g.adapters).join(','), 'projects-minutes': (g.budget?.maxActiveMs || 3600000) / 60000, 'projects-calls': g.budget?.maxCalls || 20 };
    for (const [id, value] of Object.entries(values)) $(id).value = String(value);
    for(const k of ['commit','push','deploy','paidServices','install'])if($('projects-permission-'+k))$('projects-permission-'+k).checked=g.permissions?.[k]===true;
    notice('projects-goal-status'); $('projects-goal-dialog').showModal(); $('projects-goal').focus();
  }
  function positive(id) { const value = Number($(id).value); if (!Number.isSafeInteger(value) || value <= 0) throw new Error('预算上限必须是正整数。'); return value; }
  async function saveGoal(event) {
    event.preventDefault(); if (writing || !editing) return;
    const context = { ...editing }, g = current;
    if (context.projectId !== projectId || (context.goalId && (g?.id !== context.goalId || g.status === 'running' || !hasRevision(g)))) { notice('projects-goal-status', '目标正在运行或已切换，请重新核对。', true); return; }
    try {
      const fields = { goal: $('projects-goal').value.trim(), acceptance: lines($('projects-acceptance').value), allowedPaths: lines($('projects-paths').value), adapters: $('projects-adapters').value.split(/[,，\s]+/).filter(Boolean), budget: { maxActiveMs: positive('projects-minutes') * 60000, maxCalls: positive('projects-calls') }, permissions: permissions() };
      if (!fields.goal || !fields.acceptance.length || !fields.allowedPaths.length || !fields.adapters.length) throw new Error('请填写目标、验收、允许路径和执行器。');
      if (context.goalId) fields.revision = g.revision;
      await write(endpoint(context.projectId, context.goalId), fields, { method: context.goalId ? 'PATCH' : 'POST', status: 'projects-goal-status', success(data) {
        if (editing !== null && editing.projectId === context.projectId && editing.goalId === context.goalId) { $('projects-goal-dialog').close(); editing = null; }
        if (context.goalId) { invalidateReviews(); replaceGoal(data.goal); }
      } });
    } catch (error) { notice('projects-goal-status', error.message, true); }
  }
  function reviewApproval() {
    if (writing || !current || current.status === 'running' || !hasRevision(current) || !arr(current.stages).length) return;
    approvalReview = reviewKey(); $('projects-approval-content').innerHTML = contractHTML(current); $('projects-approval-check').checked = false; $('projects-approval-panel').hidden = false; sync();
  }
  async function reviewAdopt() {
    if (writing || !current) return;
    const pid = projectId, gid = current.id, version = detailVersion, revision = current.revision;
    adoptReview = null; $('projects-adopt-check').checked = false; sync();
    try {
      const data = await request(endpoint(pid, gid) + '/delivery');
      if (version !== detailVersion || pid !== projectId || gid !== current?.id || revision !== current.revision) return;
      replaceGoal(data.goal);
      const hash = current.delivery?.hash, manifestHash = current.delivery?.manifestHash, contractRevision = current.delivery?.contractRevision;
      const safe = hasRevision(current) && !!hash && !!manifestHash && Number.isInteger(contractRevision) && data.hash === hash && Array.isArray(data.changes) && Array.isArray(data.conflicts) && !data.conflicts.length;
      if (safe) adoptReview = { ...reviewKey(), hash, manifestHash, contractRevision };
      $('projects-adopt-content').innerHTML = '<p>' + (safe ? '核对以下增量后确认采用。' : '存在冲突、哈希不一致或证据不完整，不能采用。') + '</p><dl>' + row('交付版本', current.revision ?? '未知') + row('契约修订', contractRevision ?? '未知') + row('交付哈希', data.hash || '未知') + row('验收manifest', manifestHash || '未知') + '</dl>' + arr(data.changes).map(change => '<article><h4>' + esc(typeof change === 'string' ? change : change.path || change.file || '变更') + '</h4><p>' + esc(change.status || change.type) + '</p>' + (change.diff || change.patch ? '<div class="projects-diff">' + esc(change.diff || change.patch) + '</div>' : '') + '</article>').join('') + (arr(data.conflicts).length ? '<h4>冲突</h4>' + itemList(data.conflicts) : '');
      $('projects-adopt-panel').hidden = false; sync();
    } catch (error) { notice('projects-detail-status', error.message, true); }
  }

  function closeSettings() {
    settingsContext = null;
    $('projects-settings-dialog').close();
    $('projects-settings-key').value = ''; $('projects-settings-clear-key').checked = false;
    sync();
  }
  function settingsVisible(context) {
    return settingsContext === context && context.projectId === projectId && $('projects-settings-dialog').open;
  }
  function showSettingsFields(context, settings) {
    context.settings = { baseUrl: text(settings.baseUrl), model: text(settings.model), hasApiKey: settings.hasApiKey === true };
    context.loaded = true;
    $('projects-settings-url').value = context.settings.baseUrl; $('projects-settings-model').value = context.settings.model;
    $('projects-settings-key').value = ''; $('projects-settings-clear-key').checked = false;
    $('projects-settings-key-status').textContent = context.settings.hasApiKey ? '已配置密钥；密码不回填，留空保存会保留。' : '尚未配置密钥；留空不会添加密钥。';
  }
  async function openSettings() {
    if (writing || !projectId || (settingsContext && $('projects-settings-dialog').open)) return;
    const context = { projectId, loaded: false, settings: null }; settingsContext = context;
    $('projects-settings-project').textContent = project()?.name || projectId;
    for (const id of ['projects-settings-url', 'projects-settings-model', 'projects-settings-key']) $(id).value = '';
    $('projects-settings-clear-key').checked = false; $('projects-settings-key-status').textContent = '';
    // Re-state the project scope whenever the settings dialog opens.
    $('projects-settings-note').textContent = '仅设置此项目的 Hermes 主控，不修改 native CLI。注册时已复制当前主控配置，各项目独立保存，不自动换模型。设置变化会撤销旧批准；保存后刷新目标，请重新核对计划。';
    notice('projects-settings-status', '正在读取主控设置…'); $('projects-settings-dialog').showModal(); sync();
    try {
      const data = await request('/api/projects/' + encodeURIComponent(context.projectId) + '/settings');
      if (!settingsVisible(context)) return;
      if (!data.settings || typeof data.settings.baseUrl !== 'string' || typeof data.settings.model !== 'string') throw new Error('settings unavailable');
      showSettingsFields(context, data.settings); notice('projects-settings-status'); sync();
    } catch { if (settingsVisible(context)) { notice('projects-settings-status', '读取主控设置失败，请关闭后重试。', true); sync(); } }
  }
  async function saveProjectSettings(event) {
    event.preventDefault(); const context = settingsContext;
    if (writing || !context?.loaded || !settingsVisible(context)) return;
    const baseUrl = $('projects-settings-url').value.trim(), model = $('projects-settings-model').value.trim();
    if (!baseUrl || !model) { notice('projects-settings-status', '请填写 Hermes API 地址和模型。', true); return; }
    const clearApiKey = $('projects-settings-clear-key').checked, apiKey = $('projects-settings-key').value;
    const body = { baseUrl, model };
    if (clearApiKey) body.apiKey = ''; else if (apiKey.trim()) body.apiKey = apiKey;
    const changed = baseUrl !== context.settings.baseUrl || model !== context.settings.model || !!body.apiKey || (clearApiKey && context.settings.hasApiKey);
    await write('/api/projects/' + encodeURIComponent(context.projectId) + '/settings', body, {
      method: 'PATCH', status: 'projects-settings-status', isCurrent: () => settingsVisible(context),
      successMessage: '主控设置已保存。正在刷新目标；设置变化后的旧批准已失效，请重新核对计划。',
      conflictMessage: '409：项目正在执行或设置已变化，表单已保留。请暂停目标或核对后再次保存。',
      errorMessage: '保存主控设置失败，内容已保留。再次点击可重试同一请求。',
      success(data) {
        if (changed && context.projectId === projectId) {
          for (const g of [...goals, current].filter(g => g?.approval)) {
            const key = approvalKey(g), revoked = revokedApprovals.get(key) || new Set();
            revoked.add(approvalSignature(g)); revokedApprovals.set(key, revoked);
          }
          invalidateReviews();
        }
        if (settingsVisible(context)) {
          showSettingsFields(context, data.settings || { ...body, hasApiKey: clearApiKey ? false : !!body.apiKey || context.settings.hasApiKey });
        }
      },
    });
  }

  function mount() {
    if (mounted || !$('projects-view')) return;
    mounted = true;
    const on = (id, type, fn) => $(id).addEventListener(type, fn);
    on('projects-refresh', 'click', refresh);
    on('projects-settings', 'click', openSettings);
    on('projects-settings-form', 'submit', saveProjectSettings);
    on('projects-settings-close', 'click', closeSettings); on('projects-settings-cancel', 'click', closeSettings);
    on('projects-settings-dialog', 'cancel', closeSettings);
    on('projects-register', 'click', () => { if (!writing) { notice('projects-register-status'); $('projects-register-dialog').showModal(); $('projects-name').focus(); } });
    for (const kind of ['register', 'goal', 'detail']) {
      const close = () => { $('projects-' + kind + '-dialog').close(); if (kind === 'detail') { detailVersion++; invalidateReviews(); } if (kind === 'goal') editing = null; };
      on('projects-' + kind + '-close', 'click', close);
      if (kind !== 'detail') on('projects-' + kind + '-cancel', 'click', close);
      on('projects-' + kind + '-dialog', 'cancel', () => { if (kind === 'detail') { detailVersion++; invalidateReviews(); } if (kind === 'goal') editing = null; });
    }
    on('projects-register-form', 'submit', async event => {
      event.preventDefault(); if (writing) return;
      const name = $('projects-name').value.trim(), root = $('projects-root').value.trim();
      if (!name || !root) { notice('projects-register-status', '请填写项目名称和本机路径。', true); return; }
      await write('/api/projects', { name, root }, { status: 'projects-register-status', success() { $('projects-register-dialog').close(); } });
    });
    on('projects-new-goal', 'click', () => showGoalForm()); on('projects-edit', 'click', () => showGoalForm(true)); on('projects-goal-form', 'submit', saveGoal);
    on('projects-plan', 'click', () => { if (current?.status !== 'running') return goalAction('plan'); });
    on('projects-review-approval', 'click', reviewApproval); on('projects-approval-check', 'change', sync);
    on('projects-approve', 'click', async () => { if (!writing && sameReview(approvalReview) && $('projects-approval-check').checked && arr(current.stages).length) { if (await goalAction('approve')) invalidateReviews(); sync(); } });
    on('projects-start', 'click', () => { if (!$('projects-start').disabled) return goalAction('start'); });
    for (const action of ['pause', 'resume', 'stop']) on('projects-' + action, 'click', () => { if (!$('projects-' + action).disabled) return goalAction(action); });
    on('projects-preview', 'click', () => goalAction('preview'));
    on('projects-review-adopt', 'click', reviewAdopt); on('projects-adopt-check', 'change', sync);
    on('projects-adopt', 'click', async () => { if (!writing && sameReview(adoptReview) && adoptReview.hash === current.delivery?.hash && adoptReview.manifestHash === current.delivery?.manifestHash && adoptReview.contractRevision === current.delivery?.contractRevision && $('projects-adopt-check').checked) { const fixedRequestId = current.adoptionIntent && current.adoptionIntent.status !== 'adopted' ? current.adoptionIntent.requestId : null; if (await goalAction('adopt', { deliveryHash: adoptReview.hash, manifestHash: adoptReview.manifestHash, contractRevision: adoptReview.contractRevision }, { fixedRequestId })) invalidateReviews(); sync(); } });
    on('projects-extend-form', 'submit', async event => {
      event.preventDefault(); if (!current || writing) return;
      try {
        const maxActiveMs = positive('projects-extend-minutes') * 60000, maxCalls = positive('projects-extend-calls');
        if (maxActiveMs < (current.budget?.maxActiveMs || 0) || maxCalls < (current.budget?.maxCalls || 0)) throw new Error('请输入不低于当前上限的新累计总上限。');
        await goalAction('extend', { maxActiveMs, maxCalls });
      } catch (error) { notice('projects-detail-status', error.message, true); }
    });
    on('projects-global-pause', 'click', () => write('/api/projects/control', { paused: !state?.control?.paused }, { status: 'projects-status' }));
    on('projects-startup', 'click', () => write('/api/projects/startup', {enabled:!state?.startup?.enabled}, {status:'projects-status',success(data){state={...state,startup:data.startup};renderProjects();}}));
    on('projects-rehearsal', 'click', () => write('/api/projects/rehearsal', {}, { status: 'projects-status', success(data) { if (Array.isArray(data.projects)) { state = { ...state, projects: data.projects }; renderProjects(); } } }));
    on('projects-view', 'click', async event => {
      const button = event.target.closest?.('[data-project-action]'); if (!button || writing) return;
      const { projectAction: action, projectId: pid, goalId: gid } = button.dataset;
      if (action === 'select') return selectProject(pid);
      if (action === 'detail') return openDetail(pid, gid);
      if (action === 'pause-project') {
        const p = arr(state?.projects).find(item => item.id === pid); if (!p) return;
        return write('/api/projects/' + encodeURIComponent(pid) + '/control', { paused: !(p.control?.paused || p.paused || p.status === 'paused') }, { status: 'projects-status' });
      }
    });
    sync(); void refresh();
    setInterval(() => { if (!document.hidden && document.visibilityState !== 'hidden' && !$('projects-view').hidden) return refresh(); }, 15000);
  }
  window.agisProjects = { refresh };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true }); else mount();
})();
