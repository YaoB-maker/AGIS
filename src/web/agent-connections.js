// Agent connection manager: the browser only consumes the trusted local APIs.
(() => {
  const statusLabels = {
    discovered: ['已发现', '本地元数据只说明存在，尚未握手。'],
    queued: ['等待检测', '检测排队中，尚未启动程序。'],
    probing: ['正在检测', '只运行版本与帮助等元数据步骤。'],
    cancelling: ['正在取消', '等待进程释放确认；未确认前不视为已停止。'],
    cancelled: ['已取消', '进程树已确认释放。'],
    handshake_ok: ['接口已连接', '元数据握手完成；真实任务仍需另测。'],
    auth_required: ['需要登录', '接口可达，但当前账户或凭证需要认证。'],
    unreachable: ['无法连接', '程序或网络入口未到达。'],
    protocol_mismatch: ['协议不兼容', '对端协议版本与当前驱动不匹配。'],
    unsupported: ['能力受限', '对端明确不支持所需接口。'],
    unknown: ['未验证', '没有足够证据判断接口可用。'],
    unprobed: ['尚未检测', '保存前应先执行元数据检测。'],
  };
  let connections = [];
  let candidates = [];
  let editing = null;
  let probeState = null;
  let pollVersion = 0;
  let saving = false;
  let pendingDelete = null;
  let discoveryRequest = 0;
  let candidateIdentity = null;
  let candidateSeed = null;

  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
  const errorText = error => String(error?.message || error || '请求未完成');
  const setStatus = (message, error = false) => {
    const target = $('agent-connection-status');
    target.textContent = message;
    target.classList.toggle('err', error);
  };

  async function request(url, options = {}) {
    const response = await fetch(url, {signal: AbortSignal.timeout(70000), ...options});
    let data;
    try {data = await response.json();}
    catch {data = {};}
    if (!response.ok) {
      const error = new Error(data.error || data.reason || `请求失败（状态码 ${response.status}）`);
      error.status = response.status;
      error.reason = data.reason;
      throw error;
    }
    return data;
  }
  function jsonRequest(url, method, body) {
    return request(url, {
      method,
      headers: {'Content-Type': 'application/json'},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
  }
  function absolutePath(value) {
    const path = String(value ?? '').trim();
    return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path) && !path.includes('\0');
  }
  function safeReference(value) {
    const text = String(value ?? '').trim();
    return !text || /^(?:env:[A-Za-z_][A-Za-z0-9_]*|credential:[A-Za-z0-9][A-Za-z0-9_.-]{0,199})$/.test(text);
  }
  function randomHex(bytes) {
    return [...crypto.getRandomValues(new Uint8Array(bytes))]
      .map(value => value.toString(16).padStart(2, '0')).join('');
  }
  function parseEnvRefs() {
    const raw = $('agent-connection-env-refs').value.trim();
    if (!raw) return editing?.id ? undefined : {};
    const result = {};
    for (const line of raw.split(/\r?\n/)) {
      const match = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
      if (!match || !safeReference(match[2].trim()) || !match[2].trim().startsWith('credential:') &&
        !match[2].trim().startsWith('env:'))
        throw new Error('环境变量引用必须使用 NAME=credential:... 或 NAME=env:...，每行一项。');
      if (Object.hasOwn(result, match[1])) throw new Error(`环境变量 ${match[1]} 重复。`);
      result[match[1]] = match[2].trim();
    }
    return result;
  }
  function currentDescriptor() {
    const transport = $('agent-connection-transport').value;
    const descriptor = {
      schemaVersion: 1,
      displayName: $('agent-connection-name').value.trim(),
      kind: $('agent-connection-kind').value,
      enabled: editing?.enabled ?? true,
      allowedRoles: [
        ...($('agent-connection-role-execute').checked ? ['execute'] : []),
        ...($('agent-connection-role-verify').checked ? ['verify'] : []),
      ],
      driverId: $('agent-connection-driver').value.trim(),
      transport,
      ...(transport === 'stdio' ? {
        launch: {
          executable: $('agent-connection-executable').value.trim(),
          args: $('agent-connection-args').value.split(/\r?\n/).map(value => value.trim()).filter(Boolean),
          ...(parseEnvRefs() === undefined ? {} : {envRefs: parseEnvRefs()}),
        },
      } : {
        endpoint: $('agent-connection-endpoint').value.trim(),
      }),
    };
    if ($('agent-connection-profile').value.trim())
      descriptor.profileRef = $('agent-connection-profile').value.trim();
    if ($('agent-connection-credential').value.trim())
      descriptor.credentialRef = $('agent-connection-credential').value.trim();
    if (editing?.id) {
      descriptor.id = editing.id;
      if (editing?.revision) descriptor.revision = editing.revision;
    } else {
      descriptor.id = candidateIdentity;
      descriptor.revision = 1;
    }
    return descriptor;
  }
  function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object')
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
    return JSON.stringify(value);
  }
  function probeDescriptorMatches(descriptor) {
    if (!probeState?.descriptor) return true;
    const {id: _id, revision: _revision, ...probed} = probeState.descriptor;
    const {id: _currentId, revision: _currentRevision, ...current} = descriptor;
    return stableJson(probed) === stableJson(current);
  }
  function invalidateChangedProbe(descriptor) {
    if (!probeState?.descriptor || probeDescriptorMatches(descriptor)) return false;
    ++pollVersion;
    probeState = null;
    $('agent-connection-cancel-probe').hidden = true;
    renderProbe(null);
    setStatus('连接描述或角色授权已改变，请重新检测接口后再保存。', true);
    return true;
  }
  function validateDescriptor(descriptor) {
    if (!descriptor.displayName || descriptor.displayName.length > 200)
      return '请填写不超过 200 字的显示名称。';
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(descriptor.driverId))
      return '请选择或填写有效的协议驱动。';
    if (descriptor.transport === 'stdio' && !absolutePath(descriptor.launch.executable))
      return '本机进程需要填写程序完整路径。';
    if (descriptor.transport === 'http') {
      try {
        const endpoint = new URL(descriptor.endpoint);
        if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password)
          return 'HTTP 接口必须是有效地址，且不能内嵌凭证。';
      } catch {return 'HTTP 接口地址无效。';}
    }
    if (!safeReference(descriptor.profileRef) || !safeReference(descriptor.credentialRef))
      return 'Profile 和凭证只能填写 credential: 或 env: 引用。';
    if (descriptor.kind !== 'agent' && descriptor.allowedRoles.length)
      return '工具服务和模型网关不能获得执行或验收角色。';
    return null;
  }
  function statusBadge(status, label) {
    return `<span class="agent-status agent-status-${esc(status || 'unknown')}">${esc(label || statusLabels[status]?.[0] || status || '未验证')}</span>`;
  }
  function capabilityText(report, role) {
    const value = report?.capabilities?.[role];
    const status = typeof value === 'string' ? value : value?.status;
    const level = value?.evidenceLevel || report?.evidenceLevel || 'declared';
    return `${status === 'supported' ? '声明支持' : status === 'unsupported' ? '不支持' : '未验证'} · ${level === 'handshake' ? '握手' : level === 'exercised' ? '真实任务' : '声明'}`;
  }
  function renderConnections() {
    const target = $('agent-connections-list');
    if (!connections.length) {
      target.innerHTML = '<div class="agent-manager-empty"><strong>还没有可管理的 Agent</strong><p>点击“添加 Agent”扫描本机候选，或手动填写程序与协议。</p></div>';
      return;
    }
    target.innerHTML = connections.map(item => {
      const probe = item.probeEvidence;
      const probeStatus = probe?.status || 'unprobed';
      const roles = item.allowedRoles?.length ? item.allowedRoles.map(role => role === 'execute' ? '执行' : '验收').join(' · ') : '未授权角色';
      return `<article class="agent-connection-card" data-agent-connection="${esc(item.id)}">
        <div class="agent-card-main"><div><h4>${esc(item.displayName)}</h4><p>${esc(item.driverId)} · ${esc(item.transport === 'stdio' ? '本机进程' : 'HTTP 接口')}</p></div>${statusBadge(probeStatus)}</div>
        <div class="agent-card-evidence"><span>角色：${esc(roles)}</span><span>执行：${esc(capabilityText(probe, 'execute'))}</span><span>验收：${esc(capabilityText(probe, 'verify'))}</span>${item.credentialPresent ? '<span>凭证：已引用</span>' : '<span>凭证：无</span>'}</div>
        <p class="agent-card-reason">${esc(statusLabels[probeStatus]?.[1] || '状态未验证。')} ${probe ? `真实任务：未验证。` : ''}</p>
        <div class="agent-card-actions"><button type="button" data-agent-action="edit" data-id="${esc(item.id)}">编辑</button><button type="button" data-agent-action="toggle" data-id="${esc(item.id)}">${item.enabled ? '禁用' : '启用'}</button><button type="button" data-agent-action="delete" data-id="${esc(item.id)}">删除</button></div>
      </article>`;
    }).join('');
  }
  function renderCandidates() {
    const target = $('agent-connection-discovery');
    if (!candidates.length) {
      target.innerHTML = '<p>没有发现候选。可检查目录，或在下方手动填写程序路径。</p>';
      return;
    }
    target.innerHTML = `<p>发现 ${candidates.length} 个本机候选。发现不等于接口已验证，选择后仍需检测。</p>` +
      candidates.map(item => `<button type="button" class="agent-candidate" data-agent-candidate="${esc(item.candidateId)}"><strong>${esc(item.displayName)}</strong><span>${esc(item.driverId)} · ${esc(item.launch?.executable)}</span><small>已发现 · 尚未握手</small></button>`).join('');
  }
  function renderProbe(report) {
    if (!report) {
      $('agent-connection-probe').innerHTML = '<p>检测后，这里分别显示协议、握手证据、授权方式和真实任务状态。</p>';
      return;
    }
    const status = statusLabels[report.status] || statusLabels.unknown;
    const auth = Array.isArray(report.authMethods) && report.authMethods.length
      ? report.authMethods.map(method => typeof method === 'string'
        ? method : method?.name || method?.id || '未命名授权方式').join('、')
      : '未声明';
    $('agent-connection-probe').innerHTML = `<div class="agent-probe-heading">${statusBadge(report.status, status[0])}<strong>${esc(status[1])}</strong></div><dl><dt>协议</dt><dd>${esc(report.protocol || '未识别')}${report.protocolVersion ? ' · v' + esc(report.protocolVersion) : ''}</dd><dt>执行能力</dt><dd>${esc(capabilityText(report, 'execute'))}</dd><dt>验收能力</dt><dd>${esc(capabilityText(report, 'verify'))}</dd><dt>登录/授权</dt><dd>${esc(auth)}</dd><dt>真实任务</dt><dd>未验证；本次仅执行元数据步骤</dd><dt>计数</dt><dd>业务任务 ${esc(report.agentCallCount ?? 0)} · 安装 ${esc(report.installCount ?? 0)}</dd></dl>`;
  }
  function renderEditor() {
    const editor = $('agent-connection-editor');
    editor.hidden = false;
    $('agent-connection-editor-title').textContent = editing?.id ? '编辑 Agent' : '添加 Agent';
    $('agent-connection-name').value = editing?.displayName || '';
    $('agent-connection-kind').value = editing?.kind || 'agent';
    $('agent-connection-driver').value = editing?.driverId || 'acp-stdio';
    $('agent-connection-transport').value = editing?.transport || 'stdio';
    $('agent-connection-executable').value = editing?.launch?.executable || '';
    $('agent-connection-endpoint').value = editing?.endpoint || '';
    $('agent-connection-args').value = (editing?.launch?.args || []).join('\n');
    $('agent-connection-env-refs').value = '';
    $('agent-connection-profile').value = editing?.profileRef || '';
    $('agent-connection-credential').value = editing?.credentialRef || '';
    $('agent-connection-role-execute').checked = Boolean(editing?.allowedRoles?.includes('execute'));
    $('agent-connection-role-verify').checked = Boolean(editing?.allowedRoles?.includes('verify'));
    syncTransport();
    syncKind();
    renderCandidates();
    renderProbe(probeState);
    $('agent-connection-cancel-probe').hidden = !probeState || !['queued', 'probing', 'cancelling'].includes(probeState.status);
    setStatus(editing ? '修改字段后需重新检测；保存会提交当前修订。' : '填写连接后先检测，再保存。');
    $('agent-connection-name').focus();
  }
  function syncTransport() {
    const stdio = $('agent-connection-transport').value === 'stdio';
    $('agent-connection-executable').disabled = !stdio;
    $('agent-connection-endpoint').disabled = stdio;
  }
  function syncKind() {
    const roles = $('agent-connection-kind').value === 'agent';
    $('agent-connection-role-execute').disabled = !roles;
    $('agent-connection-role-verify').disabled = !roles;
    $('agent-connection-roles').classList.toggle('is-disabled', !roles);
    if (!roles) {
      $('agent-connection-role-execute').checked = false;
      $('agent-connection-role-verify').checked = false;
    }
  }
  async function refresh() {
    try {
      const data = await request('/api/agent-connections');
      connections = Array.isArray(data.connections) ? data.connections : [];
      renderConnections();
      return connections;
    } catch (error) {
      $('agent-connections-list').innerHTML = `<p class="agent-manager-empty err">读取连接失败：${esc(errorText(error))}</p>`;
      return [];
    }
  }
  async function open() {
    $('agent-connection-editor').hidden = true;
    editing = null;
    probeState = null;
    await refresh();
  }
  function add() {
    editing = null;
    candidates = [];
    probeState = null;
    candidateSeed = randomHex(16);
    candidateIdentity = null;
    $('agent-connection-discovery-roots').value = '';
    renderEditor();
  }
  function closeEditor() {
    ++pollVersion;
    $('agent-connection-editor').hidden = true;
    editing = null;
    probeState = null;
  }
  async function discover() {
    const version = ++discoveryRequest;
    const roots = $('agent-connection-discovery-roots').value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    if (roots.some(path => !absolutePath(path))) {
      $('agent-connection-discovery').innerHTML = '<p class="err">候选目录必须是绝对路径。</p>';
      return;
    }
    $('agent-connection-discovery').innerHTML = '<p>正在只读扫描本机候选…</p>';
    try {
      const data = await jsonRequest('/api/agent-discovery', 'POST', {
        roots,
        catalog: [
          {id: 'codex', displayName: 'Codex', command: 'codex', driverId: 'codex-app-server'},
          {id: 'claude', displayName: 'Claude Code', command: 'claude', driverId: 'claude-cli'},
          {id: 'qoder', displayName: 'Qoder', command: 'qoder', driverId: 'acp-stdio'},
          {id: 'dsh', displayName: 'DeepSeek Harness', command: 'dsh', driverId: 'acp-stdio'},
        ],
      });
      if (version !== discoveryRequest) return;
      candidates = Array.isArray(data.candidates) ? data.candidates : [];
      renderCandidates();
    } catch (error) {
      if (version === discoveryRequest)
        $('agent-connection-discovery').innerHTML = `<p class="err">扫描失败：${esc(errorText(error))}</p>`;
    }
  }
  function selectCandidate(candidateId) {
    const candidate = candidates.find(item => item.candidateId === candidateId);
    if (!candidate) return;
    editing = {
      displayName: candidate.displayName,
      kind: 'agent',
      enabled: true,
      allowedRoles: [],
      driverId: candidate.driverId,
      transport: candidate.transport,
      launch: candidate.launch,
    };
    probeState = null;
    renderEditor();
    $('agent-connection-discovery').innerHTML = `<p>已选择 ${esc(candidate.displayName)}。检测成功前仍只是本机候选。</p>`;
  }
  async function probe() {
    if (probeState && ['queued', 'probing', 'cancelling'].includes(probeState.status)) return;
    if (!editing?.id && !candidateIdentity) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(candidateSeed));
      candidateIdentity = `candidate-${[...new Uint8Array(digest)]
        .map(value => value.toString(16).padStart(2, '0')).join('').slice(0, 32)}`;
    }
    let descriptor;
    try {descriptor = currentDescriptor();}
    catch (error) {setStatus(errorText(error), true); return;}
    const invalid = validateDescriptor(descriptor);
    if (invalid) {setStatus(invalid, true); return;}
    const version = ++pollVersion;
    probeState = {status: 'probing', descriptor};
    $('agent-connection-cancel-probe').hidden = false;
    setStatus('正在检测接口。只执行版本、帮助或元数据步骤…');
    renderProbe(probeState);
    try {
      const started = await jsonRequest('/api/agent-connections/probe', 'POST', {descriptor});
      if (version !== pollVersion) return;
      probeState = {...probeState, ...started.probe, descriptor};
      renderProbe(probeState);
      if (['queued', 'probing', 'cancelling'].includes(probeState.status))
        await poll(version);
      else {
        applyTerminalStatus();
        $('agent-connection-cancel-probe').hidden = true;
      }
    } catch (error) {
      if (version !== pollVersion) return;
      probeState = null;
      $('agent-connection-cancel-probe').hidden = true;
      setStatus('检测未启动：' + errorText(error), true);
      renderProbe(null);
    }
  }
  async function poll(version) {
    while (version === pollVersion && ['queued', 'probing', 'cancelling'].includes(probeState.status)) {
      await new Promise(resolve => setTimeout(resolve, 250));
      if (version !== pollVersion) return;
      const data = await request(`/api/agent-probes/${encodeURIComponent(probeState.probeId)}`);
      if (version !== pollVersion) return;
      const previousStatus = probeState.status;
      probeState = {...probeState, ...data.probe};
      renderProbe(probeState);
      applyTerminalStatus(previousStatus);
    }
    if (!['queued', 'probing', 'cancelling'].includes(probeState?.status || ''))
      $('agent-connection-cancel-probe').hidden = true;
  }
  function applyTerminalStatus(previousStatus) {
    if (probeState.status === 'cancelled') {
      setStatus('检测已取消，进程释放已确认。');
    } else if (probeState.status === 'unknown' && previousStatus === 'cancelling') {
      setStatus('取消请求已受理，但进程释放尚未确认；请先核对。', true);
    } else if (!['queued', 'probing', 'cancelling'].includes(probeState.status)) {
      const label = statusLabels[probeState.status]?.[0] || '检测结束';
      setStatus(`${label}：${statusLabels[probeState.status]?.[1] || '请查看证据。'}`,
        !['handshake_ok', 'auth_required'].includes(probeState.status));
    }
  }
  async function cancelProbe() {
    if (!probeState?.probeId || !['queued', 'probing', 'cancelling'].includes(probeState.status)) return;
    if (probeState.status === 'cancelling') return;
    probeState = {...probeState, status: 'cancelling'};
    setStatus('取消请求已发送，正在等待确认进程释放…');
    $('agent-connection-cancel-probe').disabled = true;
    try {
      const data = await jsonRequest(`/api/agent-probes/${encodeURIComponent(probeState.probeId)}/cancel`,
        'POST', {owner: probeState.owner});
      if (data.cancel?.confirmed === true) {
        probeState = {...probeState, status: 'cancelled', cancelReceipt: data.cancel};
        setStatus('检测已取消，进程释放已确认。');
      } else {
        probeState = {...probeState, cancelReceipt: data.cancel};
        setStatus('取消请求已受理，进程释放尚未确认。', true);
      }
      renderProbe(probeState);
    } catch (error) {
      setStatus('取消未完成：' + errorText(error), true);
    } finally {
      $('agent-connection-cancel-probe').disabled = false;
    }
  }
  async function save() {
    if (saving) return;
    let descriptor;
    try {descriptor = currentDescriptor();}
    catch (error) {setStatus(errorText(error), true); return;}
    const invalid = validateDescriptor(descriptor);
    if (invalid) {setStatus(invalid, true); return;}
    if (invalidateChangedProbe(descriptor)) return;
    const handshake = probeState?.status === 'handshake_ok';
    if (!editing?.id && !handshake) {
      setStatus('请先完成接口检测；检测成功后才能保存。', true);
      return;
    }
    saving = true;
    $('agent-connection-save').disabled = true;
    setStatus(editing?.id ? '正在保存修订…' : '正在保存连接…');
    try {
      if (editing?.id) {
        const patch = {
          expectedRevision: editing.revision,
          displayName: descriptor.displayName,
          kind: descriptor.kind,
          enabled: editing.enabled,
          allowedRoles: descriptor.allowedRoles,
          driverId: descriptor.driverId,
          transport: descriptor.transport,
          launch: descriptor.transport === 'stdio' ? descriptor.launch : null,
          endpoint: descriptor.transport === 'http' ? descriptor.endpoint : null,
          profileRef: descriptor.profileRef || null,
          credentialRef: descriptor.credentialRef || null,
        };
        if (handshake && probeState.descriptorFingerprint) {
          patch.probeId = probeState.probeId;
          patch.descriptorFingerprint = probeState.descriptorFingerprint;
        }
        const data = await jsonRequest(`/api/agent-connections/${encodeURIComponent(editing.id)}`, 'PATCH', patch);
        editing = data.connection;
      } else {
        const {id: ignoredId, revision: ignoredRevision, ...connection} = descriptor;
        const data = await jsonRequest('/api/agent-connections', 'POST', {
          connection,
          probeId: probeState.probeId,
          descriptorFingerprint: probeState.descriptorFingerprint,
        });
        editing = data.connection;
      }
      await refresh();
      setStatus('连接已保存。新任务将使用该修订；运行中的任务保留原快照。');
      if (!editing?.id || !connections.some(item => item.id === editing.id)) renderEditor();
    } catch (error) {
      // Keep the current form values so the user can review a conflicting edit.
      setStatus(error.status === 409
        ? '保存失败：连接修订已改变。请重新读取后再修改。' + errorText(error)
        : '保存失败：' + errorText(error), true);
    } finally {
      saving = false;
      $('agent-connection-save').disabled = false;
    }
  }
  async function toggle(id) {
    const item = connections.find(value => value.id === id);
    if (!item) return;
    try {
      const data = await jsonRequest(`/api/agent-connections/${encodeURIComponent(id)}`, 'PATCH', {
        expectedRevision: item.revision,
        enabled: !item.enabled,
      });
      await refresh();
      setStatus(data.connection.enabled ? '连接已启用。' : '连接已禁用；活动任务仍保留原快照。');
    } catch (error) {
      setStatus('状态修改失败：' + errorText(error), true);
    }
  }
  function importDescriptor() {
    const target = $('agent-connection-import-status');
    try {
      const value = JSON.parse($('agent-connection-import-json').value);
      if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1)
        throw new Error('只接受 schemaVersion=1 的连接描述。');
      const {
        id, revision, capabilities, probeEvidence, createdAt, updatedAt, deletedAt,
        ...descriptor
      } = value;
      if (!descriptor.launch && !descriptor.endpoint)
        throw new Error('连接描述缺少 launch 或 endpoint。');
      editing = descriptor;
      probeState = null;
      if (!descriptor.id) {
        candidateSeed = randomHex(16);
        candidateIdentity = null;
      }
      renderEditor();
      $('agent-connection-env-refs').value = Object.entries(descriptor.launch?.envRefs ?? {})
        .map(([key, ref]) => `${key}=${ref}`).join('\n');
      target.textContent = '描述已载入。检测成功后才会保存；描述中的代码不会执行。';
      target.classList.remove('err');
    } catch (error) {
      target.textContent = '导入失败：' + errorText(error);
      target.classList.add('err');
    }
  }
  function validateCurrent() {
    try {
      const descriptor = currentDescriptor();
      return validateDescriptor(descriptor) || null;
    } catch (error) {
      return errorText(error);
    }
  }
  function edit(id) {
    const item = connections.find(value => value.id === id);
    if (!item) return;
    editing = {...item};
    probeState = item.probeEvidence ? {...item.probeEvidence, descriptorFingerprint: item.probeEvidence.descriptorFingerprint} : null;
    renderEditor();
  }
  function requestDelete(id) {
    const item = connections.find(value => value.id === id);
    if (!item) return;
    pendingDelete = item;
    setStatus(`将删除“${item.displayName}”。再次点击“确认删除”才会提交。`);
    $('agent-connections-list').querySelectorAll?.(`[data-id="${id}"]`).forEach?.(button => {
      if (button.dataset.agentAction === 'delete') button.textContent = '确认删除';
    });
  }
  async function confirmDelete() {
    if (!pendingDelete) return;
    const item = pendingDelete;
    pendingDelete = null;
    try {
      await jsonRequest(`/api/agent-connections/${encodeURIComponent(item.id)}`, 'DELETE',
        {expectedRevision: item.revision});
      if (editing?.id === item.id) closeEditor();
      await refresh();
      setStatus('连接已删除并保留墓碑；历史任务仍可读取原快照。');
    } catch (error) {
      setStatus('删除失败：' + errorText(error), true);
    }
  }

  window.agisAgentConnections = Object.freeze({
    open, refresh, add, discover, selectCandidate, probe, cancelProbe, save, edit, toggle,
    requestDelete, confirmDelete, closeEditor, importDescriptor, validateCurrent, syncKind,
    setEditing(value) {editing = value ? structuredClone(value) : null;},
    setProbe(value) {probeState = value ? structuredClone(value) : null;},
    getProbe() {return probeState ? structuredClone(probeState) : null;},
    renderEditor,
  });
  window.addEventListener('DOMContentLoaded', () => {
    $('agent-connection-add').addEventListener('click', add);
    $('agent-connection-editor-close').addEventListener('click', closeEditor);
    $('agent-connection-discover').addEventListener('click', discover);
    $('agent-connection-probe-start').addEventListener('click', probe);
    $('agent-connection-cancel-probe').addEventListener('click', cancelProbe);
    $('agent-connection-form').addEventListener('submit', event => {event.preventDefault(); save();});
    $('agent-connection-reset').addEventListener('click', add);
    $('agent-connection-transport').addEventListener('change', syncTransport);
    $('agent-connection-kind').addEventListener('change', syncKind);
    $('agent-connection-import').addEventListener('click', importDescriptor);
    $('agent-connections-list').addEventListener('click', event => {
      const button = event.target.closest?.('[data-agent-action]');
      if (!button) return;
      const {agentAction: action, id} = button.dataset;
      if (action === 'edit') edit(id);
      else if (action === 'toggle') toggle(id);
      else if (action === 'delete') {
        if (pendingDelete?.id === id) confirmDelete();
        else requestDelete(id);
      }
    });
    $('agent-connection-discovery').addEventListener('click', event => {
      const button = event.target.closest?.('[data-agent-candidate]');
      if (button) selectCandidate(button.dataset.agentCandidate);
    });
  });
})();
