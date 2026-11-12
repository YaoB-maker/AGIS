// AGIS 原生前端：仅消费现有 API，视图状态不改变后端任务。
let state = { adapters: [], runs: [], needsAttention: [] };
let attentionExpanded = false;
let dismissedAttention = new Set();
try { const stored=JSON.parse(localStorage.getItem('agis-dismissed-results-v1') || '[]'); if(Array.isArray(stored)) dismissedAttention=new Set(stored.filter(key=>typeof key==='string')); } catch { /* 内存中的关闭状态仍可使用。 */ }
let modelSettings = null;
let modelChanging = false;
let modelSettingsVersion = 0;
let settingsLoading = false;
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
let relayRouting = null;
let relayInventory = null;
let relayChanging = false;
let nativeAnswering = false;
let capabilityView = null;
let capabilityVersion = 0;
let dispatchState = null;
let dispatchLoading = false;
let dispatchSaving = false;
let dispatchSettingsVersion = 0;
let identityCompatible = false;
let identityChecked = false;
let identityFingerprint = null;
let identityCheckPromise = null;
const webProtocolVersion = 1;
const nativeRepliesSent = new Set();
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

function showIdentityNotice(message) {
  const notice=$('connection-notice');
  notice.hidden=false;
  notice.title='';
  notice.querySelector('span').textContent=message;
  const reconnect=$('reconnect');
  reconnect.textContent='刷新页面';
}

function checkServerIdentity() {
  if(identityCheckPromise)return identityCheckPromise;
  identityCheckPromise=(async()=>{
    try {
      const identity=await api('/api/identity');
      const valid=identity?.app==='agis'
        && identity?.protocolVersion===webProtocolVersion
        && typeof identity.appVersion==='string' && Boolean(identity.appVersion)
        && typeof identity.buildId==='string' && Boolean(identity.buildId)
        && typeof identity.startupInstance==='string' && Boolean(identity.startupInstance)
        && typeof identity.workbenchRoot==='string' && Boolean(identity.workbenchRoot);
      if(!valid)throw Object.assign(new Error('服务身份或协议信息不完整'),{code:'identity_incompatible'});
      const fingerprint=`${identity.buildId}|${identity.startupInstance}`;
      if(identityFingerprint && fingerprint!==identityFingerprint)throw Object.assign(new Error('服务器构建或启动实例已变化'),{code:'identity_changed'});
      identityFingerprint=fingerprint;
      identityCompatible=true;
      $('connection-notice').hidden=true;
      $('connection-notice').title='';
      $('reconnect').textContent='重新连接';
      return true;
    }catch(error) {
      identityCompatible=false;
      const message=error?.code==='identity_changed'
        ? '服务器已更新或重启，旧页面与新服务不兼容。请刷新页面后再继续。'
        : error?.code==='identity_incompatible'
          ? '页面与服务器协议不兼容，请刷新页面后再继续。'
          : '暂时无法核验服务身份，请检查连接后刷新页面。';
      showIdentityNotice(message);
      return false;
    }finally {
      identityChecked=true;
      identityCheckPromise=null;
      syncBusy();
    }
  })();
  return identityCheckPromise;
}

async function loadState() {
  if (stateLoading) return;
  clearTimeout(stateTimer);
  stateLoading = true;
  try {
    await checkServerIdentity();
    const response = await fetch('/api/state', { signal: AbortSignal.timeout(70000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data.runs) || !Array.isArray(data.adapters)) throw new Error('状态数据不完整');
    state = { ...data, needsAttention: list(data.needsAttention) };
    if (data.modelHealth) renderHealth(data.modelHealth);
    if (data.mainAgent?.name) $('main-agent-label').textContent = '主控：'+data.mainAgent.name;
    if(identityCompatible)$('connection-notice').hidden = true;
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
  const all=attentionItems();
  const items=all.filter(it=>!dismissedAttention.has(it.key));
  $('attention').hidden=!items.length;
  $('attention-show').hidden=!all.length;
  $('attention-count').textContent=`结果 ${all.length}`;
  $('attention-summary').textContent=`${items.length} 项结果待查看`;
  $('attention-toggle').setAttribute('aria-expanded',String(attentionExpanded));
  $('attention-list').hidden=!attentionExpanded;
  $('attention-list').innerHTML=items.map(it=>`<button class="attention-item" data-run="${esc(it.runId)}"><span><strong>${esc(it.title)}</strong><small>${esc(it.reason || '查看执行结果')}</small></span>${icon('arrow')}</button>`).join('');
}
function attentionItems() {
  const seen=new Set();
  return list(state.needsAttention).flatMap(g=>list(g.items).map(it=>({...it,runId:g.runId,key:JSON.stringify([g.runId,it.taskId || it.base,it.status,it.title,it.reason])}))).filter(it=>{if(seen.has(it.key))return false;seen.add(it.key);return true;});
}
function persistAttention() {
  try { localStorage.setItem('agis-dismissed-results-v1',JSON.stringify([...dismissedAttention])); } catch { /* 不阻塞关闭操作。 */ }
}
function dismissAttention() {
  attentionItems().forEach(it=>dismissedAttention.add(it.key));
  attentionExpanded=false;persistAttention();renderAttention();
  $('attention-show').focus();
}
function reopenAttention() {
  dismissedAttention.clear();attentionExpanded=true;persistAttention();renderAttention();
  $('attention-toggle').focus();
}

function renderAdapters() {
  const quota = { subscription:'订阅', credits:'积分', api:'按量', free:'免费' };
  $('adapters').innerHTML = state.adapters.length ? state.adapters.map(a => `<div class="adapter-row"><span class="adapter-avatar" aria-hidden="true">${esc(String(a.name || a.id || '?').slice(0,1))}</span><div class="adapter-info"><div class="adapter-name">${esc(a.name || a.id)} <span class="badge">${esc(quota[a.quota] || '未分类')}</span></div><div class="adapter-reason">${esc(a.reason || a.installation?.reason || '未提供检查说明')}</div><div class="adapter-routing">${esc(a.id==='hermes'?'模型来源：AGIS 主控设置':a.configuration?.source==='native_cli_unread'?'模型来源：原生 CLI 配置；AGIS 未覆盖，具体型号未验证':'模型来源：执行器自身配置，详见下方记录')}</div><div class="adapter-evidence">${[['installation','本地安装'],['connection','连接测试'],['actualCall','实际调用']].map(([key,label])=>{const evidence=a[key] || {}; const unknown=evidence.ok==null; return `<span class="badge ${unknown?'':evidence.ok?'good':'failed'}" title="${esc(evidence.error || evidence.reason || '')}">${label}：${unknown?'未验证':evidence.ok?'通过':'需处理'}</span>`;}).join('')}</div></div></div>`).join('') : '<div class="empty-detail">尚未收到执行器检查结果。</div>';
  $('adapter-check-time').textContent = state.generatedAt ? `最近读取 ${time(state.generatedAt,true)} · 安装、连接测试与实际调用分别记录` : '尚未收到检查结果';
  $('adapters').innerHTML += state.adapters.map(a=>{
    const config=a.configuration;
    if (!config) return '';
    const value=v=>typeof v==='object'?JSON.stringify(v):v;
    return `<details class="adapter-configuration"><summary>${esc(a.name || a.id)} · 实际配置（只读）</summary><dl>${[['source','来源'],['model','模型'],['endpoint','服务地址'],['capabilities','能力']].map(([key,label])=>`<dt>${label}</dt><dd>${esc(value(config[key]) ?? '未提供')}</dd>`).join('')}</dl></details>`;
  }).join('');
}

function chainStatusLabel(stageId, value) {
  const status=String(value || 'unknown');
  if(stageId==='native_round' && status==='succeeded') return 'Hermes 回合完成';
  if(stageId==='dispatch' && status==='not_recorded') return '未记录 AGIS 派发';
  if(stageId==='agent_execution' && status==='succeeded') return 'Agent 已执行';
  if(stageId==='verification' && status==='pass') return '独立验收通过';
  if(stageId==='adoption' && status==='adopted') return '已采用';
  return {
    succeeded:'成功',
    failed:'失败',
    cancelled:'已停止',
    interrupted:'已中断',
    execution_unknown:'执行状态未知',
    running:'进行中',
    queued:'等待执行',
    waiting_user:'等待回应',
    stopping:'正在停止',
    unavailable:'无法读取',
    not_recorded:'未记录',
    not_verified:'待独立验收',
    pass:'通过',
    completed:'已完成',
    adopted:'已采用',
    ok:'成功',
    pending:'待处理',
    incomplete:'验收不完整',
    unknown:'状态未知',
  }[status] || status;
}

function chainStatusCss(value) {
  const status=String(value || '');
  if(['succeeded','pass','completed','adopted','verified','ok'].includes(status)) return 'good';
  if(['failed','unavailable','execution_unknown'].includes(status)) return 'failed';
  if(['cancelled','interrupted'].includes(status)) return 'bad';
  if(['running','queued','waiting_user','stopping','pending'].includes(status)) return 'running';
  return '';
}

function chainEvidenceRef(ref) {
  if(!ref || typeof ref!=='object') return '<span class="call-chain-muted">未记录证据引用</span>';
  const values=[
    ref.kind ? `类型：${esc(ref.kind)}` : '',
    ref.batchId ? `批次：${esc(ref.batchId)}` : '',
    ref.taskId ? `任务：${esc(ref.taskId)}` : '',
    ref.sha256 ? `SHA-256：${esc(ref.sha256)}` : '',
    Number.isFinite(ref.byteLength) ? `大小：${esc(ref.byteLength)} bytes` : '',
  ].filter(Boolean);
  return values.length ? values.join(' · ') : '<span class="call-chain-muted">证据字段为空</span>';
}

function callChainHTML(chain) {
  if(!chain || typeof chain!=='object' || typeof chain.controllerWorkId!=='string') return '';
  const stages=Object.fromEntries(list(chain.stages).map(stage=>[stage.id,stage]));
  const round=chain.round && typeof chain.round==='object' ? chain.round : {};
  const dispatch=chain.dispatch && typeof chain.dispatch==='object' ? chain.dispatch : {};
  const verification=chain.verification && typeof chain.verification==='object' ? chain.verification : {};
  const adoption=chain.adoption && typeof chain.adoption==='object' ? chain.adoption : {};
  const native=round.native && typeof round.native==='object' ? round.native : {};
  const stageOrder=['native_round','dispatch','agent_execution','verification','adoption'];
  const stageLabels={native_round:'Hermes 回合',dispatch:'派发批次',agent_execution:'Agent 执行',verification:'独立验收',adoption:'成果采用'};
  const stageIcons={native_round:'message',dispatch:'layers',agent_execution:'activity',verification:'shield',adoption:'check'};
  const stageStatus=id=>stages[id]?.status || ({
    native_round:round.status,
    dispatch:dispatch.status,
    agent_execution:list(dispatch.batches).flatMap(batch=>list(batch.tasks).map(task=>task.status))[0],
    verification:verification.status,
    adoption:adoption.status,
  })[id];
  const track=stageOrder.map((id,index)=>{
    const value=stageStatus(id);
    return `<div class="call-chain-stage" data-chain-stage="${esc(id)}"><span class="call-chain-stage-icon">${icon(stageIcons[id])}</span><div><span class="call-chain-stage-name">${esc(stageLabels[id])}</span><strong class="badge ${chainStatusCss(value)}">${esc(chainStatusLabel(id,value))}</strong></div>${index<stageOrder.length-1?'<span class="call-chain-arrow" aria-hidden="true">→</span>':''}</div>`;
  }).join('');
  const mode=round.mode==='legacy_pipeline'?'旧规划执行管线':'原生 Hermes 对话';
  const budget=round.budget && typeof round.budget==='object' ? round.budget : {};
  const cost=budget.cost && typeof budget.cost==='object' ? budget.cost : {};
  const budgetText=budget.kind==='external_unknown'
    ? `外层无总时限 · 费用${cost.status==='unknown'||!cost.status?'未知':esc(chainStatusLabel('',cost.status))}`
    : budget.kind==='bounded'
      ? `AGIS 阶段截止：${esc(budget.deadline || '未记录')} · 费用未知`
      : '预算：未记录';
  const batchCount=Number.isSafeInteger(dispatch.batchCount)&&dispatch.batchCount>=0?dispatch.batchCount:list(dispatch.batches).length;
  const batchesOmitted=Number.isSafeInteger(dispatch.batchesOmitted)&&dispatch.batchesOmitted>=0?dispatch.batchesOmitted:0;
  const truncationText=dispatch.batchesTruncated===true
    ? `<p class="call-chain-truncation" role="status">最近 ${esc(list(dispatch.batches).length)} 批 · 共 ${esc(batchCount)} 批 · 省略 ${esc(batchesOmitted)} 批。较早批次不展开，但仍参与总体状态计算；完整边界见调用链 JSON 证据与限制说明。</p>`
    : '';
  const firstBatchNumber=Math.max(1,batchCount-list(dispatch.batches).length+1);
  const batchHtml=list(dispatch.batches).map((batch,index)=>{
    const taskHtml=list(batch.tasks).map(task=>{
      const invocation=task.invocation && typeof task.invocation==='object' ? task.invocation : {};
      const result=task.result && typeof task.result==='object' ? task.result : null;
  return `<article class="call-chain-task" data-chain-task="${esc(task.id || '')}"><div class="call-chain-task-head"><strong>${esc(task.title || task.role || task.id || '未命名任务')}</strong><span class="badge ${chainStatusCss(task.status)}">${esc(chainStatusLabel('agent_execution',task.status))}</span></div><dl><dt>任务 ID</dt><dd class="call-chain-id">${esc(task.id || '未记录')}</dd><dt>角色 / 执行器</dt><dd>${esc(task.role || '未记录')} · ${esc(task.adapterId || invocation.adapterId || '未记录')}</dd><dt>原生调用 ID</dt><dd class="call-chain-id">${esc(invocation.id || '未记录')}</dd><dt>Agent 会话 ID</dt><dd class="call-chain-id">${esc(invocation.nativeSessionId || '未记录')}</dd><dt>退出证据</dt><dd>${invocation.processExited===true?'进程已退出':invocation.processExited===false?'进程尚未退出':'未记录'} · ${invocation.treeExitConfirmed===true?'进程树退出已确认':'进程树退出未确认'}</dd><dt>成果 manifest</dt><dd class="call-chain-id">${esc(task.manifestHash || '未记录')}</dd><dt>结果回传</dt><dd>${esc(result ? (result.summary || chainStatusLabel('',result.status || 'unknown')) : '结果状态未记录')}</dd></dl><div class="call-chain-evidence-block"><strong>结果证据</strong><p>命令：${esc(list(result?.commands).join('\n') || '未记录')}</p><p>文件：${esc(list(result?.changedFiles).join('\n') || '未记录')}</p><p>结果引用：${chainEvidenceRef(task.resultRef)}</p></div></article>`;
    }).join('');
    return `<details class="call-chain-batch" data-chain-batch="${esc(batch.batchId || '')}"><summary><span>${esc(String(firstBatchNumber+index).padStart(2,'0'))} · 派发批次 ${esc(batch.batchId || '未记录')}</span><span class="badge ${chainStatusCss(batch.status)}">${esc(chainStatusLabel('dispatch',batch.status))}</span></summary><div class="call-chain-batch-body"><dl><dt>验收状态</dt><dd>${esc(chainStatusLabel('verification',batch.verificationStatus))}</dd><dt>事件序列</dt><dd>${esc(batch.eventSequence ?? '未记录')}</dd><dt>结果版本</dt><dd>${esc(batch.resultVersion ?? '未记录')}</dd><dt>批次证据</dt><dd>${list(batch.evidenceRefs).map(chainEvidenceRef).join('<br>') || '未记录'}</dd></dl>${taskHtml || '<p class="call-chain-muted">批次尚未记录执行任务。</p>'}</div></details>`;
  }).join('');
  const dispatchReason=dispatch.reason==='native_tool_dispatch_not_recorded'?'本回合没有记录 AGIS 原生工具派发；普通聊天不会自动生成批次。':dispatch.reason || '';
  const verificationEvidence=chainEvidenceRef(verification.evidenceRef);
  const adoptionEvidence=chainEvidenceRef(adoption.evidenceRef);
  return `<section class="call-chain" aria-label="Hermes 到 Agent 调用链"><div class="call-chain-head"><div><strong>从 Hermes 到成果采用</strong><p>每层状态直接来自结构化记录；上游成功不会自动提升下游状态。</p></div><a class="call-chain-json" href="/api/call-chain/${encodeURIComponent(chain.controllerWorkId)}">查看调用链 JSON 证据</a></div><div class="call-chain-track">${track}</div><div class="call-chain-grid"><article class="call-chain-panel"><h4>${icon('message')}Hermes 回合</h4><dl><dt>运行模式</dt><dd>${esc(mode)}</dd><dt>原生会话 ID</dt><dd class="call-chain-id">${esc(native.sessionId || '未记录')}</dd><dt>模型</dt><dd>${esc(native.model || '沿用 Hermes 配置，型号未记录')}</dd><dt>工作目录</dt><dd class="call-chain-id">${esc(native.cwd || '未记录')}</dd><dt>预算</dt><dd>${budgetText}</dd></dl></article><article class="call-chain-panel"><h4>${icon('layers')}派发与回传</h4>${truncationText}${batchHtml || `<p class="call-chain-muted">${esc(dispatchReason || '没有记录派发批次。')}</p>`}</article><article class="call-chain-panel"><h4>${icon('shield')}独立验收</h4><dl><dt>状态</dt><dd><span class="badge ${chainStatusCss(verification.status)}">${esc(chainStatusLabel('verification',verification.status))}</span></dd><dt>说明</dt><dd>${esc(verification.reason || '没有独立验收记录。')}</dd><dt>manifest</dt><dd class="call-chain-id">${esc(verification.manifestHash || '未记录')}</dd><dt>证据</dt><dd>${verificationEvidence}</dd></dl></article><article class="call-chain-panel"><h4>${icon('check')}成果采用</h4><dl><dt>状态</dt><dd><span class="badge ${chainStatusCss(adoption.status)}">${esc(chainStatusLabel('adoption',adoption.status))}</span></dd><dt>说明</dt><dd>${esc(adoption.reason || '没有采用记录。')}</dd><dt>采用请求</dt><dd class="call-chain-id">${esc(adoption.requestId || '未记录')}</dd><dt>证据</dt><dd>${adoptionEvidence}</dd></dl></article></div><details class="call-chain-evidence" data-key="call-chain-limitations-${esc(chain.controllerWorkId)}"><summary>状态边界与已知限制 · ${esc(list(chain.limitations).length)} 条</summary><ul>${list(chain.limitations).map(item=>`<li>${esc(item)}</li>`).join('') || '<li>未记录限制说明。</li>'}</ul><p>链路版本 ${esc(chain.version || '未记录')} · 序列 ${esc(chain.sequence ?? '未记录')} · 生成时间 ${esc(time(chain.generatedAt,true))}</p></details></section>`;
}

function renderCapabilities(capabilities) {
  capabilityView=capabilities && typeof capabilities==='object' ? capabilities : null;
  const target=$('workspace-capabilities');
  if(!capabilityView || !Array.isArray(capabilityView.modes)) {
    target.innerHTML='<p class="call-chain-muted">能力目录格式不完整，当前不推断可用操作。</p>';
    return;
  }
  const modes=capabilityView.modes.map(mode=>`<article class="capability-mode" data-capability-mode="${esc(mode.id || '')}"><div class="capability-mode-head"><strong>${esc(mode.label || mode.id || '未命名模式')}</strong><span class="badge ${mode.active?'good':mode.available?'':'bad'}">${mode.active?'当前模式':mode.available?'可用':'不可用'}</span></div><ul>${list(mode.operations).map(operation=>`<li class="${operation.available?'':'unavailable'}"><span>${operation.available?'✓':'—'}</span><div><strong>${esc(operation.label || operation.id || '未命名操作')}</strong>${operation.available?'':`<small>原因：${esc(operation.reason || '服务未说明')}</small>`}</div></li>`).join('') || '<li>未记录操作。</li>'}</ul><details><summary>模式限制</summary><ul>${list(mode.limitations).map(item=>`<li>${esc(item)}</li>`).join('')}</ul></details></article>`).join('');
  const readonly=capabilityView.readonly && typeof capabilityView.readonly==='object' ? capabilityView.readonly : {};
  const layers=list(capabilityView.statusLayers).map(layer=>`<li><strong>${esc(layer.label || layer.id)}</strong><span>${esc(layer.meaning || '未记录含义')}</span></li>`).join('');
  target.innerHTML=`<div class="capability-summary"><span>当前模式：<strong>${esc((list(capabilityView.modes).find(mode=>mode.active)||{}).label || capabilityView.activeMode || '未记录')}</strong></span><span>扫描模型调用：${esc(readonly.discovery?.modelCallsOnScan ?? '未记录')}</span><span>巡检自动派发：${readonly.discovery?.autoDispatch===false?'关闭':'未确认'}</span><span>经验自动派发：${readonly.learning?.autoDispatch===false?'关闭':'未确认'}</span></div><div class="capability-modes">${modes}</div><details class="capability-layers"><summary>状态层级与只读边界</summary><ul>${layers}</ul><p>巡检扫描只读取现有记录；提交建议仍需预览和明确确认。经验文件只读，候选经验不等同于已验证方法，恢复需要明确确认。</p></details>`;
}

async function loadCapabilities() {
  const version=++capabilityVersion;
  $('workspace-capabilities').innerHTML='<p class="call-chain-muted">正在读取运行模式与操作范围…</p>';
  try {
    const data=await api('/api/capabilities');
    if(version===capabilityVersion)renderCapabilities(data);
  }catch(error) {
    if(version===capabilityVersion)$('workspace-capabilities').innerHTML=`<p class="call-chain-muted">能力目录暂时无法读取：${esc(describeError(error))}。页面不会推断未知能力。</p>`;
  }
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
  if($('discovery-view'))$('discovery-view').hidden=view!=='discovery';
  if($('projects-view'))$('projects-view').hidden=view!=='projects';
  $('page-label').textContent = view==='projects'?'项目与目标':view === 'discovery'?'待办建议':view === 'history' ? '运行记录' : '对话';
  $('inspector-toggle').hidden = view !== 'workspace';
  document.querySelectorAll('[data-view]').forEach(button => {
    const active = button.dataset.view === view;
    button.classList.toggle('active',active);
    if (active) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  });
  setSidebar(false);
  if (view === 'history') renderHistory();
  if(view==='discovery')window.agisDiscovery?.refresh();
  if(view==='projects')window.agisProjects?.refresh();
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

function relayBaseId(value) {
  return String(value || '').replace(/-relay\d+(?:-r\d+)?$/,'').replace(/-r\d+$/,'');
}

function fundingLabel(value) {
  return {
    credits:'积分',
    subscription:'订阅额度',
    free:'免费额度',
    cash_balance:'现金余额',
    metered:'按量计费',
    unknown:'额度未知',
  }[value] || String(value || '额度未知');
}

function relayRoleLabel(value) {
  return {main:'主控',execute:'执行',verify:'验收',reflect:'复盘'}[value] || String(value || '角色未知');
}

function relayCandidateName(relay) {
  return relay?.adapterId || relay?.modelId || relay?.candidateId || '未记录候选';
}

function relayReason(value) {
  const text=String(value || '');
  if (/balance|余额|insufficient|credit|402/i.test(text)) return '原候选余额或额度不足';
  return text || '未记录原因';
}

function relayEvidenceHTML(routing) {
  const relays=list(routing?.relays);
  if (!relays.length) return '';
  const initialOrder=list(routing?.initial?.config?.fundingOrder);
  const order=initialOrder.length ? initialOrder : ['credits','subscription','free','cash_balance','metered','unknown'];
  return `<section class="relay-evidence" aria-label="Agent 接力证据链"><div class="relay-evidence-head"><strong>Agent 接力 · 积分优先</strong><span>${esc(order.map(fundingLabel).join(' → '))}</span></div><div class="relay-chain">${relays.map((relay,index)=>{
    const from=relay.fromAdapterId || relayCandidateName(relay.from);
    const to=relay.toAdapterId || relayCandidateName(relay.to);
    const fromFunding=relay.fromFunding || relay.from?.funding;
    const toFunding=relay.toFunding || relay.to?.funding;
    const route=[fromFunding,toFunding].filter(Boolean).map(fundingLabel).join(' → ');
    const status=relay.status || (relay.decision==='selected'?'已接力':relay.decision==='stopped'?'已停止':'已记录');
    const excluded=list(relay.excluded).map(item=>`${item.candidateId ? esc(item.candidateId)+'：' : ''}${esc(item.reason || '候选被排除')}`).join('<br>');
    return `<div class="relay-node"><span class="relay-node-icon">${icon(index ? 'arrow':'layers')}</span><div class="relay-node-body"><div class="relay-node-title"><span>${esc(String(index+1).padStart(2,'0'))} · ${esc(relayRoleLabel(relay.role))}</span><span class="badge ${relay.decision==='stopped'?'bad':'good'}">${esc(status)}</span></div><div class="relay-route">${esc(from)} → ${esc(to)}</div><p>${route?esc(route)+' · ':''}${esc(relayReason(relay.reason))}</p>${excluded?`<div class="relay-excluded"><strong>候选排除</strong><br>${excluded}</div>`:''}</div></div>`;
  }).join('')}</div></section>`;
}

function renderDetail(data) {
  const detail = $('detail');
  const sameRun = renderedRun === currentId;
  const expanded = new Set(sameRun ? [...detail.querySelectorAll('details[open]')].map(el => el.dataset.key) : []);
  const scrollTop = sameRun ? detail.scrollTop : 0;
  const meta = data.meta || {};
  const groups = new Map();
  for (const task of list(data.tasks)) {
    const base = relayBaseId(task.id);
    if (!groups.has(base)) groups.set(base,[]);
    groups.get(base).push(task);
  }
  for (const attempts of groups.values()) attempts.sort((a,b) => {
    const relayOrder=(Number(Boolean(a.relayOf))-Number(Boolean(b.relayOf)));
    if(relayOrder)return relayOrder;
    const attempt=(Number(a.attempt)||1)-(Number(b.attempt)||1);
    return attempt || String(a.id).localeCompare(String(b.id));
  });
  const latest = [...groups.values()].map(attempts => attempts[attempts.length-1]);
  const passed = latest.filter(t => taskStatus(t).css === 'good').length;
  const failed = latest.filter(t => ['failed','bad'].includes(taskStatus(t).css)).length;
  const status = runStatus({...meta,badCount:failed});
  let html = `<div class="run-head"><div class="workflow-eyebrow">运行结果</div><h2>${esc(meta.goal || '未命名目标')}</h2><div class="run-caption"><span>${esc(time(meta.startedAt,true))}</span><span>·</span><span>${esc(meta.adapter || '未记录执行器')}</span><span class="badge ${status.css}">${status.label}</span></div></div><div class="summary-bar"><span class="badge">${groups.size} 项任务</span>${passed ? `<span class="badge good">${passed} 项验收通过</span>` : ''}${failed ? `<span class="badge failed">${failed} 项需查看</span>` : ''}</div><div class="run-actions">${meta.finishedAt && latest.some(t=>taskStatus(t).css!=='good') ? `<button class="secondary-action" data-retry="${esc(currentId)}">继续未完成的工作</button>` : ''}<button class="secondary-action" data-learning="${esc(currentId)}">只读经验预览</button></div>`;
  if (['interrupted','cancelled'].includes(meta.status)) html += `<p class="job-note">${meta.status==='interrupted'?'运行已中断':'运行已停止'}，以下仅为已经保留的任务结果。</p>`;
  html += relayEvidenceHTML(data.routing);
  if (!groups.size) html += '<div class="empty-detail">任务数据尚未生成。<br>运行中会自动更新。</div>';
  for (const [base,attempts] of groups) {
    const status = taskStatus(attempts[attempts.length-1]);
    html += `<article class="task"><div class="task-head"><span class="badge ${status.css}">${icon(status.icon)}</span><span class="task-title">${esc(String(attempts[0].title || base).replace(/（改派）$/,''))}</span></div>`;
    for (const task of attempts) {
      const earlier = task !== attempts[attempts.length-1];
      if (earlier) html += `<details class="earlier-attempt" data-key="attempt-${esc(task.id)}"><summary>此前尝试 · 第 ${esc(task.attempt || 1)} 次</summary>`;
      const label = taskStatus(task);
      if (attempts.length > 1) html += `<div class="attempt-label">${task.relayOf?`接力尝试 · 原任务 ${esc(task.relayOf)}`:`第 ${esc(task.attempt || 1)} 次尝试`}</div>`;
      html += `<div class="task-body"><span class="badge ${label.css}">${label.label}</span>`;
      if(task.relayOf) html += `<div class="relay-provenance"><span class="badge good">积分优先接力</span><span class="badge">${esc(relayRoleLabel(task.relayRole))}</span><span class="badge">原候选 ${esc(task.originalAdapterId || '未记录')}</span><span class="badge">新候选 ${esc(task.adapterId || '未记录')}</span></div>`;
      if (task.summary) html += `<p class="task-summary">${esc(task.summary)}</p>`;
      if (task.failure) html += `<div class="failure"><p><strong>卡在：</strong>${esc(task.failure.blockedAt || '未说明')}</p><p><strong>已改：</strong>${esc(task.failure.changed || '未说明')}</p><p><strong>下次：</strong>${esc(task.failure.nextApproach || '未说明')}</p></div>`;
      if (task.verify) html += `<div class="verdict ${task.verify.verdict === 'pass' ? 'pass' : 'fail'}"><b>${task.verify.verdict === 'pass' ? task.verify.independenceBasis === 'provider_only' ? 'Provider 级独立验收通过' : '独立验收通过' : '独立验收未通过'}</b>${esc(task.verify.reason || '未提供验收说明')}${task.verify.independenceBasis === 'provider_only' ? '<small>账户身份未验证；本次按用户允许的宽松独立性规则验收。</small>' : ''}</div>`;
      html += `<details class="evidence" data-key="${esc(task.id)}"><summary>查看改动与执行证据</summary><dl><dt>任务</dt><dd>${esc(task.id)}</dd><dt>目标</dt><dd>${esc(task.goal || '未记录')}</dd><dt>修改范围</dt><dd>${esc(list(task.allowedPaths).join('\n') || '未记录')}</dd><dt>验收标准</dt><dd>${esc(list(task.acceptance).join('\n') || '未记录')}</dd><dt>执行器</dt><dd>${esc(task.adapterId || '未记录')}</dd><dt>耗时</dt><dd>${typeof task.durationMs === 'number' ? esc((task.durationMs/1000).toFixed(1)) + ' 秒' : '未记录'}</dd><dt>文件</dt><dd>${esc(list(task.changedFiles).join('\n') || '未报告改动')}</dd><dt>命令</dt><dd>${esc(list(task.commands).join('\n') || '未报告命令')}</dd>${task.notes ? `<dt>备注</dt><dd>${esc(task.notes)}</dd>` : ''}</dl></details></div>`;
      if (earlier) html += '</details>';
    }
    html += '</article>';
  }
  if (data.learning) {
    const learning = data.learning;
    const label = learningLabel(learning);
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
const jobLabel = job => {
  if(job?.status==='succeeded' && job.callChain?.round?.mode==='native_chat')return 'Hermes 回合完成';
  return ({succeeded:'已完成',failed:'需要处理',cancelled:'已停止',interrupted:'已中断'})[job?.status] || ({planning:'正在理解目标',executing:'正在执行',waiting_user:'等待你的回应',verifying:'正在验收',reflecting:'正在整理经验'})[job?.phase] || '处理中';
};
function learningLabel(learning={}) {
  if(learning.saved)return '复盘完成 · 已记录候选经验';
  return {queued:'等待后台复盘',running:'后台复盘中',succeeded:'复盘完成 · 未新增方法',reviewed:'复盘完成 · 未新增方法',skipped:'已跳过复盘',cancelled:'复盘已取消',interrupted:'复盘已中断',failed:'复盘失败'}[learning.status] || '复盘状态未验证';
}
function planningLabel(progress={}) {
  const label={preparing_context:'准备主控上下文',starting_agent:'启动 Hermes 运行环境',waiting_model:'等待主控模型答复',tool_activity:'主控发生工具调用',planned:'主控已返回决策',planning_failed:'本次规划未完成'}[progress.stage] || '正在规划';
  const seconds=Math.max(0,Math.floor(Number(progress.elapsedMs || 0)/1000));
  return `${label} · 已等待 ${seconds} 秒${progress.lastTool?' · 最近工具：'+progress.lastTool:''}`;
}

function showAction(text, error = false) {
  $('action-notice').hidden = !text;
  $('action-notice').textContent = text || '';
  $('action-notice').classList.toggle('err',error);
}
function describeError(error) {
  const message = String(error?.message || error || '请求失败');
  if (/model.*(?:not available|not found|does not exist)|model_not_found/i.test(message)) return '当前模型名称或分组不可用，请在设置中填写中转站支持的准确模型 ID。原始错误：' + message;
  if (/\b402\b|insufficient[ _-]*(?:balance|quota|credits?|funds)|quota[ _-]*exceeded|usage[ _-]*limit|out of (?:credits|quota)|余额不足|额度(?:不足|耗尽|用完)/i.test(message)) return '余额不足或额度已用完，请检查模型账户后再试。' + (/[\u4e00-\u9fff]/.test(message) ? ' ' + message : '');
  if (/401|403|unauthorized|forbidden/i.test(message)) return '模型服务拒绝访问，请在设置中检查密钥和服务地址。';
  if (/[\u4e00-\u9fff]/.test(message)) return message;
  if (/timeout|aborted|fetch|network/i.test(message)) return '网络请求未完成，请检查连接后重试。';
  return message;
}
async function api(url, options = {}) {
  const response = await (window.agisFetch || fetch)(url,{signal:AbortSignal.timeout(70000),...options});
  const data = await response.json();
  if (!response.ok) { const error = new Error(data.error || data.message || `请求失败（状态码 ${response.status}）`); error.status = response.status; throw error; }
  return data;
}
const post = (url,body={}) => api(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function savePending(value) {
  pending = value;
  try { if (value) sessionStorage.setItem('agis-pending',JSON.stringify(value)); else sessionStorage.removeItem('agis-pending'); } catch { /* 内存保留请求标识。 */ }
}
function pendingNativeQuestion(job=activeJob()) {
  if(!job)return null;
  const settled=new Set(job.events.filter(e=>e.type==='native_settled').map(e=>e.promptId));
  return job.events.find(e=>e.type==='native_request'&&!settled.has(e.promptId)&&!nativeRepliesSent.has(job.id+':'+e.promptId)) || null;
}
async function answerNativeQuestion(jobId,promptId,answer,{inputId}={}){
  if(nativeAnswering||stopping)return false;
  if(!identityCompatible){showAction('页面与服务协议不兼容，请刷新页面后再回答。',true);return false;}
  const job=jobs.get(jobId);
  if(!job||terminal(job)||!job.events.some(e=>e.type==='native_request'&&e.promptId===promptId)){showAction('该问题已结束，请查看最新状态。',true);return false;}
  nativeAnswering=true;syncBusy();showAction('正在把回答发送给 Hermes…');
  try{
    await post('/api/jobs/'+encodeURIComponent(jobId)+'/respond',{promptId,answer});
    nativeRepliesSent.add(jobId+':'+promptId);
    if(inputId){const input=$(inputId);if(input&&input.value.trim()===answer){input.value='';autoGrow(input);}}
    persistUploadDraft();showAction('回答已发送，Hermes 将继续当前任务。');
    await loadJobs();return true;
  }catch(error){showAction('回答尚未确认，文字已保留。'+describeError(error),true);return false;}
  finally{nativeAnswering=false;syncBusy();}
}
function syncBusy() {
  const active = activeJob();
  const question=pendingNativeQuestion(active);
  const replying=question?.kind==='clarify';
  const busy = !identityCompatible || recovering || sending || amending || modelChanging || Boolean(active);
  for(const id of ['chat-workspace-open','chat-workspace-current','chat-workspace-browse','chat-workspace-apply','chat-workspace-default'])$(id).disabled=busy||chatWorkspaceLoading;
  $('chat-input').disabled=false;$('chat-input').readOnly=false;
  $('send-btn').disabled = !identityCompatible || recovering || sending || nativeAnswering || stopping || amending || modelChanging || chatWorkspaceLoading || learningRestoring || (active?!replying:control.paused || uploadBlocked());
  $('upload-add').disabled = sending;
  $('upload-input').disabled = sending;
  const sendLabel = recovering ? '恢复记录中' : nativeAnswering?'正在回答…':replying?'回答 Hermes':busy ? '协作中' : pending ? '重试本次请求' : '发送消息';
  $('chat-input').placeholder=replying?'直接在这里回答 Hermes…':active?'任务运行中，可以先输入并保留草稿…':'发消息，或描述一个目标…';
  $('send-btn').querySelector('span').textContent = sendLabel;
  $('send-btn').setAttribute('aria-label',sendLabel);
  $('send-btn').title=sendLabel;
  $('settings-save').disabled = busy || learningRestoring || settingsLoading;
  $('dispatch-save').disabled = busy || dispatchLoading || dispatchSaving || !dispatchState || dispatchState.readOnly;
  document.querySelectorAll('[data-model-profile]').forEach(button=>{button.disabled=busy || learningRestoring;});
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
  $('composer-hint').textContent = !identityCompatible?(identityChecked?'页面与服务不兼容，请刷新页面后再继续':'正在核验服务身份…'):replying?'Hermes 正在等待回答 · Enter 回答 · Shift + Enter 换行':question?.kind==='approval'?'请使用上方权限按钮选择；输入文字保留为草稿':active ? `${jobLabel(active)} · 可以输入草稿，提问后在此回答 · 可停止工作` : recovering ? '正在核对历史和进行中的工作' : control.paused ? '已暂停接单，点击“恢复接单”后可提交新目标' : 'Enter 发送 · Shift + Enter 换行';
  const draft=$('amend-message').value.trim();
  $('amend-confirm').disabled = recovering || sending || amending || modelChanging || stopping || control.paused || learningRestoring || !amendJobId || !draft || $('amend-message').value.length>30000;
  $('amend-confirm').textContent=amending?'正在等待旧工作清理…':'确认补充并建立新工作';
  $('amend-stop').hidden=!(active || amending);
  $('amend-stop').disabled=stopping;
  $('amend-stop').textContent=stopping?'正在停止…':'停止工作 / 取消待发纠正';
  $('amend-count').textContent=`${$('amend-message').value.length} / 30000${control.paused?' · 已暂停接单，暂不能提交':''}`;
}
function mergeCallChain(previous,incoming,workId) {
  if(!incoming || typeof incoming!=='object' || Array.isArray(incoming) || incoming.controllerWorkId!==String(workId)) return previous;
  if(previous && typeof previous==='object' && previous.controllerWorkId===incoming.controllerWorkId) {
    const previousSequence=Number.isFinite(Number(previous.sequence)) ? Number(previous.sequence) : -1;
    const incomingSequence=Number.isFinite(Number(incoming.sequence)) ? Number(incoming.sequence) : -1;
    if(incomingSequence<previousSequence) return previous;
  }
  return incoming;
}
function mergeJob(incoming) {
  if (!incoming || !incoming.id) return;
  const previous = jobs.get(incoming.id);
  const events = new Map(list(previous?.events).map(event=>[event.eventId,event]));
  for (const event of list(incoming.events)) events.set(event.eventId,event);
  const callChain=mergeCallChain(previous?.callChain,incoming.callChain,incoming.id);
  const job = {...previous,...incoming,events:[...events.values()].sort((a,b)=>Number(a.eventId)-Number(b.eventId))};
  if(callChain)job.callChain=callChain;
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
  mergeJob({...job,events:[event],...(event.runId ? {runId:event.runId} : {}),...(event.type==='learning'?{learning:event}:{}),...(event.type==='progress'?{progress:event}:{}),...(event.type==='phase'?{phase:event.phase,needsUser:event.needsUser,reason:event.reason}:{})});
  if (event.type==='agent') $('main-agent-label').textContent = '主控：' + String(event.name || event.id || '主控');
  if (event.type==='native_session' && event.model) $('model-current').textContent=event.model+' · Hermes';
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
    if(job.callChain)html+=callChainHTML(job.callChain);
    if (list(job.attachments).length) html+=`<div class="job-uploads" aria-label="本次工作附件">${job.attachments.map(item=>`<button type="button" class="secondary-action" data-upload-preview="${esc(item.id)}">${icon('file')}${esc(item.name)} · 只读预览</button>`).join('')}</div>`;
    if (job.needsUser === true) html += `<p class="job-note needs-user">需要你处理${job.reason ? '：'+esc(job.reason) : ''}</p>`;
    else if (job.reason) html += `<p class="job-note">${esc(job.reason)}</p>`;
    if (job.policy || job.deadline) html += `<details class="event-log" data-key="policy-${esc(job.id)}"><summary>本次工作规则与期限</summary><p>规则版本：${esc(job.policy?.version || '未记录')} · 阶段：${esc(job.phase || '未记录')}</p>${job.deadline?`<p>截止时间：${esc(time(job.deadline,true))}</p>`:''}<pre class="preserve-text">${esc(job.policy?.rulesText || '')}</pre></details>`;
    for (const event of job.events) {
      if(event.type==='native_session')html+=`<p class="job-note">原生 Hermes · ${esc(event.model || '沿用配置')} · ${esc(event.cwd || '')}。回合结束状态不等同于 AGIS 独立验收通过。</p>`;
      if (['reply','done'].includes(event.type)) html += `<div class="msg assistant"><div class="assistant-label">主控答复</div><div class="bubble">${esc(event.text)}</div></div>`;
      if (event.type==='plan') html += `<div class="plan-card"><div class="plan-head">已拆解为 ${list(event.tasks).length} 项任务</div>${list(event.tasks).map((task,i)=>`<div class="plan-item"><span class="plan-number">${i+1}</span><span>${esc(task.title || task.goal)}</span></div>`).join('')}</div>`;
    }
    const settled=new Set(job.events.filter(e=>e.type==='native_settled').map(e=>e.promptId));
    if(!terminal(job)){
      const streamed=job.events.filter(e=>e.type==='native_delta').map(e=>e.text||'').join('');
      if(streamed)html+=`<div class="msg assistant"><div class="assistant-label">Hermes 实时答复</div><div class="bubble">${esc(streamed)}</div></div>`;
      for(const request of job.events.filter(e=>e.type==='native_request'&&!settled.has(e.promptId))){
        const key='native-answer-'+job.id+'-'+request.eventId;
        html+=`<div class="plan-card"><div class="plan-head">${request.kind==='approval'?'Hermes 权限请求':'Hermes 需要澄清'}</div><p>${esc(request.text)}</p>${request.kind==='approval'?list(request.choices).map(choice=>`<button class="secondary-action" data-native-job="${esc(job.id)}" data-native-prompt="${esc(request.promptId)}" data-native-answer="${esc(choice)}">${esc(({once:'仅允许这一次',deny:'拒绝',session:'本会话允许',always:'始终允许'})[choice] || choice)}</button>`).join(''):`<textarea id="${esc(key)}" aria-label="回复 Hermes"></textarea><button class="secondary-action" data-native-job="${esc(job.id)}" data-native-prompt="${esc(request.promptId)}" data-native-input="${esc(key)}">发送回答</button>`}</div>`;
      }
    }
    if (!terminal(job)) {
      const seconds=Math.max(0,Math.floor((Date.now()-Date.parse(job.startedAt || new Date().toISOString()))/1000));
      const activity=job.events.findLast(event=>['log','status','progress','phase'].includes(event.type));
      const recent=activity?.text || (activity?.type==='progress'?planningLabel(activity):jobLabel(job));
      html += `<div class="status busy" role="status">${esc(job.phase==='waiting_user'?jobLabel(job):job.phase==='planning' && job.progress ? planningLabel(job.progress) : lastStatus?.text || jobLabel(job))} · 已运行 ${seconds} 秒</div><p class="job-note">最近活动：${esc(recent)}${activity?.time?' · '+esc(time(activity.time,true)):''}<br>${job.phase==='waiting_user'?'澄清问题可直接在下方主输入框回答；权限请求请使用问题卡上的按钮。':'等待新的进度事件；计时仅表示等待时长，不能确认模型正在计算。'}</p>`;
    }
    if(job.learning) html+=`<div class="learning-status" role="status"><strong>${esc(learningLabel(job.learning))}</strong><span>${esc(job.learning.error || (job.learning.status==='skipped'?'此任务无需额外模型复盘。':'复盘状态不改变业务交付与验收结论。'))}</span>${['queued','running'].includes(job.learning.status)?`<button type="button" data-stop-learning="${esc(job.id)}">停止复盘</button>`:''}</div>`;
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
    const focused=target.contains?.(document.activeElement)&&document.activeElement?.tagName==='TEXTAREA'?{id:document.activeElement.id,start:document.activeElement.selectionStart,end:document.activeElement.selectionEnd}:null;
    const drafts=[...target.querySelectorAll('textarea')].map(el=>[el.id,el.value]);
    target.innerHTML = html;
    for(const [id,value]of drafts){const el=$(id);if(el)el.value=value;}
    if(focused){const el=$(focused.id);if(el){el.focus({preventScroll:true});el.setSelectionRange(focused.start,focused.end);}}
    target.querySelectorAll('details').forEach(node=>{node.open=opened.has(node.dataset.key);});
    if (nearBottom&&!focused) scrollChat();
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
  if(!identityCompatible){showAction('页面与服务协议不兼容，请刷新页面后再提交。',true);return;}
  if (recovering || sending || amending || modelChanging || chatWorkspaceLoading || activeJob() || control.paused || learningRestoring) return;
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
  if(!message)return;
  if(!identityCompatible){showAction('页面与服务协议不兼容，请刷新页面后再继续。输入内容已保留为草稿。',true);return;}
  const active=activeJob();
  if(active){
    const question=pendingNativeQuestion(active);
    if(question?.kind==='clarify'){await answerNativeQuestion(active.id,question.promptId,message,{inputId:'chat-input'});return;}
    showAction(question?.kind==='approval'?'请使用上方权限按钮选择。输入文字已保留为草稿。':'草稿已保留，当前任务继续运行；Hermes 提问时可直接在这里回答。');return;
  }
  await submitWork(message);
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
  if(modelChanging)return;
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

async function stopLearning(id) {
  try { const job=await post(`/api/jobs/${encodeURIComponent(id)}/stop`);mergeJob(job);showAction('复盘已停止，业务交付与验收记录保留。'); }
  catch(error) { showAction(describeError(error),true); }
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
    if (!files.length) {
      $('artifact-list').textContent='这次运行没有可预览的交付物，正在读取原因…';
      try {
        const availability=await api(`/api/run/${encodeURIComponent(id)}/artifact-status`);
        if(version!==artifactListVersion)return;
        $('artifact-list').textContent=availability.reason || '没有可预览文件；尚无完整的主机可用性说明。';
        $('artifact-name').textContent='交付物可用性';
        $('artifact-content').textContent=availability.reason || '请查看该运行的执行与验收记录。';
      } catch { if(version===artifactListVersion) $('artifact-list').textContent='没有可预览文件，暂时无法读取原因；请查看执行与验收记录。'; }
    }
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
  const actual=health.actualCall || {}, connection=health.connection || {};
  const summary=actual.ok===true ? '实际对话已成功' : actual.ok===false ? '最近实际调用失败' : connection.ok===true ? '快速测试通过，实际对话尚未验证' : '实际对话尚未验证';
  const tested=connection.ok===true ? '快速测试通过' : connection.ok===false ? describeError(connection.error || '快速测试未通过') : '快速测试尚未验证';
  $('model-connection-summary').textContent=summary;
  $('settings-connection-summary').innerHTML=`<strong>${esc(summary)}</strong><span>${actual.checkedAt?'实际调用记录：'+esc(time(actual.checkedAt,true)):'当前模型配置的记录'}${actual.ok===false && actual.error?' · '+esc(describeError(actual.error)):''}</span><small>${esc(tested)}${connection.checkedAt?' · '+esc(time(connection.checkedAt,true)):''}</small>`;
  $('settings-connection-summary').classList.toggle('verified',actual.ok===true);
  $('model-health').innerHTML=[['installation','本地安装'],['connection','连接测试'],['actualCall','实际调用']].map(([key,label])=>{
    const item=health[key] || {};
    const unknown=item.ok==null || item.status==='untested';
    return `<div class="health-row"><strong>${label}</strong><span class="badge ${unknown?'':item.ok?'good':'failed'}">${unknown?'尚未验证':item.ok?'通过':'需处理'}</span><p>${esc(item.error ? describeError(item.error) : item.reason || (unknown?'暂无当前配置的验证记录。':'已记录检查结果。'))}${item.checkedAt?` · ${esc(time(item.checkedAt,true))}`:''}</p></div>`;
  }).join('');
}
async function loadHealth() {
  if(modelSettings?.nativeHermes)return;
  try { renderHealth(await api('/api/health')); } catch { /* 保留上次证据，不伪造成功。 */ }
}
let chatWorkspace=null,chatWorkspaceLoading=false;
function renderChatWorkspace(data){
  chatWorkspace=data;
  const label=data.selectedPath || 'Hermes 默认目录';
  $('chat-workspace-current').textContent=label+' ▾';$('chat-workspace-current').title=label;
  $('chat-workspace-recent').innerHTML=list(data.recent).map(root=>`<button class="secondary-action" type="button" data-chat-workspace="${esc(root)}">${esc(root)}</button>`).join('') || '<p>还没有选过工作区。</p>';
  $('chat-workspace-state').textContent=data.selectedPath?'':'沿用 Hermes 的默认工作目录';
}
async function loadChatWorkspace(){
  try{renderChatWorkspace(await api('/api/chat-workspace'));}catch(error){$('chat-workspace-state').textContent='工作区暂不可读';}
}
async function changeChatWorkspace(root,{pick=false}={}){
  if(activeJob()||sending){showAction('请先停止当前任务再切换工作区。',true);return;}
  if(chatWorkspaceLoading)return;
  chatWorkspaceLoading=true;syncBusy();$('chat-workspace-error').textContent='';
  showAction('');
  $('chat-workspace-state').textContent=pick?'请在文件夹选择窗口中选择…':'正在切换…';
  try{
    const data=pick?await api('/api/chat-workspace/pick',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(300000)}):await post('/api/chat-workspace',{path:root});
    renderChatWorkspace(data);
    if(!data.cancelled){$('chat-workspace-dialog').close();showAction('工作区已切换为：'+(data.selectedPath || 'Hermes 默认目录')+'。下一条消息使用该工作区。');}
    else showAction('已取消选择，保留当前工作区。');
  }catch(error){$('chat-workspace-error').textContent=describeError(error);showAction(describeError(error),true);await loadChatWorkspace();}
  finally{chatWorkspaceLoading=false;syncBusy();}
}
function setDispatchDisabled(disabled) {
  $('dispatch-paths').disabled = disabled;
  $('dispatch-max-calls').disabled = disabled;
  document.querySelectorAll('#dispatch-adapters input').forEach(input=>{input.disabled = disabled;});
}
function renderDispatchSettings(data) {
  dispatchState = data;
  const readOnly = data.readOnly === true;
  $('dispatch-workspace').textContent = data.workspace || '尚未选择';
  $('dispatch-workspace').title = data.workspace || '';
  $('dispatch-revision').textContent = `第 ${data.revision} 版 · 当前上限 ${data.maxCalls}/${data.maxCallsLimit} 次调用`;
  const selected = new Set(list(data.allowedAdapters));
  $('dispatch-adapters').innerHTML = list(data.availableAdapters).length ? list(data.availableAdapters).map(id=>`<label class="dispatch-agent-option"><input type="checkbox" value="${esc(id)}" ${selected.has(id)?'checked':''}>${esc(id)}</label>`).join('') : '<p class="dialog-description">当前没有可用的原生派发 Agent。</p>';
  $('dispatch-paths').value = list(data.allowedPaths).join('\n');
  $('dispatch-max-calls').value = data.maxCalls;
  $('dispatch-max-calls').max = data.maxCallsLimit;
  setDispatchDisabled(readOnly);
  $('dispatch-status').classList.toggle('err',false);
  $('dispatch-status').textContent = readOnly ? '外部策略已设为只读；这些派发授权不能在此修改。' : `已读取第 ${data.revision} 版，可保存当前工作区的派发授权。`;
  syncBusy();
}
function resetDispatchForm() {
  dispatchState = null;
  $('dispatch-workspace').textContent = '尚未选择';
  $('dispatch-workspace').removeAttribute('title');
  $('dispatch-revision').textContent = '尚未读取';
  $('dispatch-adapters').innerHTML = '<p class="dialog-description">尚未读取可用 Agent。</p>';
  $('dispatch-paths').value = '';
  $('dispatch-max-calls').value = '';
  $('dispatch-max-calls').max = '';
  setDispatchDisabled(true);
}
function setDispatchError(message) {
  dispatchState = null;
  $('dispatch-status').classList.toggle('err',true);
  $('dispatch-status').textContent = message;
}
async function openDispatch() {
  $('model-menu').open = false;
  $('workspace-menu').open = false;
  setSidebar(false);
  $('dispatch-dialog').showModal();
  $('dispatch-close').focus({preventScroll:true});
  if (dispatchLoading || dispatchSaving) return;
  if (!chatWorkspace?.selectedPath) {
    resetDispatchForm();
    setDispatchError('尚未选择项目工作区，请从工作区选择器选择后再读取派发设置。');
    return;
  }
  const version = ++dispatchSettingsVersion;
  dispatchLoading = true;
  $('dispatch-status').classList.toggle('err',false);
  $('dispatch-status').textContent = '正在读取派发设置…';
  try {
    const data = await api('/api/dispatch-settings');
    if (version === dispatchSettingsVersion) renderDispatchSettings(data);
  } catch(error) {
    if (version !== dispatchSettingsVersion) return;
    resetDispatchForm();
    setDispatchError(describeError(error));
  } finally {
    dispatchLoading = false;
    syncBusy();
  }
}
async function saveDispatch(event) {
  event?.preventDefault();
  if (!dispatchState || dispatchState.readOnly || dispatchLoading || dispatchSaving) return;
  const allowedAdapters = [...document.querySelectorAll('#dispatch-adapters input:checked')].map(input=>input.value);
  const allowedPaths = $('dispatch-paths').value.split(/\r?\n/).map(item=>item.trim()).filter(Boolean);
  const maxCalls = Number($('dispatch-max-calls').value);
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > dispatchState.maxCallsLimit) {
    setDispatchError(`调用上限必须是 1-${dispatchState.maxCallsLimit} 之间的整数。`);
    return;
  }
  const version = ++dispatchSettingsVersion;
  dispatchSaving = true;
  $('dispatch-status').classList.toggle('err',false);
  $('dispatch-status').textContent = '正在保存派发设置…';
  try {
    const data = await api('/api/dispatch-settings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      workspace:dispatchState.workspace,
      revision:dispatchState.revision,
      allowedAdapters,
      allowedPaths,
      maxCalls,
    })});
    if (version !== dispatchSettingsVersion) return;
    renderDispatchSettings(data);
    $('dispatch-status').textContent = `已保存第 ${data.revision} 版；后续工作开始时使用这份授权。`;
  } catch(error) {
    if (version !== dispatchSettingsVersion) return;
    setDispatchError(describeError(error));
  } finally {
    dispatchSaving = false;
    syncBusy();
  }
}
function modelBusy() { return recovering || sending || amending || modelChanging || learningRestoring || Boolean(activeJob()); }
function renderModelSettings(data) {
  modelSettings=data;
  if(data.nativeHermes){
    $('model-current').textContent=(data.model || '沿用 Hermes')+' · 原生';
    $('model-options').innerHTML='<p class="menu-empty">模型、工具和权限沿用 Hermes。请在 Hermes 中调整。</p>';
    $('settings-form').hidden=true;
    $('settings-connection-summary').textContent='已接入原生 Hermes Gateway，模型、工具和权限由 Hermes 管理。';
    return;
  }
  $('settings-form').hidden=false;
  $('model-current').textContent=data.model || '选择模型';
  const profiles=list(data.profiles);
  $('model-options').innerHTML=profiles.length ? profiles.map(profile=>{
    const selected=profile.model===data.model && profile.baseUrl===data.baseUrl;
    let host=profile.baseUrl;try{host=new URL(profile.baseUrl).host;}catch { /* 显示原始文本，并转义。 */ }
    return `<button type="button" class="model-option" data-model-profile="${esc(profile.id)}" aria-pressed="${selected}" ${modelBusy()?'disabled':''}><span><strong>${esc(profile.model)}</strong><small>${esc(host)}</small></span>${selected?icon('check'):''}</button>`;
  }).join('') : '<p class="menu-empty">在管理模型中保存配置后，即可在这里切换。</p>';
}
async function loadModelSettings() {
  if(modelChanging)return;
  const version=++modelSettingsVersion;
  try {
    const data=await api('/api/settings');
    if(version===modelSettingsVersion && !modelChanging)renderModelSettings(data);
  } catch { if(version===modelSettingsVersion && !modelSettings) $('model-current').textContent='配置暂不可读'; }
}
async function selectModel(id) {
  if(modelBusy()) { showAction('请等待当前工作结束或停止后再切换模型。');return; }
  ++modelSettingsVersion;modelChanging=true;syncBusy();
  try {
    const data=await post('/api/settings/select',{id});
    renderModelSettings(data);$('model-menu').open=false;
    showAction(`已切换为 ${data.model}，用于后续工作。`);
    await loadHealth();
  } catch(error) { showAction(describeError(error),true); }
  finally { modelChanging=false;syncBusy(); }
}

function relayHealthLabel(value) {
  return {ready:'可用',exhausted:'额度耗尽',cooldown:'冷却中',offline:'离线',auth_failed:'认证失败',unknown:'状态未知'}[value] || String(value || '状态未知');
}

function relayCandidateHTML(candidate) {
  const remainingKnown=candidate.remaining!=null&&candidate.remaining!==''&&Number.isFinite(Number(candidate.remaining));
  const percentKnown=candidate.usedPercent!=null&&candidate.usedPercent!==''&&Number.isFinite(Number(candidate.usedPercent));
  const amountKnown=remainingKnown||percentKnown;
  const amount=amountKnown
    ? remainingKnown
      ? `${Number(candidate.remaining)}${candidate.unit?` ${candidate.unit}`:''}`
      : `已用 ${Number(candidate.usedPercent)}%`
    : '未知';
  return `<div class="relay-candidate"><div class="relay-candidate-main"><strong>${esc(candidate.modelId || candidate.adapterId || candidate.candidateId)}</strong><small>${esc(candidate.adapterId || '候选来源未记录')} · ${esc(relayHealthLabel(candidate.health))}</small></div><div class="relay-tags"><span class="badge ${candidate.funding==='credits'?'good':''}">${esc(fundingLabel(candidate.funding))}</span><span class="badge">${amountKnown?'余额已知':'余额未知'}${amountKnown?` · ${esc(amount)}`:''}</span><span class="badge ${candidate.identityVerified?'good':''}">${candidate.identityVerified?'身份已验证':'身份未验证'}</span></div></div>`;
}

function renderAgentRelay() {
  if (!relayRouting?.config) return;
  const config=relayRouting.config;
  $('relay-enabled').checked=config.enabled===true;
  $('relay-enabled').disabled=relayChanging;
  const order=list(relayRouting.fundingOrder);
  $('relay-order').innerHTML=`固定额度顺序：<strong>积分优先</strong> · ${esc(order.map(fundingLabel).join(' → '))}`;
  const candidates=list(relayInventory?.candidates);
  const roles=['main','execute','verify','reflect'];
  const roleHtml=roles.map(role=>{
    const configured=list(relayRouting.roleOrder?.[role]);
    const rank=new Map(configured.map((id,index)=>[id,index]));
    const eligible=candidates.filter(candidate=>list(candidate.roleCapabilities).includes(role)).sort((left,right)=>(rank.get(left.candidateId)??Number.MAX_SAFE_INTEGER)-(rank.get(right.candidateId)??Number.MAX_SAFE_INTEGER));
    return `<section class="relay-role"><div class="relay-role-head"><strong>${esc(relayRoleLabel(role))}候选</strong><span>${eligible.length} 个可用记录</span></div>${eligible.length?eligible.slice(0,4).map(relayCandidateHTML).join(''):'<p class="relay-empty">当前库存中没有承担该角色的候选。</p>'}</section>`;
  }).join('');
  const warnings=list(relayInventory?.warnings);
  $('relay-inventory').innerHTML=`<p class="relay-empty"><strong>积分优先</strong> · ${esc(order.map(fundingLabel).join(' → '))}<br>已按角色汇总最新只读库存</p>${roleHtml}${warnings.length?`<div>${warnings.slice(0,4).map(warning=>`<p class="relay-warning">库存提示：${esc(warning)}</p>`).join('')}</div>`:''}`;
  $('relay-status').textContent=config.enabled
    ? '已启用。只在余额不足时由主机按固定额度顺序选择一次；配置在每项工作开始时冻结。'
    : '已停用。新的工作不会自动切换模型，执行中的工作仍按开始时的配置完成或停止。';
}

async function loadAgentRelay() {
  if(!relayRouting) $('relay-inventory').textContent='正在读取只读候选库存…';
  const [routingResult,inventoryResult]=await Promise.allSettled([api('/api/routing'),api('/api/model-inventory')]);
  if(routingResult.status==='rejected') {
    $('relay-status').textContent='接力配置读取失败：'+describeError(routingResult.reason);
    return;
  }
  const routing=routingResult.value;
  if(!routing || !routing.config || !Array.isArray(routing.fundingOrder)) {
    $('relay-status').textContent='接力配置格式不完整，暂不能修改。';
    return;
  }
  relayRouting=routing;
  relayInventory=inventoryResult.status==='fulfilled'
    ? inventoryResult.value
    : {candidates:[],warnings:['只读库存暂时无法读取：'+describeError(inventoryResult.reason)],gatewayReachable:false};
  renderAgentRelay();
}

async function toggleAgentRelay() {
  if(relayChanging || !relayRouting?.config) return;
  const next=$('relay-enabled').checked;
  relayChanging=true; $('relay-enabled').disabled=true;
  $('relay-status').textContent=next?'正在启用自动接力…':'正在停用自动接力…';
  try {
    const config=await api('/api/routing',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:next})});
    relayRouting={...relayRouting,config,roleOrder:config.roleOrder || relayRouting.roleOrder};
    renderAgentRelay();
  } catch(error) {
    $('relay-enabled').checked=!next;
    $('relay-status').textContent='接力配置保存失败：'+describeError(error);
  } finally {
    relayChanging=false;
    $('relay-enabled').disabled=false;
  }
}

async function openSettings() {
  if(modelChanging || settingsLoading) { showAction('模型配置正在更新，请稍候。');return; }
  $('model-menu').open=false;$('workspace-menu').open=false;
  setSidebar(false); $('settings-dialog').showModal();
  $('settings-content').scrollTop=0;
  $('settings-dialog').scrollTop=0;
  $('settings-close').focus({preventScroll:true});
  const version=++modelSettingsVersion;
  settingsLoading=true;$('settings-status').textContent='正在读取设置…'; $('settings-save').disabled=true;
  $('settings-status').classList.toggle('err',false);
  $('settings-key').value=''; $('settings-clear-key').checked=false;
  try {
    const data=await api('/api/settings');
    if(version!==modelSettingsVersion)return;
    renderModelSettings(data);
    if(data.nativeHermes)return;
    $('settings-url').value=data.baseUrl || ''; $('settings-model').value=data.model || '';
    $('settings-key').placeholder=data.hasApiKey ? '已保存密钥，留空保留' : '尚未设置密钥';
    $('settings-status').textContent='密钥只在输入新值或勾选清空时更新。';
    await loadHealth();
  } catch(error) { $('settings-status').textContent=describeError(error); }
  finally { settingsLoading=false;syncBusy(); }
  await Promise.all([loadRuntimeCompat(),loadAgentRelay()]);
}
async function saveSettings(event) {
  event?.preventDefault();
  if(modelBusy() || settingsLoading)return;
  ++modelSettingsVersion;modelChanging=true;syncBusy();
  const patch={baseUrl:$('settings-url').value.trim(),model:$('settings-model').value.trim()};
  if ($('settings-clear-key').checked) patch.apiKey='';
  else if ($('settings-key').value) patch.apiKey=$('settings-key').value;
  try {
    const data=await api('/api/settings',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(patch)});
    renderModelSettings(data);
    $('settings-key').value=''; $('settings-clear-key').checked=false;
    $('settings-key').placeholder=data.hasApiKey?'已保存密钥，留空保留':'尚未设置密钥';
    $('settings-status').textContent='已保存到快捷模型，可从输入框旁切换。'; await loadHealth();
  } catch(error) { $('settings-status').textContent=describeError(error); }
  finally { modelChanging=false;syncBusy(); }
}
async function checkHealth() {
  $('settings-check').disabled=true; $('settings-status').textContent='正在快速测试已保存的配置（最多 15 秒），会产生一次模型调用…';
  $('settings-status').classList.toggle('err',false);
  try {
    const result=await post('/api/health/check');
    $('settings-status').textContent=result.ok?'快速测试通过。':'快速测试未通过：'+describeError(result.error || '未收到有效答复')+'。已保存配置保留；不会自动重试。';
    $('settings-status').classList.toggle('err',!result.ok);
    await loadHealth();
  } catch(error) { $('settings-status').textContent='未收到快速测试结果：'+describeError(error);$('settings-status').classList.toggle('err',true); }
  finally { $('settings-check').disabled=false; }
}

function autoGrow(input) { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight,180) + 'px'; }
function openAgents() { setSidebar(false); $('agents-dialog').showModal(); loadCapabilities(); }

window.addEventListener('DOMContentLoaded',() => {
  window.addEventListener('agis:discovery-submitted',event=>{
    if(!event.detail?.job?.id)return;
    mergeJob(event.detail.job);setView('workspace');showAction('已按预览确认的原契约提交工作。');
  });
  window.addEventListener('agis:discovery-draft',event=>{
    const message=event.detail?.message;if(typeof message!=='string'||message.length>100000)return;
    setView('workspace');$('chat-input').value=message;autoGrow($('chat-input'));persistUploadDraft();$('chat-input').focus();
    showAction('建议已带入草稿，检查要求后由你发送；尚未创建工作。');
  });
  window.addEventListener('agis:discovery-run',event=>{if(typeof event.detail?.runId==='string')selectRun(event.detail.runId);});
  restoreUploadDraft();
  renderWorkflow();
  setInspector(false);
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
    const workspace=event.target.closest('[data-chat-workspace]');
    if(workspace){changeChatWorkspace(workspace.dataset.chatWorkspace);return;}
    const native=event.target.closest('[data-native-job]');
    if(native){
      const answer=native.dataset.nativeInput?$(native.dataset.nativeInput).value:native.dataset.nativeAnswer;
      answerNativeQuestion(native.dataset.nativeJob,native.dataset.nativePrompt,answer,{inputId:native.dataset.nativeInput});return;
    }
    const profile=event.target.closest('[data-model-profile]');
    if(profile) { selectModel(profile.dataset.modelProfile);return; }
    for(const id of ['model-menu','attachment-menu','workspace-menu']) {
      if(!event.target.closest('#'+id)) $(id).open=false;
    }
    const stopLearningButton=event.target.closest('[data-stop-learning]');
    if(stopLearningButton){stopLearning(stopLearningButton.dataset.stopLearning);return;}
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
  $('model-manage').onclick = openSettings;
  $('model-menu').addEventListener('toggle',()=>{if($('model-menu').open)loadModelSettings();});
  $('attention-dismiss').onclick=dismissAttention;
  $('attention-show').onclick=reopenAttention;
  $('attention-toggle').onclick=()=>{attentionExpanded=!attentionExpanded;renderAttention();};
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
  $('relay-enabled').onchange = toggleAgentRelay;
  $('settings-close').onclick = () => { $('settings-key').value=''; $('settings-dialog').close(); };
  $('settings-dialog').addEventListener('close',()=>{ $('settings-key').value=''; });
  $('dispatch-button').onclick = openDispatch;
  $('dispatch-form').addEventListener('submit',saveDispatch);
  const closeDispatch = () => { $('dispatch-dialog').close(); };
  $('dispatch-close').onclick = closeDispatch;
  $('dispatch-close-action').onclick = closeDispatch;
  $('dispatch-dialog').addEventListener('cancel',event=>{event.preventDefault();closeDispatch();});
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
  $('reconnect').onclick = () => {
    if(!identityCompatible){window.location.reload();return;}
    loadState(); loadConversation();
  };
  document.addEventListener('keydown',event => {
    if (event.key === 'Escape') { setSidebar(false); setInspector(false); for(const id of ['model-menu','attachment-menu','workspace-menu']) { if($(id).open){$(id).open=false;$(id).querySelector('summary')?.focus();} } }
  });
  document.addEventListener('visibilitychange',() => {
    if (!document.hidden) { loadState(); if(recovering) loadConversation(); else loadJobs(); if (currentId) loadDetail(currentId); }
  });
  syncBusy();
  $('chat-workspace-open').onclick=()=>changeChatWorkspace(null,{pick:true});
  $('chat-workspace-current').onclick=async()=>{await loadChatWorkspace();$('chat-workspace-path').value=chatWorkspace?.selectedPath || '';$('chat-workspace-error').textContent='';$('chat-workspace-dialog').showModal();};
  $('chat-workspace-close').onclick=()=>$('chat-workspace-dialog').close();
  $('chat-workspace-browse').onclick=()=>changeChatWorkspace(null,{pick:true});
  $('chat-workspace-form').onsubmit=event=>{event.preventDefault();changeChatWorkspace($('chat-workspace-path').value.trim());};
  $('chat-workspace-default').onclick=()=>changeChatWorkspace(null);
  loadChatWorkspace();
  loadControl();
  checkServerIdentity();
  loadConversation();
  loadHealth();
  loadModelSettings();
  loadCapabilities();
  loadState();
});
