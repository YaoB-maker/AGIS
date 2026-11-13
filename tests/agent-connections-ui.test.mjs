import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PAGE} from '../src/web/ui.mjs';

function element(id = '') {
  return {
    id,
    innerHTML: '',
    placeholder: '',
    textContent: '',
    value: '',
    checked: false,
    hidden: false,
    disabled: false,
    open: false,
    dataset: {},
    listeners: new Map(),
    classList: {toggle() {}, contains() {return false;}, add() {}, remove() {}},
    addEventListener(type, fn) {
      const handlers = this.listeners.get(type) ?? [];
      handlers.push(fn);
      this.listeners.set(type, handlers);
    },
    async emit(type, event = {}) {
      const value = {target: this, preventDefault() {}, ...event};
      await this[`on${type}`]?.(value);
      for (const fn of this.listeners.get(type) ?? []) await fn(value);
    },
    querySelector() {return null;},
    querySelectorAll() {return [];},
    closest() {return null;},
    setAttribute() {},
    removeAttribute() {},
    focus() {this.focused = true;},
    showModal() {this.open = true;},
    close() {this.open = false;},
  };
}

function browser() {
  const elements = new Map([...PAGE.matchAll(/\bid="([^"]+)"/g)].map(match => [match[1], element(match[1])]));
  const agentDiscovery = PAGE.match(/id="agent-connection-discovery"/);
  if (agentDiscovery) elements.set('agent-connection-discovery', element('agent-connection-discovery'));
  const document = element('document');
  document.getElementById = id => elements.get(id) ?? null;
  document.querySelectorAll = () => [];
  document.body = element('body');
  document.readyState = 'loading';
  document.hidden = false;
  document.visibilityState = 'visible';
  const window = element('window');
  const calls = [];
  const events = [];
  window.matchMedia = () => ({matches: false, addEventListener() {}});
  window.dispatchEvent = event => {events.push(event); return true;};
  window.addEventListener = (type, fn) => {
    if (type === 'DOMContentLoaded') window.domReady = fn;
  };
  let respond = () => ({connections: [], candidates: []});
  const context = vm.createContext({
    document,
    window,
    console,
    Intl,
    Date,
    Map,
    Set,
    AbortSignal,
    structuredClone,
    crypto: {
      randomUUID: () => `request-${calls.length}`,
      getRandomValues: values => {
        for (let index = 0; index < values.length; index++) values[index] = index + 1;
        return values;
      },
      subtle: {digest: async (_algorithm, data) => {
        const bytes = new TextEncoder().encode(String(data));
        const digest = new Uint8Array(32);
        for (let index = 0; index < bytes.length; index++)
          digest[index % digest.length] ^= bytes[index];
        return digest.buffer;
      }},
    },
    TextEncoder,
    sessionStorage: {getItem: () => null, setItem() {}, removeItem() {}},
    setTimeout: fn => {Promise.resolve().then(fn); return 1;},
    clearTimeout() {},
    fetch: async (url, options = {}) => {
      calls.push({url, options, body: options.body ? JSON.parse(options.body) : undefined});
      const data = await respond(url, options);
      return {
        ok: data.httpError ? false : true,
        status: data.httpError ?? 200,
        json: async () => data,
      };
    },
  });
  const script = new URL('../src/web/agent-connections.js', import.meta.url);
  assert.ok(fs.existsSync(script), '独立 agent-connections.js 尚未实现');
  vm.runInContext(fs.readFileSync(script, 'utf8'), context);
  return {
    get: id => elements.get(id),
    calls,
    events,
    respond: fn => {respond = fn;},
    async start() {
      await window.domReady?.();
      for (let index = 0; index < 12; index++) await Promise.resolve();
    },
    run: code => vm.runInContext(code, context),
  };
}

test('执行器页面提供独立 Agent 管理入口、分项证据和窄屏可滚动布局', () => {
  for (const id of [
    'agent-connections-manager',
    'agent-connections-list',
    'agent-connection-add',
    'agent-connection-editor',
    'agent-connection-form',
    'agent-connection-discovery',
    'agent-connection-import',
    'agent-connection-import-json',
    'agent-connection-name',
    'agent-connection-driver',
    'agent-connection-executable',
    'agent-connection-endpoint',
    'agent-connection-env-refs',
    'agent-connection-roles',
    'agent-connection-probe-start',
    'agent-connection-probe',
    'agent-connection-cancel-probe',
    'agent-connection-save',
    'agent-connection-status',
  ]) assert.ok(PAGE.includes(`id="${id}"`), `页面缺少 #${id}`);
  assert.match(PAGE, /src="\/agent-connections\.js"><\/script>/);
  assert.match(PAGE, /id="agent-connection-driver"[^>]*pattern="\[a-z0-9\]\[a-z0-9\._\\-\]\{0,63\}"/);
  assert.match(PAGE, /\.agent-manager-dialog\[open\]\{[^}]*display:flex[^}]*flex-direction:column[^}]*overflow:hidden/);
  assert.match(PAGE, /\.agent-manager-dialog>\.agent-connections-manager\{[^}]*flex:1[^}]*min-height:0/);
  assert.match(PAGE, /\.agent-manager-dialog>\.adapter-heading,\.agent-manager-dialog>#adapters,\.agent-manager-dialog>\.dialog-footer\{display:none\}/);
});

test('发现、检测、授权和保存形成闭环，保存前指纹来自实际探测报告', async () => {
  const b = browser();
  const descriptor = {
    schemaVersion: 1,
    displayName: '未来 Agent',
    kind: 'agent',
    enabled: true,
    allowedRoles: [],
    driverId: 'acp-stdio',
    transport: 'stdio',
    launch: {executable: 'C:\\工具\\future-agent.exe', args: [], envRefs: {}},
  };
  let savedBody;
  let saved = false;
  b.respond((url, options) => {
    if (url === '/api/agent-connections' && !options.method) return {
      connections: saved ? [{
        id: 'saved',
        revision: 1,
        displayName: '未来 Agent',
        kind: 'agent',
        enabled: true,
        allowedRoles: ['execute'],
        driverId: 'acp-stdio',
        transport: 'stdio',
        launch: {executable: descriptor.launch.executable, args: [], envRefNames: ['TOKEN']},
        probeEvidence: {status: 'handshake_ok', capabilities: {execute: {status: 'supported'}}},
      }] : [],
    };
    if (url === '/api/agent-discovery') return {
      candidates: [{
        candidateId: 'future',
        displayName: '未来 Agent',
        driverId: 'acp-stdio',
        transport: 'stdio',
        launch: descriptor.launch,
        evidenceLevel: 'discovered',
      }],
    };
    if (url === '/api/agent-connections/probe') return {
      probe: {
        probeId: 'a'.repeat(32),
        owner: 'probe-owner',
        descriptorFingerprint: 'b'.repeat(64),
        status: 'handshake_ok',
        protocol: 'acp',
        protocolVersion: 1,
        capabilities: {execute: {status: 'supported', evidenceLevel: 'handshake'}},
        authMethods: ['none'],
        agentCallCount: 0,
        installCount: 0,
        processReleased: true,
      },
    };
    if (url === '/api/agent-connections' && options.method === 'POST') {
      savedBody = JSON.parse(options.body);
      saved = true;
      return {connection: {id: 'saved', revision: 1, displayName: '未来 Agent', probeEvidence: {status: 'handshake_ok'}}};
    }
    if (url.startsWith('/api/agent-probes/')) return {probe: {status: 'handshake_ok', processReleased: true}};
    return {connections: []};
  });
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  await b.run('window.agisAgentConnections.discover()');
  const discoveryCall = b.calls.find(call => call.url === '/api/agent-discovery');
  assert.equal(Object.hasOwn(discoveryCall.body, 'pathEntries'), false);
  assert.match(b.get('agent-connection-discovery').innerHTML, /未来 Agent/);
  await b.run("window.agisAgentConnections.selectCandidate('future')");
  assert.equal(b.get('agent-connection-name').value, '未来 Agent');
  assert.equal(b.get('agent-connection-driver').value, 'acp-stdio');
  b.get('agent-connection-env-refs').value = 'TOKEN=env:AGENT_TOKEN';
  b.get('agent-connection-role-execute').checked = true;
  await b.run('window.agisAgentConnections.probe()');
  assert.match(b.get('agent-connection-status').textContent, /接口已连接/);
  assert.match(b.get('agent-connection-probe').innerHTML, /握手/);
  await b.run('window.agisAgentConnections.save()');
  assert.equal(savedBody.probeId, 'a'.repeat(32));
  assert.equal(savedBody.descriptorFingerprint, 'b'.repeat(64));
  assert.deepEqual(savedBody.connection.allowedRoles, ['execute']);
  assert.deepEqual(savedBody.connection.launch.envRefs, {TOKEN: 'env:AGENT_TOKEN'});
});

test('角色授权在探测后改变时要求重检，不能把旧探测指纹用于新授权', async () => {
  const b = browser();
  let saveCalls = 0;
  b.respond((url, options) => {
    if (url === '/api/agent-connections' && !options.method) return {connections: []};
    if (url === '/api/agent-connections/probe') return {
      probe: {
        probeId: 'a'.repeat(32),
        owner: 'probe-owner',
        descriptorFingerprint: 'b'.repeat(64),
        status: 'handshake_ok',
        processReleased: true,
      },
    };
    if (url === '/api/agent-connections' && options.method === 'POST') saveCalls++;
    return {connections: []};
  });
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  await b.run('window.agisAgentConnections.add()');
  b.get('agent-connection-name').value = '角色变更 Agent';
  b.get('agent-connection-executable').value = 'C:\\Tools\\agent.exe';
  await b.run('window.agisAgentConnections.probe()');
  b.get('agent-connection-role-execute').checked = true;
  await b.run('window.agisAgentConnections.save()');
  assert.equal(saveCalls, 0);
  assert.match(b.get('agent-connection-status').textContent, /重新检测/);

  const callsAfterProbe = b.calls.filter(call => call.url === '/api/agent-connections/probe').length;
  await b.run('window.agisAgentConnections.probe()');
  assert.equal(b.calls.filter(call => call.url === '/api/agent-connections/probe').length, callsAfterProbe + 1);
});

test('探测证据中的结构化授权方式显示名称，不显示 object Object', async () => {
  const b = browser();
  b.respond((url, options) => {
    if (url === '/api/agent-connections' && !options.method) return {connections: []};
    if (url === '/api/agent-connections/probe') return {
      probe: {
        probeId: 'a'.repeat(32),
        owner: 'probe-owner',
        descriptorFingerprint: 'b'.repeat(64),
        status: 'handshake_ok',
        protocol: 'acp',
        protocolVersion: 1,
        authMethods: [{id: 'none', name: 'No authentication'}],
        processReleased: true,
      },
    };
    return {connections: []};
  });
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  await b.run('window.agisAgentConnections.add()');
  b.get('agent-connection-name').value = '授权方式 Agent';
  b.get('agent-connection-executable').value = 'C:\\Tools\\agent.exe';
  await b.run('window.agisAgentConnections.probe()');
  assert.match(b.get('agent-connection-probe').innerHTML, /No authentication/);
  assert.doesNotMatch(b.get('agent-connection-probe').innerHTML, /\[object Object\]/);
});

test('保存后的授权与探测指纹保持一致', async () => {
  const b = browser();
  let savedBody;
  b.respond((url, options) => {
    if (url === '/api/agent-connections' && !options.method) return {connections: []};
    if (url === '/api/agent-connections/probe') return {
      probe: {
        probeId: 'a'.repeat(32),
        owner: 'probe-owner',
        descriptorFingerprint: 'b'.repeat(64),
        status: 'handshake_ok',
        processReleased: true,
      },
    };
    if (url === '/api/agent-connections' && options.method === 'POST') {
      savedBody = JSON.parse(options.body);
      return {connection: {id: 'saved', revision: 1, displayName: '授权一致 Agent', probeEvidence: {status: 'handshake_ok'}}};
    }
    return {connections: []};
  });
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  await b.run('window.agisAgentConnections.add()');
  b.get('agent-connection-name').value = '授权一致 Agent';
  b.get('agent-connection-executable').value = 'C:\\Tools\\agent.exe';
  b.get('agent-connection-role-execute').checked = true;
  await b.run('window.agisAgentConnections.probe()');
  await b.run('window.agisAgentConnections.save()');
  assert.equal(savedBody.probeId, 'a'.repeat(32));
  assert.equal(savedBody.descriptorFingerprint, 'b'.repeat(64));
  assert.deepEqual(savedBody.connection.allowedRoles, ['execute']);
});

test('编辑失败保留输入；取消探测确认前不报告已停止；迟到报告不能覆盖取消', async () => {
  const b = browser();
  let finishCancel;
  b.respond((url, options) => {
    if (url.endsWith('/cancel')) return new Promise(resolve => {finishCancel = resolve;});
    if (url.startsWith('/api/agent-connections/') && options.method === 'PATCH')
      return {httpError: 409, error: '连接已由另一窗口修改'};
    return {connections: []};
  });
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  b.run('window.agisAgentConnections.setEditing({id:"a",revision:1,displayName:"原名称",kind:"agent",enabled:true,allowedRoles:[],driverId:"acp-stdio",transport:"stdio",launch:{executable:"C:\\\\Tools\\\\agent.exe",args:[],envRefNames:[]}})');
  b.run('window.agisAgentConnections.renderEditor()');
  b.get('agent-connection-name').value = '保留的修改';
  await b.run('window.agisAgentConnections.save()');
  assert.equal(b.get('agent-connection-name').value, '保留的修改');
  assert.match(b.get('agent-connection-status').textContent, /另一窗口/);
  b.run(`window.agisAgentConnections.setProbe({probeId:'${'c'.repeat(32)}',owner:'owner',status:'probing'})`);
  const pending = b.run('window.agisAgentConnections.cancelProbe()');
  assert.match(b.get('agent-connection-status').textContent, /等待确认/);
  finishCancel({cancel: {requested: true, acknowledged: true, confirmed: false}});
  await pending;
  assert.match(b.get('agent-connection-status').textContent, /尚未确认/);
  assert.equal(b.run('window.agisAgentConnections.getProbe().status'), 'cancelling');
});

test('声明式导入不执行描述代码，角色随类型联动，环境引用只接受主机引用', async () => {
  const b = browser();
  b.respond(url => url === '/api/agent-connections' ? {connections: []} : {connections: []});
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  b.run('window.agisAgentConnections.add()');
  b.get('agent-connection-import-json').value = JSON.stringify({
    schemaVersion: 1,
    displayName: '导入的未来 Agent',
    kind: 'agent',
    enabled: true,
    allowedRoles: ['execute'],
    driverId: 'future-protocol',
    transport: 'stdio',
    launch: {
      executable: 'C:\\工具\\future-agent.exe',
      args: ['--stdio'],
      envRefs: {TOKEN: 'credential:future-login'},
    },
  });
  await b.run('window.agisAgentConnections.importDescriptor()');
  assert.equal(b.get('agent-connection-name').value, '导入的未来 Agent');
  assert.equal(b.get('agent-connection-driver').value, 'future-protocol');
  assert.equal(b.get('agent-connection-env-refs').value, 'TOKEN=credential:future-login');
  assert.equal(b.calls.some(call => call.url.endsWith('/probe') || call.options.method), false);

  b.get('agent-connection-kind').value = 'tool_service';
  b.run('window.agisAgentConnections.syncKind()');
  assert.equal(b.get('agent-connection-role-execute').checked, false);
  assert.equal(b.get('agent-connection-role-verify').checked, false);
  assert.equal(b.get('agent-connection-role-execute').disabled, true);
  assert.equal(b.get('agent-connection-role-verify').disabled, true);

  b.get('agent-connection-kind').value = 'agent';
  b.run('window.agisAgentConnections.syncKind()');
  assert.equal(b.get('agent-connection-role-execute').disabled, false);
  b.get('agent-connection-env-refs').value = 'TOKEN=plain-private-value';
  assert.match(b.run('window.agisAgentConnections.validateCurrent()'), /环境变量/);
});

test('尚未保存的连接为探测生成稳定临时候选身份，保存时不会提交该身份', async () => {
  const b = browser();
  let firstProbe;
  let secondProbe;
  let savedBody;
  b.respond((url, options) => {
    if (url === '/api/agent-connections' && !options.method) return {connections: []};
    if (url === '/api/agent-connections/probe') {
      const body = JSON.parse(options.body);
      if (!firstProbe) firstProbe = body;
      else secondProbe = body;
      return {
        probe: {
          probeId: 'a'.repeat(32),
          owner: 'probe-owner',
          descriptorFingerprint: 'b'.repeat(64),
          status: 'handshake_ok',
          processReleased: true,
        },
      };
    }
    if (url === '/api/agent-connections' && options.method === 'POST') {
      savedBody = JSON.parse(options.body);
      return {connection: {id: 'saved', revision: 1, displayName: '临时候选', probeEvidence: {status: 'handshake_ok'}}};
    }
    return {connections: []};
  });
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  await b.run('window.agisAgentConnections.add()');
  b.get('agent-connection-name').value = '临时候选';
  b.get('agent-connection-driver').value = 'acp-stdio';
  b.get('agent-connection-transport').value = 'stdio';
  b.get('agent-connection-executable').value = 'C:\\Tools\\agent.exe';
  await b.run('window.agisAgentConnections.probe()');
  await b.run('window.agisAgentConnections.probe()');
  assert.match(firstProbe.descriptor.id, /^candidate-[a-f0-9]{32}$/);
  assert.equal(firstProbe.descriptor.revision, 1);
  assert.equal(secondProbe.descriptor.id, firstProbe.descriptor.id);
  await b.run('window.agisAgentConnections.save()');
  assert.equal(Object.hasOwn(savedBody.connection, 'id'), false);
  assert.equal(Object.hasOwn(savedBody.connection, 'revision'), false);
});

test('编辑现有连接时未填写新环境引用会保留引用，而不是提交空对象清除凭证', async () => {
  const b = browser();
  let patchBody;
  b.respond((url, options) => {
    if (url === '/api/agent-connections') return {
      connections: [{
        id: 'existing',
        revision: 2,
        displayName: '已有 Agent',
        kind: 'agent',
        enabled: true,
        allowedRoles: ['execute'],
        driverId: 'acp-stdio',
        transport: 'stdio',
        launch: {executable: 'C:\\Tools\\agent.exe', args: [], envRefNames: ['TOKEN']},
        probeEvidence: {
          probeId: 'd'.repeat(32),
          descriptorFingerprint: 'e'.repeat(64),
          status: 'handshake_ok',
        },
      }],
    };
    if (url.startsWith('/api/agent-connections/') && options.method === 'PATCH') {
      patchBody = JSON.parse(options.body);
      return {connection: {id: 'existing', revision: 3, displayName: '已有 Agent'}};
    }
    return {connections: []};
  });
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  b.run("window.agisAgentConnections.edit('existing')");
  assert.match(PAGE, /id="agent-connection-env-refs"[^>]*placeholder="[^"]*留空保留/);
  await b.run('window.agisAgentConnections.save()');
  assert.equal(Object.hasOwn(patchBody.launch, 'envRefs'), false);
  assert.equal(patchBody.probeId, 'd'.repeat(32));
  assert.equal(patchBody.descriptorFingerprint, 'e'.repeat(64));
});

test('服务重启后从连接 API 重新读取列表，删除使用当前修订且等待明确确认', async () => {
  const b = browser();
  b.respond(url => url === '/api/agent-connections' ? {
    connections: [{id: 'persisted', revision: 3, displayName: '重启后仍在', kind: 'agent', enabled: true,
      allowedRoles: ['verify'], driverId: 'acp-stdio', transport: 'stdio',
      launch: {executable: 'agent.exe', args: [], envRefNames: []}, probeEvidence: {status: 'handshake_ok'}}],
  } : {connection: {id: 'persisted', revision: 4, deleted: true}});
  await b.start();
  await b.run('window.agisAgentConnections.open()');
  assert.match(b.get('agent-connections-list').innerHTML, /重启后仍在/);
  b.run("window.agisAgentConnections.requestDelete('persisted')");
  assert.match(b.get('agent-connection-status').textContent, /删除/);
  assert.equal(b.calls.some(call => call.options.method === 'DELETE'), false);
  await b.run('window.agisAgentConnections.confirmDelete()');
  const removed = b.calls.find(call => call.options.method === 'DELETE');
  assert.equal(removed.url, '/api/agent-connections/persisted');
  assert.deepEqual(removed.body, {expectedRevision: 3});
});
