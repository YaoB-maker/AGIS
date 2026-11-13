import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {startServer} from '../src/web/server.mjs';
import {createAgentConnectionsApi} from '../src/web/agent-connections-api.mjs';

function fixture(t, options = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-agent-http-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  return {cwd, options};
}

async function server(t, {cwd, options}) {
  const result = await startServer({cwd, port: 0, ...options});
  t.after(async () => {
    result.server.closeAllConnections();
    await new Promise(resolve => result.server.close(resolve));
  });
  return result;
}

function connection(patch = {}) {
  return {
    schemaVersion: 1,
    displayName: '待检测 Agent',
    kind: 'agent',
    enabled: true,
    allowedRoles: [],
    driverId: 'acp-stdio',
    transport: 'stdio',
    launch: {executable: process.execPath, args: ['agent.mjs'], envRefs: {}},
    ...patch,
  };
}

async function request(base, route, {method = 'GET', body, headers = {}} = {}) {
  const response = await fetch(base + route, {
    method,
    headers: {...(body === undefined ? {} : {'Content-Type': 'application/json'}), ...headers},
    ...(body === undefined ? {} : {body: typeof body === 'string' ? body : JSON.stringify(body)}),
  });
  const text = await response.text();
  let data = null;
  try {data = text ? JSON.parse(text) : null;} catch {data = text;}
  return {status: response.status, headers: response.headers, body: data};
}

async function rawRequest(base, route, {method = 'GET', body, headers = {}} = {}) {
  const target = new URL(route, base);
  return new Promise((resolve, reject) => {
    const req = http.request(target, {method, headers}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try {data = text ? JSON.parse(text) : null;} catch {data = text;}
        resolve({status: res.statusCode, headers: res.headers, body: data});
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('连接 API 以 expectedRevision 增改、禁用和删除，目录即时刷新且响应不泄露启动环境', async t => {
  const f = fixture(t);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;

  const created = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: connection({
      displayName: '同名 Agent',
      credentialRef: 'credential:private-login',
      launch: {executable: process.execPath, args: ['agent.mjs'], envRefs: {TOKEN: 'env:PRIVATE_TOKEN'}},
    }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.connection.revision, 1);
  assert.deepEqual(created.body.connection.launch, {
    executable: process.execPath,
    args: ['agent.mjs'],
    envRefNames: ['TOKEN'],
  });
  assert.equal(created.body.connection.credentialRef, undefined);
  assert.doesNotMatch(JSON.stringify(created.body), /private-login|PRIVATE_TOKEN|env:PRIVATE_TOKEN/);

  const second = await request(base, '/api/agent-connections', {method: 'POST', body: connection({displayName: '同名 Agent'})});
  assert.equal(second.status, 201);
  assert.notEqual(second.body.connection.id, created.body.connection.id);

  const id = created.body.connection.id;
  const stale = await request(base, `/api/agent-connections/${id}`, {
    method: 'PATCH',
    body: {expectedRevision: 99, displayName: '不应保存'},
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.reason, 'revision_conflict');

  const edited = await request(base, `/api/agent-connections/${id}`, {
    method: 'PATCH',
    body: {expectedRevision: 1, displayName: '已编辑', allowedRoles: ['execute']},
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.connection.revision, 2);

  const listed = await request(base, '/api/agent-connections');
  assert.deepEqual(listed.body.connections.map(item => item.displayName), ['已编辑', '同名 Agent']);
  assert.ok(listed.body.connections.every(item => item.launch?.envRefs === undefined));

  const disabled = await request(base, `/api/agent-connections/${id}`, {
    method: 'PATCH',
    body: {expectedRevision: 2, enabled: false},
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.connection.enabled, false);

  const removed = await request(base, `/api/agent-connections/${id}`, {
    method: 'DELETE',
    body: {expectedRevision: 3},
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.connection.deleted, true);
  assert.deepEqual((await request(base, '/api/agent-connections')).body.connections.map(item => item.displayName), ['同名 Agent']);

  const tombstone = await request(base, `/api/agent-connections?includeDeleted=true`);
  assert.equal(tombstone.body.connections.length, 2);
  assert.equal(tombstone.body.connections.find(item => item.id === id).deleted, true);
});

test('探测可在保存前运行，重复请求复用 probeId，报告绑定相同描述指纹且不启动业务任务', async t => {
  const f = fixture(t);
  const script = path.join(f.cwd, 'agent.cjs');
  const marker = path.join(f.cwd, 'business-ran');
  fs.writeFileSync(script, `
    setTimeout(() => {
      if (process.argv[2] === '--version') {
        console.log(JSON.stringify({protocol:'acp',protocolVersion:1,agentInfo:{name:'fixture'},capabilities:{resume:true}}));
      } else if (process.argv[2] === '--help') {
        console.log('metadata only');
      } else {
        require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad');
      }
    }, 100);
  `);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const missingBefore = await request(base, '/api/agent-probes/00000000000000000000000000000000/cancel', {
    method: 'POST',
    body: {owner: 'owner'},
  });
  assert.equal(missingBefore.status, 404);
  assert.equal(fs.existsSync(path.join(f.cwd, '.agis', 'agent-connections', 'probes')), false);
  const descriptor = connection({
    id: 'candidate-before-save',
    revision: 1,
    displayName: '保存前探测',
    launch: {executable: process.execPath, args: [script], envRefs: {}},
  });

  const first = await request(base, '/api/agent-connections/probe', {
    method: 'POST',
    body: {descriptor},
  });
  assert.equal(first.status, 202);
  assert.match(first.body.probe.probeId, /^[a-f0-9]{32}$/);
  assert.equal(first.body.probe.descriptor, undefined);
  const persistedProbe = JSON.parse(fs.readFileSync(path.join(f.cwd, '.agis', 'agent-connections', 'probes',
    `${first.body.probe.probeId}.api.json`), 'utf8'));
  assert.equal(persistedProbe.descriptor.id, descriptor.id);
  const repeated = await request(base, '/api/agent-connections/probe', {
    method: 'POST',
    body: {descriptor},
  });
  assert.equal(repeated.status, 202);
  assert.equal(repeated.body.probe.probeId, first.body.probe.probeId);

  let report;
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await request(base, `/api/agent-probes/${first.body.probe.probeId}`);
    report = response.body.probe;
    if (!['queued', 'probing'].includes(report.status)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(report.status, 'handshake_ok', JSON.stringify(report));
  assert.equal(report.descriptorFingerprint, first.body.probe.descriptorFingerprint);
  assert.equal(report.agentCallCount, 0);
  assert.equal(report.installCount, 0);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual((await request(base, '/api/agent-connections')).body.connections, []);
});

test('保存连接时绑定已完成探测，探测描述改变后旧证据不能写入', async t => {
  const f = fixture(t);
  const script = path.join(f.cwd, 'handshake-agent.cjs');
  fs.writeFileSync(script, `
    if (process.argv[2] === '--version')
      console.log(JSON.stringify({protocol:'acp',protocolVersion:1,agentInfo:{name:'saved-agent'},capabilities:{execute:'supported'}}));
  `);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const descriptor = connection({
    id: 'candidate-to-save',
    revision: 1,
    displayName: '保存前检测 Agent',
    launch: {executable: process.execPath, args: [script], envRefs: {}},
  });
  const started = await request(base, '/api/agent-connections/probe', {
    method: 'POST',
    body: {descriptor},
  });
  assert.equal(started.status, 202);
  let report;
  for (let attempt = 0; attempt < 100; attempt++) {
    report = (await request(base, `/api/agent-probes/${started.body.probe.probeId}`)).body.probe;
    if (!['queued', 'probing'].includes(report.status)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(report.status, 'handshake_ok', JSON.stringify(report));

  const saved = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: {
      connection: descriptor,
      probeId: started.body.probe.probeId,
      descriptorFingerprint: started.body.probe.descriptorFingerprint,
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved));
  assert.equal(saved.body.connection.probeEvidence.status, 'handshake_ok');
  assert.equal(saved.body.connection.probeEvidence.owner, undefined);
  assert.match(saved.body.connection.probeEvidence.descriptorFingerprint, /^[a-f0-9]{64}$/);

  const changed = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: {
      connection: {...descriptor, displayName: '已改变'},
      probeId: started.body.probe.probeId,
      descriptorFingerprint: started.body.probe.descriptorFingerprint,
    },
  });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.reason, 'probe_descriptor_changed');
});

test('编辑连接时可绑定当前修订的新探测，描述变化后旧证据不能覆盖', async t => {
  const f = fixture(t);
  const script = path.join(f.cwd, 'edited-handshake-agent.cjs');
  fs.writeFileSync(script, `
    if (process.argv[2] === '--version')
      console.log(JSON.stringify({protocol:'acp',protocolVersion:1,agentInfo:{name:'edited-agent'},capabilities:{execute:'supported'}}));
  `);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const descriptor = connection({
    displayName: '编辑前 Agent',
    launch: {executable: process.execPath, args: [script], envRefs: {}},
  });
  const created = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: descriptor,
  });
  assert.equal(created.status, 201);
  const current = {
    ...descriptor,
    id: created.body.connection.id,
    revision: created.body.connection.revision,
    displayName: '编辑后 Agent',
  };
  const started = await request(base, '/api/agent-connections/probe', {
    method: 'POST',
    body: {descriptor: current},
  });
  assert.equal(started.status, 202);
  let report;
  for (let attempt = 0; attempt < 100; attempt++) {
    report = (await request(base, `/api/agent-probes/${started.body.probe.probeId}`)).body.probe;
    if (!['queued', 'probing'].includes(report.status)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(report.status, 'handshake_ok', JSON.stringify(report));

  const edited = await request(base, `/api/agent-connections/${current.id}`, {
    method: 'PATCH',
    body: {
      expectedRevision: current.revision,
      displayName: current.displayName,
      probeId: started.body.probe.probeId,
      descriptorFingerprint: started.body.probe.descriptorFingerprint,
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited));
  assert.equal(edited.body.connection.revision, 2);
  assert.equal(edited.body.connection.displayName, '编辑后 Agent');
  assert.equal(edited.body.connection.probeEvidence.status, 'handshake_ok');
  assert.equal(edited.body.connection.probeEvidence.owner, undefined);

  const stale = await request(base, `/api/agent-connections/${current.id}`, {
    method: 'PATCH',
    body: {
      expectedRevision: 2,
      displayName: '再次修改',
      probeId: started.body.probe.probeId,
      descriptorFingerprint: started.body.probe.descriptorFingerprint,
    },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.reason, 'probe_descriptor_changed');
  assert.equal((await request(base, '/api/agent-connections')).body.connections[0].revision, 2);
});

test('已有连接重新探测时省略envRefs仍使用已保存引用，探测和保存指纹一致', async t => {
  const f = fixture(t);
  const script = path.join(f.cwd, 'env-ref-agent.cjs');
  fs.writeFileSync(script, `
    if (process.argv[2] === '--version')
      console.log(JSON.stringify({protocol:'acp',protocolVersion:1,agentInfo:{name:'env-ref-agent'},capabilities:{execute:'supported'}}));
  `);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const descriptor = connection({
    displayName: '保留环境引用 Agent',
    launch: {executable: process.execPath, args: [script], envRefs: {TOKEN: 'env:AGENT_TOKEN'}},
  });
  const created = await request(base, '/api/agent-connections', {method: 'POST', body: descriptor});
  assert.equal(created.status, 201);
  const current = {
    ...descriptor,
    id: created.body.connection.id,
    revision: created.body.connection.revision,
    launch: {executable: process.execPath, args: [script]},
  };
  const started = await request(base, '/api/agent-connections/probe', {
    method: 'POST',
    body: {descriptor: current},
  });
  assert.equal(started.status, 202, JSON.stringify(started));
  const persisted = JSON.parse(fs.readFileSync(path.join(f.cwd, '.agis', 'agent-connections', 'probes',
    `${started.body.probe.probeId}.api.json`), 'utf8'));
  assert.deepEqual(persisted.descriptor.launch.envRefs, {TOKEN: 'env:AGENT_TOKEN'});

  let report;
  for (let attempt = 0; attempt < 100; attempt++) {
    report = (await request(base, `/api/agent-probes/${started.body.probe.probeId}`)).body.probe;
    if (!['queued', 'probing'].includes(report.status)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(report.status, 'handshake_ok', JSON.stringify(report));

  const edited = await request(base, `/api/agent-connections/${current.id}`, {
    method: 'PATCH',
    body: {
      expectedRevision: current.revision,
      displayName: current.displayName,
      launch: current.launch,
      probeId: started.body.probe.probeId,
      descriptorFingerprint: started.body.probe.descriptorFingerprint,
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited));
  assert.deepEqual(edited.body.connection.launch.envRefNames, ['TOKEN']);
  assert.equal(edited.body.connection.probeEvidence.descriptorFingerprint,
    started.body.probe.descriptorFingerprint);
});

test('探测描述指纹变化不能复用旧探测，进程队列仍限制为两个', async t => {
  const f = fixture(t);
  const markerDir = path.join(f.cwd, 'markers');
  fs.mkdirSync(markerDir);
  const script = path.join(f.cwd, 'slow-agent.cjs');
  fs.writeFileSync(script, `
    const fs = require('fs');
    const path = require('path');
    fs.writeFileSync(path.join(${JSON.stringify(markerDir)}, process.pid + '.started'), 'yes');
    setInterval(() => {}, 1000);
  `);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const descriptor = connection({
    id: 'queue-candidate',
    revision: 1,
    launch: {executable: process.execPath, args: [script], envRefs: {}},
  });
  const first = await request(base, '/api/agent-connections/probe', {method: 'POST', body: {descriptor}});
  assert.equal(first.status, 202);
  const mismatch = await request(base, '/api/agent-connections/probe', {
    method: 'POST',
    body: {descriptor, descriptorFingerprint: '0'.repeat(64)},
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.reason, 'probe_descriptor_changed');

  const more = await Promise.all([2, 3].map(index => request(base, '/api/agent-connections/probe', {
    method: 'POST',
    body: {descriptor: {...descriptor, id: `queue-candidate-${index}`}},
  })));
  assert.ok(more.every(item => item.status === 202), JSON.stringify(more));
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.ok(fs.readdirSync(markerDir).length <= 2);

  for (const probe of [first.body.probe, ...more.map(item => item.body.probe)]) {
    const cancelled = await request(base, `/api/agent-probes/${probe.probeId}/cancel`, {
      method: 'POST',
      body: {owner: probe.owner},
    });
    assert.equal(cancelled.status, 202, JSON.stringify(cancelled));
  }
  await new Promise(resolve => setTimeout(resolve, 100));
});

test('取消绑定 probeId 和所有者，重复取消返回原回执，未知探测不能伪造取消成功', async t => {
  const f = fixture(t);
  const script = path.join(f.cwd, 'slow-agent.cjs');
  fs.writeFileSync(script, `
    require('fs').writeFileSync(${JSON.stringify(path.join(f.cwd, 'started'))}, 'yes');
    setInterval(() => {}, 1000);
  `);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const descriptor = connection({
    id: 'slow-probe',
    revision: 1,
    launch: {executable: process.execPath, args: [script], envRefs: {}},
  });
  const started = await request(base, '/api/agent-connections/probe', {method: 'POST', body: {descriptor}});
  assert.equal(started.status, 202);
  const probeId = started.body.probe.probeId;
  for (let attempt = 0; attempt < 100 && !fs.existsSync(path.join(f.cwd, 'started')); attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(path.join(f.cwd, 'started')), true);

  const wrongOwner = await request(base, `/api/agent-probes/${probeId}/cancel`, {
    method: 'POST',
    body: {owner: 'different-owner'},
  });
  assert.equal(wrongOwner.status, 403);
  assert.equal(wrongOwner.body.reason, 'probe_owner_mismatch');

  const owner = started.body.probe.owner;
  const cancelled = await request(base, `/api/agent-probes/${probeId}/cancel`, {
    method: 'POST',
    body: {owner},
  });
  assert.equal(cancelled.status, 202);
  assert.equal(cancelled.body.cancel.requested, true);
  const repeated = await request(base, `/api/agent-probes/${probeId}/cancel`, {
    method: 'POST',
    body: {owner},
  });
  assert.equal(repeated.status, 202);
  assert.deepEqual(repeated.body.cancel, cancelled.body.cancel);

  let report;
  for (let attempt = 0; attempt < 100; attempt++) {
    report = (await request(base, `/api/agent-probes/${probeId}`)).body.probe;
    if (report.status === 'cancelled') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(report.status, 'cancelled', JSON.stringify(report));
  assert.equal(report.cancelReceipt.confirmed, true);

  const missing = await request(base, '/api/agent-probes/00000000000000000000000000000000/cancel', {
    method: 'POST',
    body: {owner: 'owner'},
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.cancel, undefined);
});

test('进程释放未确认时取消保持 unknown 且回执不能标记成功', async t => {
  const f = fixture(t);
  let releaseRun;
  let runStarted;
  const started = new Promise(resolve => {runStarted = resolve;});
  const descriptor = connection({id: 'release-unknown', revision: 1});
  const planValue = {
    probeId: 'a'.repeat(32),
    owner: 'probe-owner',
    connectionId: descriptor.id,
    descriptorRevision: 1,
    descriptorFingerprint: 'b'.repeat(64),
    driverId: descriptor.driverId,
    driverVersion: '1.0.0',
    fingerprintInput: descriptor,
  };
  const api = createAgentConnectionsApi({
    cwd: f.cwd,
    store: {
      listConnections: () => [],
      createConnection: value => value,
      updateConnection: () => null,
      removeConnection: () => null,
    },
    plan: () => planValue,
    run: () => {
      runStarted();
      return new Promise(resolve => {releaseRun = resolve;});
    },
    cancel: async () => ({
      requested: true,
      acknowledged: true,
      evidence: 'process_exit_unconfirmed',
    }),
  });
  t.after(() => api.close());
  const handle = (method, route, body) => api.handle({
    url: new URL(route, 'http://127.0.0.1'),
    req: {method},
    readJson: async () => body,
    json: (status, payload) => ({status, payload}),
  });

  const queued = await handle('POST', '/api/agent-connections/probe', {descriptor});
  assert.equal(queued.status, 202);
  await started;
  const cancelled = await handle('POST', `/api/agent-probes/${planValue.probeId}/cancel`, {owner: planValue.owner});
  assert.equal(cancelled.status, 202);
  assert.equal(cancelled.payload.cancel.confirmed, false);
  releaseRun({
    probeId: planValue.probeId,
    connectionId: descriptor.id,
    descriptorRevision: 1,
    descriptorFingerprint: planValue.descriptorFingerprint,
    status: 'failed',
    reasonCode: 'probe_failed',
    processReleased: false,
  });
  await new Promise(resolve => setImmediate(resolve));

  const result = await handle('GET', `/api/agent-probes/${planValue.probeId}`);
  assert.equal(result.payload.probe.status, 'unknown');
  assert.equal(result.payload.probe.reasonCode, 'process_release_unconfirmed');
  assert.equal(result.payload.probe.cancelReceipt.confirmed, false);
});

test('跨站表单、伪 Host/Origin、非 JSON 和合成凭证在写存储或启动进程前被拒绝', async t => {
  const f = fixture(t);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const descriptor = connection({
    id: 'attack',
    revision: 1,
    launch: {executable: process.execPath, args: ['--api-key', 'synthetic-private-value'], envRefs: {}},
  });

  const crossSite = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: JSON.stringify(connection()),
    headers: {'Content-Type': 'text/plain'},
  });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.body.reason, 'untrusted_request');

  const crossOrigin = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: connection(),
    headers: {Origin: 'https://attacker.example'},
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.body.reason, 'untrusted_origin');

  const forgedHost = await rawRequest(base, '/api/agent-connections', {
    method: 'POST',
    body: JSON.stringify(connection()),
    headers: {'Content-Type': 'application/json', Host: 'attacker.example'},
  });
  assert.equal(forgedHost.status, 403);
  assert.equal(forgedHost.body.reason, 'untrusted_host');

  const forgedOrigin = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: connection(),
    headers: {Origin: `http://127.0.0.1:${port + 1}`},
  });
  assert.equal(forgedOrigin.status, 403);
  assert.equal(forgedOrigin.body.reason, 'untrusted_origin');

  const credential = await request(base, '/api/agent-connections/probe', {
    method: 'POST',
    body: {descriptor},
  });
  assert.equal(credential.status, 400);
  assert.equal(credential.body.reason, 'inline_credential');
  for (const field of [
    {displayName:'sk-'+'synthetic'.repeat(4)},
    {driverVersion:'Bearer synthetic-token'},
    {profileRef:'api_key=synthetic-private-value'},
    {launch:{executable:'Authorization: Bearer synthetic-private-value',args:[]}},
    {transport:'http',launch:undefined,endpoint:'http://127.0.0.1:1/sk-'+'synthetic'.repeat(4)},
  ]) {
    const response = await request(base, '/api/agent-connections/probe', {
      method: 'POST',
      body: {descriptor:{...connection(),id:'credential-field',revision:1,...field}},
    });
    assert.equal(response.status, 400, JSON.stringify(response));
    assert.equal(response.body.reason, 'inline_credential');
  }
  const queryCredential = await request(base, '/api/agent-connections?token=synthetic-private-value', {
    method: 'POST',
    body: connection(),
  });
  assert.equal(queryCredential.status, 400);
  assert.equal(queryCredential.body.reason, 'invalid_request_url');
  const malformed = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: '{invalid',
  });
  assert.equal(malformed.status, 400);
  assert.equal(fs.existsSync(path.join(f.cwd, '.agis', 'agent-connections', 'connections.json')), false);
  assert.deepEqual(fs.existsSync(path.join(f.cwd, '.agis', 'agent-connections', 'probes'))
    ? fs.readdirSync(path.join(f.cwd, '.agis', 'agent-connections', 'probes')) : [], []);
});

test('合法 WebView2 同源通道可写，凭证不出现在 URL、日志和公开目录', async t => {
  const f = fixture(t);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const response = await request(base, '/api/agent-connections', {
    method: 'POST',
    body: connection({
      credentialRef: 'credential:desktop-login',
      launch: {executable: process.execPath, args: [], envRefs: {TOKEN: 'credential:desktop-token'}},
    }),
    headers: {Origin: base},
  });
  assert.equal(response.status, 201);
  assert.doesNotMatch(JSON.stringify(response.body), /desktop-login|desktop-token/);
  const listed = await request(base, '/api/agent-connections');
  assert.doesNotMatch(JSON.stringify(listed.body), /desktop-login|desktop-token/);
  const persisted = fs.readFileSync(path.join(f.cwd, '.agis', 'agent-connections', 'connections.json'), 'utf8');
  assert.match(persisted, /credential:desktop-login/);
  assert.doesNotMatch(JSON.stringify(listed.body), /PRIVATE_TOKEN/);
});

test('本机候选发现只扫描元数据，不接受路径穿越的目录或目录项', async t => {
  const f = fixture(t);
  const install = path.join(f.cwd, '本机 Agent');
  fs.mkdirSync(install);
  const marker = path.join(f.cwd, 'discovery-executed');
  fs.writeFileSync(path.join(install, 'future-agent.cmd'),
    `@echo off\r\nnode -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad')"\r\n`);
  const {port} = await server(t, f);
  const base = `http://127.0.0.1:${port}`;
  const found = await request(base, '/api/agent-discovery', {
    method: 'POST',
    body: {
      roots: [install],
      pathEntries: [],
      catalog: [{id: 'future-agent', displayName: '未来 Agent', command: 'future-agent.cmd', driverId: 'future-protocol'}],
    },
  });
  assert.equal(found.status, 200);
  assert.equal(found.body.candidates.length, 1);
  assert.equal(found.body.candidates[0].evidenceLevel, 'discovered');
  assert.equal(fs.existsSync(marker), false);

  for (const body of [
    {roots: ['..\\outside'], pathEntries: [], catalog: []},
    {roots: [install], pathEntries: [], catalog: [{command: '../future-agent.cmd'}]},
  ]) {
    const response = await request(base, '/api/agent-discovery', {method: 'POST', body});
    assert.equal(response.status, 400);
  }
  assert.equal(fs.existsSync(marker), false);
});
