// AGIS 原生前端：仅消费现有 API，视图状态不改变后端任务。
let state = { adapters: [], runs: [], needsAttention: [] };
let currentId = null;
let sending = false;
let stateLoading = false;
let stateTimer;
let detailTimer;
let detailVersion = 0;
let renderedDetail = '';
let renderedRun = null;
let recovering = true;
let legacy = [];
const jobs = new Map();
const subscriptions = new Map();
let jobsTimer;
let jobsLoading = false;
let stopping = false;
let pending = null;
let retryPreview = null;
let previewVersion = 0;
let control = {paused:false};
let controlChanging = false;
let learningVersions = [];
let restoreCandidate = null;
let learningRestoring = false;
let artifactRunId = null;
let artifactFiles = [];
let artifactVersion = 0;
let artifactListVersion = 0;
let amendJobId = null;
let amending = false;
let amendInFlightJobId = null;
let amendDrafts = {};
let selectedUploads = [];
let savedUploads = [];
let uploadSequence = 0;
let uploadsInFlight = 0;
let uploadPreviewVersion = 0;
let uploadLibraryVersion = 0;
const uploadExtensions = new Set('txt md csv json yaml yml xml html svg js mjs ts tsx jsx py css sql log png jpg jpeg webp gif pdf docx xlsx'.split(' '));

function validUploadFile(file) {
  const name=String(file.name || '');
  return Boolean(name.trim()) && name.length<=160 && !/[\\/<>:"|?*\x00-\x1f]/.test(name) && !/[ .]$/.test(name) && !/^\.|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) && Number.isFinite(file.size) && file.size>0 && file.size<=20*1024*1024 && uploadExtensions.has(name.toLowerCase().match(/\.([^.]+)$/)?.[1]);
}

function uploadBlocked() { return uploadsInFlight > 0 || selectedUploads.some(item=>item.status!=='ready'); }
function selectedUploadIds() { return selectedUploads.filter(item=>item.status==='ready').map(item=>item.attachment.id); }
function persistUploadDraft() {
  try { sessionStorage.setItem('agis-upload-draft',JSON.stringify({message:$('chat-input').value,items:selectedUploads})); } catch { /* 当前页面仍保留草稿。 */ }
}
function restoreUploadDraft() {
  try {
    const draft=JSON.parse(sessionStorage.getItem('agis-upload-draft') || 'null');
    if (draft && typeof draft.message==='string') $('chat-input').value=draft.message;
    selectedUploads=list(draft?.items).slice(0,8).filter(item=>item && typeof item.name==='string').map(item=>({key:String(++uploadSequence),name:item.name,size:item.size,status:item.status==='ready' && typeof item.attachment?.id==='string'?'ready':'failed',attachment:item.attachment,error:'上传未完成，请移除后重新选择文件。'}));
    // 兼容已发送但响应丢失时留下的请求记录。
    if (!draft && list(pending?.attachments).length) selectedUploads=pending.attachments.map(id=>({key:String(++uploadSequence),name:'已上传附件',status:'ready',attachment:{id,name:'已上传附件'}}));
  } catch { selectedUploads=[]; }
  renderSelectedUploads(); autoGrow($('chat-input'));
}
function uploadSize(size) { return Number.isFinite(size) ? size>=1048576 ? (size/1048576).toFixed(1)+' MB' : Math.ceil(size/1024)+' KB' : '大小未知'; }
function renderSelectedUploads() {
  $('upload-selected').innerHTML=selectedUploads.map(item=>`<div class="upload-chip"><span>${esc(item.name)} <small>${esc(uploadSize(item.size))} · ${item.status==='ready'?'已上传':item.status==='uploading'?'上传中…':'上传失败'}</small></span>${item.status==='ready'?`<button type="button" data-upload-preview="${esc(item.attachment.id)}">预览</button>`:''}<button type="button" data-upload-remove="${esc(item.key)}" aria-label="移除 ${esc(item.name)}" ${sending?'disabled':''}>移除</button>${item.status==='failed'?`<p role="status">${esc(item.error || '请移除后重新选择文件。')}</p>`:''}</div>`).join('');
  $('upload-selected').hidden=!selectedUploads.length;
  syncBusy();
}
function removeSelectedUpload(key) {
  if (sending) return;
  selectedUploads=selectedUploads.filter(item=>item.key!==key);
  persistUploadDraft(); renderSelectedUploads();
}
async function addUploadFiles(files) {
  if (sending) return;
  const batch=Array.from(files || []);
  if (!batch.length) return;
  if (batch.length>8 || selectedUploads.length+batch.length>8) { showAction('每次最多选择 8 个附件，请减少文件后重试。',true); return; }
  const invalid=batch.find(file=>!validUploadFile(file));
  if (invalid) { showAction(`${invalid.name || '文件'}：请选择支持的非空文件，单个不超过 20 MB；文件名不能以点开头或含特殊字符。`,true); return; }
  const entries=batch.map(file=>({key:String(++uploadSequence),name:file.name,size:file.size,status:'uploading'}));
  selectedUploads.push(...entries); uploadsInFlight+=entries.length;
  persistUploadDraft(); renderSelectedUploads();
  await Promise.all(batch.map(async(file,index)=>{
    const item=entries[index];
    try {
      const attachment=await api('/api/uploads?name='+encodeURIComponent(file.name),{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file});
      if (!attachment || typeof attachment.id!=='string') throw Error('上传结果不完整，请重新选择文件。');
      if (selectedUploads.includes(item)) { item.attachment=attachment; item.status='ready'; }
    } catch { if (selectedUploads.includes(item)) { item.status='failed'; item.error='上传失败，请检查文件后移除并重新选择。'; } }
    finally { --uploadsInFlight; persistUploadDraft(); renderSelectedUploads(); }
  }));
}
function selectSavedUpload(id) {
  if (sending || selectedUploads.length>=8) { showAction('每次最多选择 8 个附件，提交期间请稍候。',true); return; }
  const attachment=savedUploads.find(item=>item.id===id);
  if (!attachment || selectedUploadIds().includes(id)) return;
  selectedUploads.push({key:String(++uploadSequence),name:attachment.name,size:attachment.size,status:'ready',attachment});
  persistUploadDraft(); renderSelectedUploads(); showAction('已加入本次附件。');
}
async function openUploadLibrary() {
  const version=++uploadLibraryVersion;
  $('upload-dialog').showModal(); $('upload-saved').textContent='正在读取已保存附件…';
  try {
    const data=await api('/api/uploads');
    if (version!==uploadLibraryVersion) return;
    if (!Array.isArray(data)) throw Error('附件列表不完整');
    savedUploads=data;
    $('upload-saved').innerHTML=data.length ? data.map(item=>`<div class="upload-chip"><span>${esc(item.name)} <small>${esc(uploadSize(item.size))}</small></span><button type="button" data-upload-preview="${esc(item.id)}">只读预览</button><button type="button" data-upload-select="${esc(item.id)}">选入本次</button></div>`).join('') : '<p>还没有已保存的附件。</p>';
  } catch { if(version===uploadLibraryVersion) $('upload-saved').textContent='暂时无法读取附件列表，请关闭后重试。'; }
}
async function previewUpload(id) {
  const version=++uploadPreviewVersion;
  if (!$('upload-dialog').open) $('upload-dialog').showModal();
  $('upload-preview').textContent='正在读取附件预览…';
  try {
    const data=await api('/api/uploads/'+encodeURIComponent(id));
    if (version!==uploadPreviewVersion) return;
    const type={image:'图片',document:'文档',text:'文本'}[data.type] || '文件';
    const readable=data.textAvailable===true && typeof data.textExcerpt==='string';
    $('upload-preview').innerHTML=`<h3>${esc(data.name)}</h3><dl><dt>类型</dt><dd>${type}</dd><dt>大小</dt><dd>${esc(uploadSize(data.size))}</dd><dt>保存位置</dt><dd>${esc(data.relativePath)}</dd><dt>内容预览</dt><dd>${readable?'可预览文本节选':'需由执行器读取原文件'}</dd></dl>${readable?`<pre>${esc(data.textExcerpt)}</pre>`:'<p>此附件需由执行器读取原文件；图片与扫描件不保证可识别其中的文字。</p>'}`;
  } catch { if(version===uploadPreviewVersion) $('upload-preview').textContent='无法读取附件预览，请重新打开。'; }
}
function finishUploadRequest(request) {
  if (request.retryRunId) return;
  const ids=new Set(list(request.attachments));
  selectedUploads=selectedUploads.filter(item=>!ids.has(item.attachment?.id));
  if ($('chat-input').value.trim()===request.message) { $('chat-input').value=''; autoGrow($('chat-input')); }
  persistUploadDraft(); renderSelectedUploads();
}
try { amendDrafts = JSON.parse(sessionStorage.getItem('agis-amend-drafts') || '{}'); if (!amendDrafts || Array.isArray(amendDrafts) || typeof amendDrafts!=='object') amendDrafts={}; } catch { /* 草稿仍保留在本页。 */ }
try { pending = JSON.parse(sessionStorage.getItem('agis-pending') || 'null'); } catch { /* 存储不可用时仍可在本页重试。 */ }
const $ = id => document.getElementById(id);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
const list = value => Array.isArray(value) ? value : [];
const time = (value, date = false) => {
  const d = new Date(value);
  return Number.isNaN(d.valueOf()) ? '时间未知' : new Intl.DateTimeFormat('zh-CN', date ? {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false} : {hour:'2-digit',minute:'2-digit',hour12:false}).format(d);
};

async function loadState() {
  if (stateLoading) return;
  clearTimeout(stateTimer);
  stateLoading = true;
  try {
    const response = await fetch('/api/state', { signal: AbortSignal.timeout(70000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data.runs) || !Array.isArray(data.adapters)) throw new Error('状态数据不完整');
    state = { ...data, needsAttention: list(data.needsAttention) };
    if (data.modelHealth) renderHealth(data.modelHealth);
    if (data.mainAgent?.name) $('main-agent-label').textContent = '主控：' + data.mainAgent.name;
    $('connection-notice').hidden = true;
    renderAdapters();
    renderRuns();
    renderHistory();
    renderAttention();
  } catch (error) {
    $('connection-notice').hidden = false;
    $('connection-notice').title = String(error.message || error);
  } finally {
    stateLoading = false;
    stateTimer = setTimeout(() => { if (!document.hidden) loadState(); }, 15000);
  }
}

function runStatus(run) {
  const explicit = {interrupted:{label:'已中断',css:'bad'},cancelled:{label:'已停止',css:''},failed:{label:'需要查看',css:'bad'},running:{label:'运行中',css:'running'}}[run.status];
  if (explicit) return explicit;
  if (!run.finishedAt) return { label:'运行中', css:'running' };
  if (Number(run.badCount) > 0) return { label:'需要查看', css:'bad' };
  return { label:'已结束', css:'good' };
}

function renderRuns() {
  const query = $('run-search').value.trim().toLowerCase();
  const runs = state.runs.filter(r => String(r.goal || '').toLowerCase().includes(query));
  $('run-count').textContent = String(state.runs.length);
  $('runs').innerHTML = runs.length ? runs.slice(0, 9).map(r => {
    const status = runStatus(r);
    return `<button class="run-item${r.id === currentId ? ' active' : ''}" data-run="${esc(r.id)}" title="${esc(r.goal)}"${r.id === currentId ? ' aria-current="true"' : ''}><span class="run-mark ${status.css}"></span><span class="run-text"><span class="run-goal">${esc(r.goal || '未命名目标')}</span><span class="run-meta"><span>${status.label}</span><span>·</span><span>${esc(time(r.startedAt,true))}</span></span></span></button>`;
  }).join('') : `<div class="sidebar-empty">${query ? '没有找到匹配的运行' : '还没有运行记录<br>从一个目标开始吧'}</div>`;
}

function renderHistory() {
  const query = $('history-search').value.trim().toLowerCase();
  const runs = state.runs.filter(r => `${r.goal || ''} ${r.adapter || ''}`.toLowerCase().includes(query));
  const linked=[...jobs.values()].filter(job=>job.sourceJobId && `${job.message || ''} ${job.sourceJobId} ${job.id}`.toLowerCase().includes(query));
  const links=linked.length ? `<section class="history-links" aria-label="补充工作关联"><h2>补充 / 纠正记录</h2>${linked.map(job=>`<article class="job-source"><strong>${esc(job.message || '关联新工作')}</strong><p>工作：${esc(job.id)}<br>来源工作：${esc(job.sourceJobId)}</p><span class="badge">${esc(jobLabel(job))}</span></article>`).join('')}</section>` : '';
  if (!runs.length) {
    $('history-list').innerHTML = links || `<div class="history-empty">${icon('history')}<p>${query ? '没有匹配的运行记录，换个关键词试试。' : '还没有运行记录。发起一次协作，过程和结果就会保存在这里。'}</p></div>`;
    return;
  }
  $('history-list').innerHTML = '<div class="history-table"><div class="history-table-head"><span>目标</span><span>执行器</span><span>状态</span><span class="history-time">开始时间</span></div>' + runs.map(r => {
    const status = runStatus(r);
    return `<button class="history-row" data-run="${esc(r.id)}" title="${esc(r.goal)}"><span class="history-goal">${esc(r.goal || '未命名目标')}</span><span class="history-adapter">${esc(r.adapter || '未记录')}</span><span><span class="badge ${status.css}">${status.label}</span></span><span class="history-time">${esc(time(r.startedAt,true))}</span></button>`;
  }).join('') + '</div>' + links;
}

function renderAttention() {
  const seen=new Set();
  const items=list(state.needsAttention).flatMap(g=>list(g.items).map(it=>({...it,runId:g.runId}))).filter(it=>{const key=it.title+'|'+it.reason;if(seen.has(key))return false;seen.add(key);return true;});
  const button=it=>`<button class="attention-item" data-run="${esc(it.runId)}"><span>${esc(it.title)}</span><span>${esc(it.reason || '查看执行结果')}</span>${icon('arrow')}</button>`;
  const wasOpen=$('attention').querySelector('details')?.open;
  $('attention').hidden=!items.length;
  $('attention').innerHTML=items.length ? `<div class="attention-title">${icon('alert')}${items.length} 类结果需要查看</div>`+items.slice(0,2).map(button).join('')+(items.length>2?`<details ${wasOpen?'open':''}><summary>展开其余 ${items.length-2} 类历史问题</summary>${items.slice(2).map(button).join('')}</details>`:'') : '';
}

function renderAdapters() {
  const quota = { subscription:'订阅', credits:'积分', api:'按量', free:'免费' };
  $('adapters').innerHTML = state.adapters.length ? state.adapters.map(a => `<div class="adapter-row"><span class="adapter-avatar" aria-hidden="true">${esc(String(a.name || a.id || '?').slice(0,1))}</span><div class="adapter-info"><div class="adapter-name">${esc(a.name || a.id)} <span class="badge">${esc(quota[a.quota] || '未分类')}</span></div><div class="adapter-reason">${esc(a.reason || a.installation?.reason || '未提供检查说明')}</div><div class="adapter-evidence">${[['installation','本地安装'],['connection','连接测试'],['actualCall','实际调用']].map(([key,label])=>{const evidence=a[key] || {}; const unknown=evidence.ok==null; return `<span class="badge ${unknown?'':evidence.ok?'good':'failed'}" title="${esc(evidence.error || evidence.reason || '')}">${label}：${unknown?'未验证':evidence.ok?'通过':'需处理'}</span>`;}).join('')}</div></div></div>`).join('') : '<div class="empty-detail">尚未收到执行器检查结果。</div>';
  $('adapter-check-time').textContent = state.generatedAt ? `最近读取 ${time(state.generatedAt,true)} · 安装、连接测试与实际调用分别记录` : '尚未收到检查结果';
  $('adapters').innerHTML += state.adapters.map(a=>{
    const config=a.configuration;
    if (!config) return '';
    const value=v=>typeof v==='object'?JSON.stringify(v):v;
    return `<details class="adapter-configuration"><summary>${esc(a.name || a.id)} · 实际配置（只读）</summary><dl>${[['source','来源'],['model','模型'],['endpoint','服务地址'],['capabilities','能力']].map(([key,label])=>`<dt>${label}</dt><dd>${esc(value(config[key]) ?? '未提供')}</dd>`).join('')}</dl></details>`;
  }).join('');
}

function renderWorkflow() {
  $('detail').innerHTML = `<div class="workflow-eyebrow">从目标到结果</div><h2 class="workflow-title">协作有迹可循</h2><p class="workflow-description">把复杂的工作拆成清晰的步骤。<br>你关注目标，AGIS 负责组织执行。</p><div class="workflow-steps">${[
    ['file','明确目标','把背景、交付要求与验收标准，<br>整理成每位执行者的任务契约。'],
    ['layers','协同执行','把合适的任务交给合适的执行器，<br>记录过程，也记录遇到的问题。'],
    ['shield','独立验收','对照标准检查实际结果，<br>用可核查的证据确认完成。'],
  ].map(([i,title,description]) => `<div class="workflow-step"><span class="step-icon">${icon(i)}</span><div class="step-text"><strong>${title}</strong><p>${description}</p></div></div>`).join('')}</div><div class="workflow-note">${icon('history')}<strong>每一次尝试，都值得留下依据。</strong><p>选择左侧运行记录，在这里查看执行结果、改动文件和验收说明。</p></div>`;
}

function setView(view) {
  $('workspace-view').hidden = view !== 'workspace';
  $('history-view').hidden = view !== 'history';
  $('page-label').textContent = view === 'history' ? '运行记录' : '工作台';
  $('inspector-toggle').hidden = view !== 'workspace';
  document.querySelectorAll('[data-view]').forEach(button => {
    const active = button.dataset.view === view;
    button.classList.toggle('active',active);
    if (active) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  });
  setSidebar(false);
  if (view === 'history') renderHistory();
}

function setSidebar(open) {
  document.body.classList.toggle('sidebar-open', open);
  $('sidebar-backdrop').hidden = !open;
  $('menu-toggle').setAttribute('aria-expanded',String(open));
  $('sidebar').inert = window.matchMedia('(max-width:760px)').matches && !open;
  if (open) $('new-task').focus();
}

function setInspector(open) {
  if (window.matchMedia('(max-width:1050px)').matches) document.body.classList.toggle('detail-open',open);
  else document.body.classList.toggle('inspector-hidden',!open);
  $('inspector-toggle').setAttribute('aria-expanded',String(open));
}

function selectRun(id) {
  const changed = currentId !== id;
  currentId = id;
  setView('workspace');
  setInspector(true);
  renderRuns();
  if (changed) {
    renderedDetail = '';
    $('detail').innerHTML = '<div class="detail-loading">正在读取任务结果…</div>';
  }
  loadDetail(id);
}

async function loadDetail(id) {
  clearTimeout(detailTimer);
  const version = ++detailVersion;
  try {
    const response = await fetch('/api/run/' + encodeURIComponent(id),{signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error(response.status === 404 ? '这条运行暂时无法读取' : `读取失败（HTTP ${response.status}）`);
    const data = await response.json();
    if (version !== detailVersion || currentId !== id) return;
    const fingerprint = JSON.stringify(data);
    if (fingerprint !== renderedDetail) {
      renderDetail(data);
      renderedDetail = fingerprint;
    }
    if (!data.meta?.finishedAt) detailTimer = setTimeout(() => { if (currentId === id && !document.hidden) loadDetail(id); },2500);
  } catch (error) {
    if (version !== detailVersion || currentId !== id) return;
    renderedDetail = '';
    $('detail').innerHTML = `<div class="detail-error">${esc(error.message || error)}<button id="retry-detail">重新读取</button></div>`;
    $('retry-detail').onclick = () => loadDetail(id);
  }
}

function taskStatus(task) {
  if (task.status === 'interrupted') return {label:'已中断',css:'bad',icon:'alert'};
  if (task.verify?.verdict === 'fail') return { label:'验收未通过', css:'failed', icon:'alert' };
  if (task.status === 'ok') return task.verify?.verdict === 'pass' ? {label:'验收通过',css:'good',icon:'check'} : {label:'执行结束 · 未验收',css:'',icon:'file'};
  return ({running:{label:'执行中',css:'running',icon:'activity'},pending:{label:'等待执行',css:'',icon:'clock'},failed:{label:'执行失败',css:'failed',icon:'alert'},rejected:{label:'验收未通过',css:'failed',icon:'alert'},timeout:{label:'执行超时',css:'bad',icon:'clock'},cancelled:{label:'已停止',css:'',icon:'close'}})[task.status] || {label:'状态待确认',css:'',icon:'clock'};
}

function renderDetail(data) {
  const detail = $('detail');
  const sameRun = renderedRun === currentId;
  const expanded = new Set(sameRun ? [...detail.querySelectorAll('details[open]')].map(el => el.dataset.key) : []);
  const scrollTop = sameRun ? detail.scrollTop : 0;
  const meta = data.meta || {};
  const groups = new Map();
  for (const task of list(data.tasks)) {
    const base = String(task.id || '').replace(/-r\d+$/,'');
    if (!groups.has(base)) groups.set(base,[]);
    groups.get(base).push(task);
  }
  for (const attempts of groups.values()) attempts.sort((a,b) => (Number(a.attempt)||1)-(Number(b.attempt)||1));
  const latest = [...groups.values()].map(attempts => attempts[attempts.length-1]);
  const passed = latest.filter(t => taskStatus(t).css === 'good').length;
  const failed = latest.filter(t => ['failed','bad'].includes(taskStatus(t).css)).length;
  const status = runStatus({...meta,badCount:failed});
  let html = `<div class="run-head"><div class="workflow-eyebrow">运行结果</div><h2>${esc(meta.goal || '未命名目标')}</h2><div class="run-caption"><span>${esc(time(meta.startedAt,true))}</span><span>·</span><span>${esc(meta.adapter || '未记录执行器')}</span><span class="badge ${status.css}">${status.label}</span></div></div><div class="summary-bar"><span class="badge">${groups.size} 项任务</span>${passed ? `<span class="badge good">${passed} 项验收通过</span>` : ''}${failed ? `<span class="badge failed">${failed} 项需查看</span>` : ''}</div><div class="run-actions">${meta.finishedAt && latest.some(t=>taskStatus(t).css!=='good') ? `<button class="secondary-action" data-retry="${esc(currentId)}">继续未完成的工作</button>` : ''}<button class="secondary-action" data-learning="${esc(currentId)}">只读经验预览</button></div>`;
  if (['interrupted','cancelled'].includes(meta.status)) html += `<p class="job-note">${meta.status==='interrupted'?'运行已中断':'运行已停止'}，以下仅为已经保留的任务结果。</p>`;
  if (!groups.size) html += '<div class="empty-detail">任务数据尚未生成。<br>运行中会自动更新。</div>';
  for (const [base,attempts] of groups) {
    const status = taskStatus(attempts[attempts.length-1]);
    html += `<article class="task"><div class="task-head"><span class="badge ${status.css}">${icon(status.icon)}</span><span class="task-title">${esc(String(attempts[0].title || base).replace(/（改派）$/,''))}</span></div>`;
    for (const task of attempts) {
      const earlier = task !== attempts[attempts.length-1];
      if (earlier) html += `<details class="earlier-attempt" data-key="attempt-${esc(task.id)}"><summary>此前尝试 · 第 ${esc(task.attempt || 1)} 次</summary>`;
      const label = taskStatus(task);
      if (attempts.length > 1) html += `<div class="attempt-label">第 ${esc(task.attempt || 1)} 次尝试</div>`;
      html += `<div class="task-body"><span class="badge ${label.css}">${label.label}</span>${task.summary ? `<p class="task-summary">${esc(task.summary)}</p>` : ''}`;
      if (task.failure) html += `<div class="failure"><p><strong>卡在：</strong>${esc(task.failure.blockedAt || '未说明')}</p><p><strong>已改：</strong>${esc(task.failure.changed || '未说明')}</p><p><strong>下次：</strong>${esc(task.failure.nextApproach || '未说明')}</p></div>`;
      if (task.verify) html += `<div class="verdict ${task.verify.verdict === 'pass' ? 'pass' : 'fail'}"><b>${task.verify.verdict === 'pass' ? '独立验收通过' : '独立验收未通过'}</b>${esc(task.verify.reason || '未提供验收说明')}</div>`;
      html += `<details class="evidence" data-key="${esc(task.id)}"><summary>查看改动与执行证据</summary><dl><dt>任务</dt><dd>${esc(task.id)}</dd><dt>目标</dt><dd>${esc(task.goal || '未记录')}</dd><dt>修改范围</dt><dd>${esc(list(task.allowedPaths).join('\n') || '未记录')}</dd><dt>验收标准</dt><dd>${esc(list(task.acceptance).join('\n') || '未记录')}</dd><dt>执行器</dt><dd>${esc(task.adapterId || '未记录')}</dd><dt>耗时</dt><dd>${typeof task.durationMs === 'number' ? esc((task.durationMs/1000).toFixed(1)) + ' 秒' : '未记录'}</dd><dt>文件</dt><dd>${esc(list(task.changedFiles).join('\n') || '未报告改动')}</dd><dt>命令</dt><dd>${esc(list(task.commands).join('\n') || '未报告命令')}</dd>${task.notes ? `<dt>备注</dt><dd>${esc(task.notes)}</dd>` : ''}</dl></details></div>`;
      if (earlier) html += '</details>';
    }
    html += '</article>';
  }
  if (data.learning) {
    const learning = data.learning;
    const label = learning.saved ? 'Hermes 已更新经验' : learning.status === 'reviewed' ? 'Hermes 已复盘，未新增经验' : 'Hermes 经验整理未完成';
    html += `<div class="workflow-note">${icon('history')}<strong>${label}</strong><p>${esc(learning.error || (learning.saved ? list(learning.changedFiles).join('、') : '任务结果与验收结论已保留。'))}</p></div>`;
  }
  html += `<details class="run-technical" data-key="run-meta"><summary>运行标识与时间</summary><p>${esc(meta.runId || currentId)}<br>开始：${esc(meta.startedAt || '未记录')}<br>结束：${esc(meta.finishedAt || '尚未结束')}</p></details>`;
  html += `<button class="secondary-action artifact-entry" data-artifacts="${esc(currentId)}">${icon('file')}只读交付物预览</button>`;
  detail.innerHTML = html;
  detail.querySelectorAll('details').forEach(el => { el.open = expanded.has(el.dataset.key); });
  detail.scrollTop = scrollTop;
  renderedRun = currentId;
}

function scrollChat() { $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight; }
const terminal = job => ['succeeded','failed','cancelled','interrupted'].includes(job.status);
const activeJob = () => [...jobs.values()].find(job => !terminal(job));
const jobLabel = job => ({succeeded:'已完成',failed:'需要处理',cancelled:'已停止',interrupted:'已中断'})[job.status] || ({planning:'正在理解目标',executing:'正在执行',verifying:'正在验收',reflecting:'正在整理经验'})[job.phase] || '处理中';

function showAction(text, error = false) {
  $('action-notice').hidden = !text;
  $('action-notice').textContent = text || '';
  $('action-notice').classList.toggle('err',error);
}
function describeError(error) {
  const message = String(error?.message || error || '请求失败');
  if (/402|balance|quota|credit|余额|insufficient/i.test(message)) return '余额不足或额度已用完，请检查模型账户后再试。' + (/[\u4e00-\u9fff]/.test(message) ? ' ' + message : '');
  if (/401|403|unauthorized|forbidden/i.test(message)) return '模型服务拒绝访问，请在设置中检查密钥和服务地址。';
  if (/timeout|aborted|fetch|network|连接/i.test(message)) return '连接未完成，正在核对后台记录。可以使用相同请求重试。';
  return message;
}
async function api(url, options = {}) {
  const response = await fetch(url,{signal:AbortSignal.timeout(70000),...options});
  const data = await response.json();
  if (!response.ok) { const error = new Error(data.error || data.message || `请求失败（状态码 ${response.status}）`); error.status = response.status; throw error; }
  return data;
}
const post = (url,body={}) => api(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function savePending(value) {
  pending = value;
  try { if (value) sessionStorage.setItem('agis-pending',JSON.stringify(value)); else sessionStorage.removeItem('agis-pending'); } catch { /* 内存保留请求标识。 */ }
}
function syncBusy() {
  const active = activeJob();
  const busy = recovering || sending || amending || Boolean(active);
  $('send-btn').disabled = busy || control.paused || learningRestoring || uploadBlocked();
  $('upload-add').disabled = sending;
  $('upload-input').disabled = sending;
  $('send-btn').querySelector('span').textContent = recovering ? '恢复记录中' : busy ? '协作中' : pending ? '重试本次请求' : '开始协作';
  $('stop-btn').hidden = !active;
  $('stop-btn').disabled = stopping;
  $('stop-btn').textContent = stopping ? '正在停止…' : '停止工作';
  $('retry-confirm').disabled = busy || control.paused || learningRestoring || !retryPreview || !list(retryPreview.tasks).length;
  $('pause-btn').textContent = controlChanging ? '正在更新…' : control.paused ? '恢复接单' : '暂停接单';
  $('pause-btn').disabled = controlChanging;
  $('pause-btn').setAttribute('aria-pressed',String(control.paused));
  $('control-status').textContent = control.paused ? '已暂停接单 · 当前工作继续，仍可查看与停止' : '正在接单';
  $('restore-confirm').disabled = busy || learningRestoring || !restoreCandidate;
  document.querySelectorAll('[data-restore-version]').forEach(button=>{button.disabled=busy || learningRestoring || button.dataset.restorable==='false';});
  $('composer-hint').textContent = active ? `${jobLabel(active)} · 可停止工作或查看记录` : recovering ? '正在核对历史和进行中的工作' : control.paused ? '已暂停接单，点击“恢复接单”后可提交新目标' : 'Enter 发送 · Shift + Enter 换行';
  const draft=$('amend-message').value.trim();
  $('amend-confirm').disabled = recovering || sending || amending || stopping || control.paused || learningRestoring || !amendJobId || !draft || $('amend-message').value.length>30000;
  $('amend-confirm').textContent=amending?'正在等待旧工作清理…':'确认补充并建立新工作';
  $('amend-stop').hidden=!(active || amending);
  $('amend-stop').disabled=stopping;
  $('amend-stop').textContent=stopping?'正在停止…':'停止工作 / 取消待发纠正';
  $('amend-count').textContent=`${$('amend-message').value.length} / 30000${control.paused?' · 已暂停接单，暂不能提交':''}`;
}
function mergeJob(incoming) {
  if (!incoming || !incoming.id) return;
  const previous = jobs.get(incoming.id);
  const events = new Map(list(previous?.events).map(event=>[event.eventId,event]));
  for (const event of list(incoming.events)) events.set(event.eventId,event);
  const job = {...previous,...incoming,events:[...events.values()].sort((a,b)=>Number(a.eventId)-Number(b.eventId))};
  const end = job.events.findLast(event=>event.type==='job_end');
  if (end) job.status = end.status || 'succeeded';
  else if (job.events.some(event=>event.type==='error')) job.status = 'failed';
  jobs.set(job.id,job);
  if (pending && job.requestId === pending.requestId) {
    finishUploadRequest(pending);
    savePending(null);
  }
  if (terminal(job)) { subscriptions.get(job.id)?.close(); subscriptions.delete(job.id); }
  else subscribe(job);
  renderConversation(); renderHistory(); syncBusy();
}
function receiveEvent(id,event) {
  const job = jobs.get(id);
  if (!job || !event || typeof event.type !== 'string') return;
  mergeJob({...job,events:[event],...(event.runId ? {runId:event.runId} : {})});
  if (event.type==='agent') $('main-agent-label').textContent = '主控：' + String(event.name || event.id || '主控');
  if (event.runId && !currentId) selectRun(event.runId);
  if (event.type==='job_end') { loadState(); if (currentId) loadDetail(currentId); loadHealth(); }
}
function subscribe(job) {
  if (subscriptions.has(job.id) || typeof EventSource === 'undefined') return;
  const after = Math.max(0,...job.events.map(event=>Number(event.eventId)||0));
  const source = new EventSource(`/api/jobs/${encodeURIComponent(job.id)}/events?after=${after}`);
  subscriptions.set(job.id,source);
  const consume = message => {
    if (!message.data) return;
    try { receiveEvent(job.id,JSON.parse(message.data)); } catch { showAction('进度暂时无法解析，正在通过工作记录补齐。',true); }
  };
  source.onmessage = consume;
  source.addEventListener('job_end',consume);
  source.addEventListener('error',message=>{ if (message.data) consume(message); });
  source.onerror = message => {
    if (message.data) { consume(message); return; }
    source.close(); subscriptions.delete(job.id);
    // 后台继续工作；下一轮完整记录补帧后，从最新事件续读。
    loadJobs();
  };
}
function renderConversation() {
  const target = $('chat-log');
  const opened = new Set([...target.querySelectorAll('details[open]')].map(node=>node.dataset.key));
  const nearBottom = $('chat-scroll').scrollHeight - $('chat-scroll').scrollTop - $('chat-scroll').clientHeight < 80;
  const ordered = [...jobs.values()].sort((a,b)=>String(a.startedAt||'').localeCompare(String(b.startedAt||'')));
  let html = legacy.filter(row=>['user','assistant'].includes(row.role)).map(row=>`<div class="msg ${row.role}"><div class="bubble">${esc(row.content)}</div></div>`).join('');
  for (const [index,job] of ordered.entries()) {
    const old = index < ordered.length-1;
    const errors = job.events.filter(event=>event.type==='error');
    const lastStatus = job.events.filter(event=>event.type==='status').at(-1);
    html += `<section class="job-conversation" aria-label="工作记录"><div class="msg user"><div class="bubble">${esc(job.message || '按原标准继续未完成任务')}</div></div><div class="job-heading"><span class="badge ${terminal(job) ? (job.status==='succeeded'?'good':job.status==='failed'?'failed':'bad') : 'running'}">${jobLabel(job)}</span>${job.startedAt?`<span>${esc(time(job.startedAt,true))}</span>`:''}</div>`;
    if (list(job.attachments).length) html+=`<div class="job-uploads" aria-label="本次工作附件">${job.attachments.map(item=>`<button type="button" class="secondary-action" data-upload-preview="${esc(item.id)}">${icon('file')}${esc(item.name)} · 只读预览</button>`).join('')}</div>`;
    if (job.needsUser === true) html += `<p class="job-note needs-user">需要你处理${job.reason ? '：'+esc(job.reason) : ''}</p>`;
    else if (job.reason) html += `<p class="job-note">${esc(job.reason)}</p>`;
    if (job.policy || job.deadline) html += `<details class="event-log" data-key="policy-${esc(job.id)}"><summary>本次工作规则与期限</summary><p>规则版本：${esc(job.policy?.version || '未记录')} · 阶段：${esc(job.phase || '未记录')}</p>${job.deadline?`<p>截止时间：${esc(time(job.deadline,true))}</p>`:''}<pre class="preserve-text">${esc(job.policy?.rulesText || '')}</pre></details>`;
    for (const event of job.events) {
      if (['reply','done'].includes(event.type)) html += `<div class="msg assistant"><div class="assistant-label">主控答复</div><div class="bubble">${esc(event.text)}</div></div>`;
      if (event.type==='plan') html += `<div class="plan-card"><div class="plan-head">已拆解为 ${list(event.tasks).length} 项任务</div>${list(event.tasks).map((task,i)=>`<div class="plan-item"><span class="plan-number">${i+1}</span><span>${esc(task.title || task.goal)}</span></div>`).join('')}</div>`;
    }
    if (!terminal(job)) html += `<div class="status busy">${esc(lastStatus?.text || jobLabel(job))}</div>`;
    const errorHtml = errors.map(event=>`<p>${esc(describeError(event.text || event.error || '工作失败'))}</p>`).join('');
    if (errorHtml) html += old ? `<details class="event-log old-errors" data-key="errors-${esc(job.id)}"><summary>此前的错误 · ${errors.length} 条</summary><div class="status err">${errorHtml}</div></details>` : `<div class="status err" role="status">${errorHtml}</div>`;
    if (['interrupted','cancelled'].includes(job.status)) html += `<p class="job-note">${job.status==='interrupted'?'工作已中断，未确认完成。':'工作已停止。'}可查看已保留的结果。</p>`;
    const logs = job.events.filter(event=>event.type==='log');
    if (logs.length) html += `<details class="event-log" data-key="logs-${esc(job.id)}"><summary>执行记录 · ${logs.length} 条</summary>${logs.map(event=>`<div class="logline">${esc(event.text)}</div>`).join('')}</details>`;
    const runId = job.runId || job.events.findLast(event=>event.runId)?.runId;
    if (runId) html += `<button class="view-run-link" data-run="${esc(runId)}">查看运行与验收结果 ${icon('arrow')}</button>`;
    if (job.sourceJobId) html += `<p class="job-source">来源工作：${esc(job.sourceJobId)} · 补充后建立的新授权</p>`;
    html += `<button class="secondary-action amend-entry" data-amend="${esc(job.id)}">${icon('plus')}补充 / 纠正</button></section>`;
  }
  if (target.innerHTML !== html) {
    target.innerHTML = html;
    target.querySelectorAll('details').forEach(node=>{node.open=opened.has(node.dataset.key);});
    if (nearBottom) scrollChat();
  }
  $('welcome').hidden = Boolean(legacy.length || jobs.size);
}
async function loadConversation() {
  try {
    const data = await api('/api/conversation');
    if (!Array.isArray(data.jobs) || !Array.isArray(data.legacy)) throw new Error('历史记录格式不完整');
    legacy = list(data.legacy);
    for (const job of list(data.jobs)) mergeJob(job);
    renderConversation(); recovering=false; syncBusy();
    if (pending && !pending.retryRunId && !$('chat-input').value) { $('chat-input').value=pending.message; autoGrow($('chat-input')); showAction('上次提交尚未确认，重试会复用原请求标识。'); }
    await loadJobs();
  } catch (error) { showAction('无法恢复工作记录，请重新连接后再提交。'+describeError(error),true); syncBusy(); }
}
async function loadJobs() {
  if (jobsLoading) return;
  jobsLoading=true; clearTimeout(jobsTimer);
  try {
    const data = await api('/api/jobs');
    if (!Array.isArray(data)) throw new Error('工作记录格式不完整');
    for (const job of data) mergeJob(job);
    await loadControl();
    // 首次恢复失败时不能仅凭空工作列表丢弃历史。
    syncBusy();
  } catch (error) { showAction('暂时无法同步进度；后台工作仍可能在执行。'+describeError(error),true); }
  finally { jobsLoading=false; jobsTimer=setTimeout(loadJobs,activeJob()?2000:5000); }
}
async function submitWork(message, retryRunId) {
  if (recovering || sending || amending || activeJob() || control.paused || learningRestoring) return;
  if (!retryRunId && uploadBlocked()) { showAction('请等待附件上传完成，或移除上传失败的附件后再发送。',true); return; }
  const attachments=retryRunId ? [] : selectedUploadIds();
  sending=true; syncBusy(); showAction('正在提交工作…');
  const same = pending && pending.message===message && pending.retryRunId===retryRunId && JSON.stringify(list(pending.attachments))===JSON.stringify(attachments);
  if (!same) savePending({message,requestId:crypto.randomUUID(),...(retryRunId?{retryRunId}:{attachments})});
  const request = pending;
  try {
    const job = await post(retryRunId ? `/api/run/${encodeURIComponent(retryRunId)}/retry` : '/api/jobs',retryRunId ? {requestId:request.requestId} : {message,requestId:request.requestId,attachments});
    mergeJob(job); savePending(null); showAction('');
    finishUploadRequest(request);
    if (retryRunId) { retryPreview=null; $('retry-dialog').close(); }
  } catch (error) {
    // 确定拒绝的请求无需保留；网络不确定时始终复用原请求标识。
    if (error.status && error.status < 500) savePending(null);
    showAction(describeError(error),true);
    await loadJobs();
  } finally { sending=false; syncBusy(); }
}
async function send(event) {
  event?.preventDefault();
  persistUploadDraft();
  const message = $('chat-input').value.trim() || (selectedUploads.length ? '请检查这些附件并说明内容与可完成的工作' : '');
  if (message) await submitWork(message);
}
async function stopWork() {
  const job = activeJob() || (amending ? jobs.get(amendInFlightJobId) : null);
  if (!job || stopping) return;
  const cancelledAmendId=amending && job.id===amendInFlightJobId ? amendInFlightJobId : null;
  stopping=true; syncBusy(); showAction('正在等待后台停止，已完成的结果会保留。');
  try {
    mergeJob(await post(`/api/jobs/${encodeURIComponent(job.id)}/stop`));
    if (cancelledAmendId && amendDrafts[cancelledAmendId]) {
      // 后端已确认用户停止，旧纠正授权不可复用；再次提交仍须显式确认。
      delete amendDrafts[cancelledAmendId].requestId;
      delete amendDrafts[cancelledAmendId].submittedMessage;
      persistAmendDrafts();
    }
    showAction('工作已停止，结果已保留。');
  }
  catch (error) { showAction('尚未确认停止，请查看最新工作状态。'+describeError(error),true); await loadJobs(); }
  finally { stopping=false; syncBusy(); }
}

function persistAmendDrafts() {
  try { sessionStorage.setItem('agis-amend-drafts',JSON.stringify(amendDrafts)); } catch { /* 当前页仍保留草稿。 */ }
}
function saveAmendDraft() {
  if (!amendJobId) return;
  const previous=amendDrafts[amendJobId] || {};
  amendDrafts[amendJobId]={...previous,message:$('amend-message').value};
  persistAmendDrafts(); syncBusy();
}
function openAmend(id) {
  if (!jobs.has(id) || amending) return;
  amendJobId=id;
  $('amend-goal').textContent=jobs.get(id).displayMessage || jobs.get(id).message || '原目标未记录，请先核对工作记录。';
  $('amend-message').value=amendDrafts[id]?.message || '';
  $('amend-status').textContent='确认前不会发送。补充内容会追加到原工作，原契约保持不变。';
  $('amend-dialog').showModal(); syncBusy(); $('amend-message').focus();
}
async function confirmAmend() {
  saveAmendDraft();
  if ($('amend-confirm').disabled) return;
  const id=amendJobId;
  const message=$('amend-message').value.trim();
  const draft=amendDrafts[id];
  const requestId=draft.submittedMessage===message && draft.requestId ? draft.requestId : crypto.randomUUID();
  amendDrafts[id]={...draft,requestId,submittedMessage:message}; persistAmendDrafts();
  amending=true; amendInFlightJobId=id; syncBusy();
  $('amend-status').textContent='正在追加补充内容并等待旧工作真正停止和清理；随后才建立关联新工作。仍可点击停止取消待发纠正。';
  try {
    const job=await post(`/api/jobs/${encodeURIComponent(id)}/amend`,{requestId,message});
    if (!job?.id || job.sourceJobId!==id) throw new Error('未收到关联新工作的完整记录，请核对工作历史后重试。');
    mergeJob(job);
    // 等待期间仍可编辑下一份草稿，成功只清理本次已确认的文字。
    if (amendDrafts[id]?.message.trim()===message) {
      delete amendDrafts[id]; $('amend-message').value='';
      $('amend-dialog').close(); amendJobId=null;
    } else {
      $('amend-status').textContent='本次补充已建立关联新工作；你后来编辑的草稿已保留，尚未提交。';
    }
    persistAmendDrafts();
    showAction(`已建立关联工作 ${job.id}；新工作继承原目标，验收需重新确认。`);
    await loadJobs();
  } catch(error) {
    $('amend-status').textContent=`尚未确认建立新工作。${describeError(error)} 草稿已保留，重试相同内容会复用请求标识。`;
    await loadJobs();
  } finally { amending=false; amendInFlightJobId=null; syncBusy(); }
}
function closeAmend() {
  saveAmendDraft();
  if (amending) { $('amend-status').textContent='正在等待清理结果；可用“停止工作”取消待发纠正。'; return; }
  $('amend-dialog').close(); amendJobId=null; syncBusy();
}

async function previewArtifacts(id) {
  const version=++artifactListVersion;
  ++artifactVersion; artifactRunId=id; artifactFiles=[];
  $('artifact-list').textContent='正在读取交付物列表…';
  $('artifact-content').replaceChildren(); $('artifact-name').textContent='选择文件以预览';
  if (!$('artifact-dialog').open) $('artifact-dialog').showModal();
  try {
    const files=await api(`/api/run/${encodeURIComponent(id)}/artifacts`);
    if (version!==artifactListVersion) return;
    if (!Array.isArray(files)) throw new Error('交付物列表格式不完整');
    artifactFiles=files;
    $('artifact-list').textContent='';
    $('artifact-list').innerHTML=files.map(file=>`<button class="artifact-file" data-artifact-path="${esc(file.path)}">${icon('file')}<span>${esc(file.path)}</span><small>${esc(file.kind || '文件')}</small></button>`).join('');
    if (!files.length) $('artifact-list').textContent='这次运行没有可预览的交付物。';
  } catch(error) { if(version===artifactListVersion) $('artifact-list').textContent=describeError(error); }
}
async function previewArtifact(path) {
  const version=++artifactVersion;
  const file=artifactFiles.find(item=>item.path===path);
  const target=$('artifact-content'); target.replaceChildren();
  if (!file || !artifactRunId) { target.textContent='请从当前交付物列表中选择文件。'; return; }
  $('artifact-name').textContent=path;
  if (file.available===false || file.kind==='unsupported') { target.textContent=file.reason || '此文件暂不支持预览。'; return; }
  const url=`/api/run/${encodeURIComponent(artifactRunId)}/artifact?path=${encodeURIComponent(path)}`;
  // SVG 和 HTML 始终进入纯文本分支，即使列表误标为 image。
  const inert=/\.(?:svg|html?|xhtml)$/i.test(path) || /svg|html/i.test(file.mime || '');
  if (file.kind==='image' && !inert) {
    const img=document.createElement('img'); img.alt=path;
    img.onload=()=>{if(version===artifactVersion) $('artifact-name').textContent=path;};
    img.onerror=()=>{if(version===artifactVersion) { target.replaceChildren(); target.textContent='图片暂时无法读取，可重新选择文件重试。'; }};
    img.src=url; target.appendChild(img); return;
  }
  target.textContent='正在读取文件…';
  try {
    const data=await api(url);
    if (version!==artifactVersion) return;
    target.replaceChildren();
    const pre=document.createElement('pre');
    pre.textContent=typeof data.content==='string'?data.content:(data.reason || '此文件暂不支持文本预览。');
    target.appendChild(pre);
  } catch(error) { if(version===artifactVersion) { target.replaceChildren(); target.textContent=describeError(error); } }
}
function closeArtifacts() {
  ++artifactListVersion; ++artifactVersion; artifactRunId=null; artifactFiles=[];
  $('artifact-content').replaceChildren(); $('artifact-dialog').close();
}
async function loadRuntimeCompat() {
  $('runtime-compat').textContent='正在读取运行环境兼容信息…';
  try {
    const data=await api('/api/runtime-compat');
    const value=v=>v==null?'未提供':typeof v==='object'?JSON.stringify(v):String(v);
    $('runtime-compat').textContent=`预期：${value(data.expected)}\n检测：${value(data.detected)}\n状态：${value(data.status)}\n原因：${value(data.reason)}`;
  } catch(error) { $('runtime-compat').textContent=`兼容信息暂不可用：${describeError(error)}`; }
}

async function previewRetry(id) {
  if (recovering || sending || activeJob()) { showAction('请先等待当前工作结束或停止工作。'); return; }
  const version=++previewVersion;
  retryPreview=null;
  $('retry-content').textContent='正在读取原目标、范围与验收标准…';
  $('retry-dialog').showModal(); syncBusy();
  try {
    const data = await api(`/api/run/${encodeURIComponent(id)}/retry-preview`);
    if (version!==previewVersion) return;
    retryPreview={...data,runId:id};
    $('retry-content').innerHTML=`<h3>原目标</h3><p class="preserve-text">${esc(data.goal)}</p>${list(data.tasks).map(task=>`<article class="contract-preview"><h3>${esc(task.title || '未完成任务')}</h3><dl><dt>具体目标</dt><dd>${esc(task.goal)}</dd><dt>执行器</dt><dd>${esc(task.adapterId || '未指定')}</dd><dt>允许修改范围</dt><dd>${esc(list(task.allowedPaths).join('\n') || '未提供')}</dd><dt>验收标准</dt><dd>${esc(list(task.acceptance).join('\n') || '未提供')}</dd></dl></article>`).join('') || '<p>没有可继续的任务。</p>'}`;
  } catch (error) { $('retry-content').textContent=describeError(error); }
  finally { syncBusy(); }
}
async function confirmRetry() {
  if (!retryPreview || !list(retryPreview.tasks).length) return;
  await submitWork('按原标准继续未完成任务',retryPreview.runId);
}
async function previewLearning(id) {
  const version=++previewVersion;
  $('learning-content').textContent='正在读取经验文件…'; $('learning-dialog').showModal();
  try {
    const data=await api(`/api/run/${encodeURIComponent(id)}/learning`);
    if (version!==previewVersion) return;
    $('learning-content').innerHTML=list(data.files).length ? data.files.map(file=>`<details class="learning-file"><summary>${esc(file.path)}</summary><pre>${esc(file.content)}</pre></details>`).join('') : '<p>这次运行没有可预览的经验文件。</p>';
  } catch(error) { $('learning-content').textContent=describeError(error); }
}
async function loadControl() {
  try {
    const data=await api('/api/control');
    if (typeof data.paused!=='boolean') throw new Error('接单状态格式不完整');
    control=data; syncBusy();
  } catch(error) { $('control-status').textContent='接单状态读取失败；可重试'; }
}
async function togglePaused() {
  if (controlChanging) return;
  controlChanging=true; syncBusy();
  try {
    control=await api('/api/control',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({paused:!control.paused})});
    showAction(control.paused?'已暂停接单，当前工作继续执行。':'已恢复接单。');
  } catch(error) { showAction(describeError(error),true); await loadControl(); }
  finally { controlChanging=false; syncBusy(); }
}
async function openPolicy() {
  $('policy-dialog').showModal(); $('policy-content').textContent='正在读取运行规则…';
  try {
    const data=await api('/api/policy');
    $('policy-content').innerHTML=`<p>规则版本：${esc(data.version)}</p><p class="preserve-text">${esc(data.rulesText || list(data.rules).join('\n'))}</p>`;
  } catch(error) { $('policy-content').textContent=describeError(error); }
}
function versionSource(version) {
  return version.sourceRunId || version.runId || version.source?.runId || (typeof version.source==='string'?version.source:'') || version.sessionId || '未记录';
}
async function openLearningVersions() {
  $('versions-dialog').showModal(); $('versions-content').textContent='正在读取经验版本…';
  try {
    const data=await api('/api/learning/versions');
    if (!Array.isArray(data)) throw new Error('经验版本格式不完整');
    learningVersions=data;
    $('versions-content').innerHTML=data.length ? data.map(version=>`<article class="learning-version"><h3>${esc(version.id)} <span class="badge">${version.verified===true?'已验证':'候选 · 未验证'}</span></h3><p>来源：${esc(versionSource(version))}</p><p>${esc(version.createdAt ? time(version.createdAt,true) : '时间未记录')}${version.purpose?' · '+esc(version.purpose):''}</p><p>${esc(list(version.changes).map(change=>`${change.type}: ${change.path}`).join('、'))}</p><button class="secondary-action" data-restore-version="${esc(version.id)}" data-restorable="${version.restorable!==false}">${version.restorable===false?'此版本不可恢复':'恢复此版本…'}</button></article>`).join('') : '<p>尚无经验版本记录。</p>';
    syncBusy();
  } catch(error) { $('versions-content').textContent=describeError(error); }
}
function requestLearningRestore(id) {
  if (recovering || sending || activeJob() || learningRestoring) { showAction('活动工作结束或停止后才能恢复经验版本。'); return; }
  const version=learningVersions.find(item=>item.id===id);
  if (!version || version.restorable===false) return;
  restoreCandidate=version;
  $('restore-content').textContent=`将恢复版本 ${version.id}（来源：${versionSource(version)}）。恢复会检查后续文件改动并保存备份；存在冲突时拒绝覆盖。恢复后仍保留该版本的验证状态。`;
  $('restore-dialog').showModal(); syncBusy();
}
async function confirmLearningRestore() {
  if (!restoreCandidate || recovering || sending || activeJob() || learningRestoring) return;
  const version=restoreCandidate;
  learningRestoring=true; syncBusy();
  $('restore-status').textContent='正在核对并恢复…';
  try {
    const data=await post(`/api/learning/versions/${encodeURIComponent(version.id)}/restore`);
    $('restore-dialog').close(); restoreCandidate=null;
    showAction(`经验版本已恢复${data.backupVersionId?'；备份版本：'+data.backupVersionId:''}。候选经验仍需验证。`);
    await openLearningVersions();
  } catch(error) { $('restore-status').textContent=describeError(error); }
  finally { learningRestoring=false; syncBusy(); }
}
function renderHealth(health) {
  if (!health) return;
  $('model-health').innerHTML=[['installation','本地安装'],['connection','连接测试'],['actualCall','实际调用']].map(([key,label])=>{
    const item=health[key] || {};
    const unknown=item.ok==null || item.status==='untested';
    return `<div class="health-row"><strong>${label}</strong><span class="badge ${unknown?'':item.ok?'good':'failed'}">${unknown?'尚未验证':item.ok?'通过':'需处理'}</span><p>${esc(item.error ? describeError(item.error) : item.reason || (unknown?'暂无当前配置的验证记录。':'已记录检查结果。'))}${item.checkedAt?` · ${esc(time(item.checkedAt,true))}`:''}</p></div>`;
  }).join('');
}
async function loadHealth() {
  try { renderHealth(await api('/api/health')); } catch { /* 保留上次证据，不伪造成功。 */ }
}
async function openSettings() {
  setSidebar(false); $('settings-dialog').showModal();
  $('settings-status').textContent='正在读取设置…'; $('settings-save').disabled=true;
  $('settings-key').value=''; $('settings-clear-key').checked=false;
  try {
    const data=await api('/api/settings');
    $('settings-url').value=data.baseUrl || ''; $('settings-model').value=data.model || '';
    $('settings-key').placeholder=data.hasApiKey ? '已保存密钥，留空保留' : '尚未设置密钥';
    $('settings-status').textContent='密钥只在输入新值或勾选清空时更新。';
    $('settings-save').disabled=false;
    await loadHealth();
  } catch(error) { $('settings-status').textContent=describeError(error); }
  await loadRuntimeCompat();
}
async function saveSettings(event) {
  event?.preventDefault(); $('settings-save').disabled=true;
  const patch={baseUrl:$('settings-url').value.trim(),model:$('settings-model').value.trim()};
  if ($('settings-clear-key').checked) patch.apiKey='';
  else if ($('settings-key').value) patch.apiKey=$('settings-key').value;
  try {
    const data=await api('/api/settings',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(patch)});
    $('settings-key').value=''; $('settings-clear-key').checked=false;
    $('settings-key').placeholder=data.hasApiKey?'已保存密钥，留空保留':'尚未设置密钥';
    $('settings-status').textContent='设置已保存。连接测试和实际调用分别记录。'; await loadHealth();
  } catch(error) { $('settings-status').textContent=describeError(error); }
  finally { $('settings-save').disabled=false; }
}
async function checkHealth() {
  $('settings-check').disabled=true; $('settings-status').textContent='正在测试已保存的配置，会产生一次模型调用…';
  try { const result=await post('/api/health/check'); $('settings-status').textContent=result.ok?'连接测试通过。':describeError(result.error || '连接测试失败'); await loadHealth(); }
  catch(error) { $('settings-status').textContent=describeError(error); }
  finally { $('settings-check').disabled=false; }
}

function autoGrow(input) { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight,180) + 'px'; }
function openAgents() { setSidebar(false); $('agents-dialog').showModal(); }

window.addEventListener('DOMContentLoaded',() => {
  restoreUploadDraft();
  renderWorkflow();
  renderAdapters();
  renderHistory();
  const compactLayout = window.matchMedia('(max-width:1050px)');
  const narrowLayout = window.matchMedia('(max-width:760px)');
  const syncLayout = () => {
    setSidebar(false);
    const open = compactLayout.matches ? document.body.classList.contains('detail-open') : !document.body.classList.contains('inspector-hidden');
    $('inspector-toggle').setAttribute('aria-expanded',String(open));
  };
  compactLayout.addEventListener('change',syncLayout);
  narrowLayout.addEventListener('change',syncLayout);
  syncLayout();
  $('composer').addEventListener('submit',send);
  $('chat-input').addEventListener('input',event => { autoGrow(event.target); persistUploadDraft(); });
  $('upload-add').onclick=()=>$('upload-input').click();
  $('upload-input').addEventListener('change',async event=>{ const files=Array.from(event.target.files || []); event.target.value=''; await addUploadFiles(files); });
  $('upload-library').onclick=openUploadLibrary;
  const closeUploads=()=>{++uploadPreviewVersion;++uploadLibraryVersion;$('upload-dialog').close();};
  $('upload-close').onclick=closeUploads;
  $('upload-dialog').addEventListener('cancel',event=>{event.preventDefault();closeUploads();});
  $('composer').addEventListener('dragover',event=>{if(Array.from(event.dataTransfer?.types || []).includes('Files')) {event.preventDefault();$('composer').classList.toggle('upload-dragging',true);}});
  $('composer').addEventListener('dragleave',()=>{$('composer').classList.toggle('upload-dragging',false);});
  $('composer').addEventListener('drop',async event=>{const files=Array.from(event.dataTransfer?.files || []);$('composer').classList.toggle('upload-dragging',false);if(files.length){event.preventDefault();await addUploadFiles(files);}});
  $('composer').addEventListener('paste',async event=>{const files=Array.from(event.clipboardData?.items || []).filter(item=>item.kind==='file' && item.type.startsWith('image/')).map(item=>item.getAsFile()).filter(Boolean);if(files.length){event.preventDefault();await addUploadFiles(files);}});
  $('chat-input').addEventListener('keydown',event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) send(event);
  });
  document.querySelectorAll('[data-view]').forEach(button => button.onclick = () => setView(button.dataset.view));
  document.querySelectorAll('[data-prompt]').forEach(button => button.onclick = () => {
    $('chat-input').value = button.dataset.prompt;
    autoGrow($('chat-input'));
    persistUploadDraft();
    $('chat-input').focus();
  });
  document.addEventListener('click',event => {
    const remove=event.target.closest('[data-upload-remove]');
    if (remove) { removeSelectedUpload(remove.dataset.uploadRemove); return; }
    const upload=event.target.closest('[data-upload-preview]');
    if (upload) { previewUpload(upload.dataset.uploadPreview); return; }
    const select=event.target.closest('[data-upload-select]');
    if (select) { selectSavedUpload(select.dataset.uploadSelect); return; }
    const artifact=event.target.closest('[data-artifact-path]');
    if (artifact) { previewArtifact(artifact.dataset.artifactPath); return; }
    const artifacts=event.target.closest('[data-artifacts]');
    if (artifacts) { previewArtifacts(artifacts.dataset.artifacts); return; }
    const amend=event.target.closest('[data-amend]');
    if (amend) { openAmend(amend.dataset.amend); return; }
    const restore=event.target.closest('[data-restore-version]');
    if (restore) { requestLearningRestore(restore.dataset.restoreVersion); return; }
    const retry = event.target.closest('[data-retry]');
    if (retry) { previewRetry(retry.dataset.retry); return; }
    const learning = event.target.closest('[data-learning]');
    if (learning) { previewLearning(learning.dataset.learning); return; }
    const button = event.target.closest('[data-run]');
    if (button) selectRun(button.dataset.run);
  });
  $('new-task').onclick = () => { setView('workspace'); setInspector(false); $('chat-input').focus(); };
  $('run-search').addEventListener('input',renderRuns);
  $('history-search').addEventListener('input',renderHistory);
  $('search-toggle').onclick = () => {
    $('sidebar-search').hidden = !$('sidebar-search').hidden;
    if (!$('sidebar-search').hidden) $('run-search').focus();
    else { $('run-search').value = ''; renderRuns(); }
  };
  $('agents-nav').onclick = openAgents;
  $('agents-button').onclick = openAgents;
  $('agents-close').onclick = () => $('agents-dialog').close();
  $('agents-dialog').addEventListener('click',event => {
    const rect = $('agents-dialog').getBoundingClientRect();
    if (event.target === $('agents-dialog') && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) $('agents-dialog').close();
  });
  $('menu-toggle').onclick = () => setSidebar(!document.body.classList.contains('sidebar-open'));
  $('sidebar-backdrop').onclick = () => { setSidebar(false); $('menu-toggle').focus(); };
  $('inspector-toggle').onclick = () => {
    const open = window.matchMedia('(max-width:1050px)').matches ? document.body.classList.contains('detail-open') : !document.body.classList.contains('inspector-hidden');
    setInspector(!open);
  };
  $('inspector-close').onclick = () => { setInspector(false); $('inspector-toggle').focus(); };
  $('settings-button').onclick = openSettings;
  $('pause-btn').onclick=togglePaused;
  $('policy-button').onclick=openPolicy;
  $('policy-close').onclick=()=>$('policy-dialog').close();
  $('versions-button').onclick=openLearningVersions;
  $('versions-close').onclick=()=>$('versions-dialog').close();
  $('restore-confirm').onclick=confirmLearningRestore;
  const closeRestore=()=>{if(learningRestoring)return;restoreCandidate=null;$('restore-dialog').close();syncBusy();};
  $('restore-cancel').onclick=closeRestore;
  $('restore-dialog').addEventListener('cancel',event=>{event.preventDefault();closeRestore();});
  $('settings-form').addEventListener('submit',saveSettings);
  $('settings-check').onclick = checkHealth;
  $('settings-close').onclick = () => { $('settings-key').value=''; $('settings-dialog').close(); };
  $('settings-dialog').addEventListener('close',()=>{ $('settings-key').value=''; });
  $('retry-confirm').onclick = confirmRetry;
  const closeRetry = () => { ++previewVersion; retryPreview=null; $('retry-dialog').close(); syncBusy(); };
  $('retry-close').onclick = closeRetry;
  $('retry-cancel').onclick = closeRetry;
  $('retry-dialog').addEventListener('cancel',closeRetry);
  $('learning-close').onclick = () => { ++previewVersion; $('learning-dialog').close(); };
  $('learning-dialog').addEventListener('cancel',()=>{ ++previewVersion; });
  $('stop-btn').onclick = stopWork;
  $('amend-message').addEventListener('input',saveAmendDraft);
  $('amend-confirm').onclick=confirmAmend;
  $('amend-stop').onclick=stopWork;
  $('amend-close').onclick=closeAmend;
  $('amend-cancel').onclick=closeAmend;
  $('amend-dialog').addEventListener('cancel',event=>{event.preventDefault();closeAmend();});
  $('artifact-close').onclick=closeArtifacts;
  $('artifact-dialog').addEventListener('cancel',event=>{event.preventDefault();closeArtifacts();});
  $('reconnect').onclick = () => { loadState(); loadConversation(); };
  document.addEventListener('keydown',event => {
    if (event.key === 'Escape') { setSidebar(false); setInspector(false); }
  });
  document.addEventListener('visibilitychange',() => {
    if (!document.hidden) { loadState(); if(recovering) loadConversation(); else loadJobs(); if (currentId) loadDetail(currentId); }
  });
  syncBusy();
  loadControl();
  loadConversation();
  loadHealth();
  loadState();
});
