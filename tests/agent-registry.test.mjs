import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createConnectionStore} from '../src/agents/connection-store.mjs';
import {createAgentRegistry} from '../src/agents/registry.mjs';
import {createDriverRegistry} from '../src/agents/driver-registry.mjs';
import {getAdapter, migrateLegacyAdapterId} from '../src/adapters/registry.mjs';
import {selectModelCandidate} from '../src/model-routing.mjs';

const base = patch => ({
  schemaVersion: 1,
  displayName: 'Local Agent',
  kind: 'agent',
  enabled: true,
  allowedRoles: ['execute'],
  driverId: 'acp-stdio',
  driverVersion: '1',
  transport: 'stdio',
  launch: {executable: process.execPath, args: ['agent.mjs'], envRefs: {TOKEN: 'env:TOKEN'}},
  ...patch,
});

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-agent-registry-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  return cwd;
}

function setup(t) {
  const cwd = workspace(t);
  const store = createConnectionStore({cwd});
  const registry = createAgentRegistry({store});
  return {cwd, store, registry};
}

function setHostEvidence(cwd, id, probeEvidence) {
  const file = path.join(cwd, '.agis', 'agent-connections', 'connections.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  const entry = record.connections.find(item => item.id === id);
  entry.revision += 1;
  entry.probeEvidence = probeEvidence;
  entry.updatedAt = '2026-11-13T00:00:00.000Z';
  fs.writeFileSync(file, JSON.stringify(record));
}

test('two unknown brands using the same protocol appear without registry changes', t => {
  const {store, registry} = setup(t);
  const first = store.createConnection(base({displayName: 'Brand A'}));
  const second = store.createConnection(base({displayName: 'Brand B'}));
  const listed = registry.listAgentCapabilities({userId: 'local-user'});
  assert.deepEqual(listed.map(item => item.id), [first.id, second.id]);
  assert.ok(listed.every(item => item.driverId === 'acp-stdio'));
  assert.ok(listed.every(item => item.qualification.execute === 'eligible'));
});

test('public directory strips credentials and raw launch environment', t => {
  const {store, registry} = setup(t);
  const created = store.createConnection(base({
    credentialRef: 'credential:agent-login',
    launch: {
      executable: 'C:/private/agent.exe',
      args: ['--profile', 'secret-profile'],
      envRefs: {TOKEN: 'env:PRIVATE_TOKEN'},
    },
  }));
  const [entry] = registry.listAgentCapabilities({userId: 'local-user'});
  assert.equal(entry.id, created.id);
  assert.equal(entry.revision, created.revision);
  assert.equal(entry.credentialPresent, true);
  assert.equal(entry.launch, undefined);
  assert.doesNotMatch(JSON.stringify(entry), /private|PRIVATE_TOKEN|agent-login|secret-profile/i);
});

test('editing, disabling, deleting and recreating update the directory immediately', t => {
  const {store, registry} = setup(t);
  const created = store.createConnection(base());
  const edited = store.updateConnection(created.id, 1, {displayName: 'Renamed'});
  assert.equal(registry.listAgentCapabilities({userId: 'local-user'})[0].displayName, 'Renamed');
  assert.equal(registry.listAgentCapabilities({userId: 'local-user'})[0].revision, edited.revision);

  const disabled = store.disableConnection(created.id, edited.revision);
  assert.equal(registry.listAgentCapabilities({userId: 'local-user'}).length, 0);
  assert.throws(() => registry.freezeConnection(created.id, disabled.revision, {role: 'execute'}),
    error => error.code === 'connection_disabled');

  const removed = store.removeConnection(created.id, disabled.revision);
  assert.throws(() => registry.freezeConnection(created.id, removed.revision, {role: 'execute'}),
    error => error.code === 'connection_deleted');
  assert.equal(registry.listAgentCapabilities({userId: 'local-user'}, {includeDeleted: true})
    .find(item => item.id === created.id).deleted, true);
});

test('an active snapshot keeps its exact revision when the connection is edited', t => {
  const {store, registry} = setup(t);
  const created = store.createConnection(base({allowedRoles: ['execute'], driverVersion: '1'}));
  const snapshot = registry.freezeConnection(created.id, created.revision, {role: 'execute'});
  store.updateConnection(created.id, created.revision, {
    displayName: 'Changed',
    allowedRoles: ['verify'],
    driverVersion: '2',
    launch: {executable: process.execPath, args: ['different.mjs'], envRefs: {}},
  });
  assert.equal(snapshot.revision, 1);
  assert.deepEqual(snapshot.allowedRoles, ['execute']);
  assert.equal(snapshot.displayName, 'Local Agent');
  assert.equal(snapshot.driverVersion, '1');
  assert.equal(snapshot.driverId, 'acp-stdio');
  assert.equal(snapshot.connection.launch.args[0], 'agent.mjs');
  assert.equal(snapshot.connection.allowedRoles.includes('execute'), true);
  assert.match(snapshot.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(registry.getSnapshot(snapshot.snapshotId).fingerprint, snapshot.fingerprint);
  assert.equal(Object.isFrozen(snapshot), true);
});

test('revision mismatch and unknown drivers fail before producing a snapshot', t => {
  const {store, registry} = setup(t);
  const created = store.createConnection(base());
  store.updateConnection(created.id, 1, {displayName: 'Revision 2'});
  assert.throws(() => registry.freezeConnection(created.id, 1, {role: 'execute'}),
    error => error.code === 'revision_conflict');

  const future = store.createConnection(base({driverId: 'future-protocol'}));
  assert.throws(() => registry.freezeConnection(future.id, future.revision, {role: 'execute'}),
    error => error.code === 'driver_unavailable');
});

test('a capable agent without role authorization is still rejected', t => {
  const {cwd, store, registry} = setup(t);
  const created = store.createConnection(base({allowedRoles: []}));
  setHostEvidence(cwd, created.id, {capabilities: {execute: 'supported', verify: 'supported'}});
  assert.throws(() => registry.freezeConnection(created.id, created.revision + 1, {role: 'execute'}),
    error => error.code === 'role_not_allowed');
  assert.throws(() => registry.freezeConnection(created.id, created.revision + 1, {role: 'verify'}),
    error => error.code === 'role_not_allowed');
});

test('only enabled agents with allowed roles enter the public directory', t => {
  const {store, registry} = setup(t);
  store.createConnection(base({kind: 'model_provider', displayName: 'Gateway', allowedRoles: []}));
  store.createConnection(base({kind: 'tool_service', displayName: 'MCP', allowedRoles: []}));
  store.createConnection(base({displayName: 'Read-only Agent', allowedRoles: []}));
  store.createConnection(base({displayName: 'Writer', allowedRoles: ['execute']}));
  const listed = registry.listAgentCapabilities({userId: 'local-user'});
  assert.deepEqual(listed.map(item => item.displayName), ['Read-only Agent', 'Writer']);
  assert.ok(listed.every(item => item.kind === 'agent'));
});

test('unknown or same identity cannot become a strict writer', t => {
  const {store, registry} = setup(t);
  const unknown = store.createConnection(base({displayName: 'Unknown Identity'}));
  assert.throws(() => registry.freezeConnection(unknown.id, unknown.revision, {
    role: 'execute',
    identity: {verified: false},
    strictIdentity: true,
  }), error => error.code === 'identity_unverified');

  const first = store.createConnection(base({displayName: 'Alias A', allowedRoles: ['execute', 'verify']}));
  const second = store.createConnection(base({displayName: 'Alias B', allowedRoles: ['execute', 'verify']}));
  const identity = {verified: true, providerId: 'provider-a', accountId: 'account-a'};
  const snapshot = registry.freezeConnection(first.id, first.revision, {
    role: 'execute',
    identity,
    strictIdentity: true,
  });
  assert.equal(snapshot.identity.verified, true);
  assert.throws(() => registry.freezeConnection(second.id, second.revision, {
    role: 'verify',
    identity,
    executionIdentities: [snapshot.identity],
    strictIdentity: true,
  }), error => error.code === 'identity_not_independent');
});

test('driver registry resolves by protocol and rejects unknown protocols', () => {
  const registry = createDriverRegistry();
  const acp = registry.resolveDriver('acp-stdio');
  assert.equal(acp.driverId, 'acp-stdio');
  assert.equal(typeof acp.open, 'function');
  assert.equal(registry.resolveDriver('codex-app-server').driverId, 'codex-app-server');
  assert.equal(registry.resolveDriver('claude-cli').driverId, 'claude-cli');
  assert.throws(() => registry.resolveDriver('future-protocol'),
    error => error.code === 'driver_unavailable');
  assert.deepEqual(registry.listDrivers().map(item => item.driverId),
    ['acp-stdio', 'codex-app-server', 'claude-cli']);
  assert.equal(registry.hasDriver('codex-exec-json'), false);
  assert.equal(registry.listRestrictedProfiles()[0].driverId, 'codex-exec-json');
  assert.throws(() => registry.resolveDriver('codex-exec-json'),
    error => error.code === 'driver_restricted');
});

test('legacy adapter IDs map to stable connection IDs and aliases do not bypass identity', t => {
  const {store, registry} = setup(t);
  const created = store.createConnection(base({
    displayName: 'Codex Native',
    driverId: 'codex-app-server',
    legacyAdapterIds: ['codex', 'codex-local-alias'],
  }));
  assert.equal(migrateLegacyAdapterId('codex'), 'agent-codex');
  assert.equal(migrateLegacyAdapterId('codex-local-alias'), null);
  assert.equal(registry.resolveLegacyAdapter('codex').connectionId, created.id);
  assert.equal(registry.resolveLegacyAdapter('codex-local-alias').connectionId, created.id);
  assert.equal(getAdapter('codex').id, 'codex');
});

test('legacy migration is idempotent, detects alias conflicts and retains deletion state', t => {
  const {store, registry} = setup(t);
  const created = store.createConnection(base({legacyAdapterIds: ['codex']}));
  assert.deepEqual(registry.migrateLegacyAdapterId('codex'), {
    connectionId: created.id,
    revision: created.revision,
    created: false,
  });
  assert.deepEqual(registry.migrateLegacyAdapterId('codex'), {
    connectionId: created.id,
    revision: created.revision,
    created: false,
  });
  assert.equal(store.listConnections({includeDeleted: true}).length, 1);

  const conflict = store.createConnection(base({displayName: 'Other', legacyAdapterIds: ['qoder']}));
  assert.throws(() => registry.migrateLegacyAdapterId('qoder', {connectionId: created.id}),
    error => error.code === 'legacy_alias_conflict');
  const removed = store.removeConnection(conflict.id, conflict.revision);
  assert.deepEqual(registry.migrateLegacyAdapterId('qoder'), {
    connectionId: removed.id,
    revision: removed.revision,
    created: false,
    deleted: true,
  });
});

test('ambiguous legacy aliases cannot resolve to an arbitrary first connection', t => {
  const {store, registry} = setup(t);
  store.createConnection(base({displayName: 'Alias A', legacyAdapterIds: ['shared']}));
  store.createConnection(base({displayName: 'Alias B', legacyAdapterIds: ['shared']}));
  assert.throws(() => registry.resolveLegacyAdapter('shared'),
    error => error.code === 'legacy_alias_conflict');
});

test('registry public capability data carries evidence and cannot infer quota', t => {
  const {cwd, store, registry} = setup(t);
  const created = store.createConnection(base({allowedRoles: ['execute']}));
  setHostEvidence(cwd, created.id, {
    status: 'handshake_ok',
    evidenceLevel: 'handshake',
    checkedAt: '2026-11-13T00:00:00.000Z',
    capabilities: {execute: 'supported', verify: 'unverified'},
    identity: {verified: false, source: 'agent_declared'},
  });
  const listed = registry.listAgentCapabilities({userId: 'local-user'});
  assert.equal(listed[0].revision, 2);
  const [entry] = registry.listAgentCapabilities({userId: 'local-user'});
  assert.equal(entry.qualification.execute, 'eligible');
  assert.equal(entry.qualification.verify, 'not_allowed');
  assert.equal(entry.funding, 'unknown');
  assert.equal(entry.identity.verified, false);
  assert.equal(entry.capabilities.execute.status, 'supported');
});

test('public catalog exposes protocol and authorization boundary but not host paths', t => {
  const {store, registry} = setup(t);
  store.createConnection(base({
    displayName: 'ACP Writer',
    allowedRoles: ['execute'],
    launch: {executable: 'C:/Users/private/bin/agent.exe', args: ['--profile', 'private'], envRefs: {}},
  }));
  const [entry] = registry.listAgentCapabilities({userId: 'local-user'});
  assert.equal(entry.driverId, 'acp-stdio');
  assert.equal(entry.protocol, 'acp');
  assert.equal(entry.driverVersion, '1');
  assert.deepEqual(entry.authorization, {
    execute: true,
    verify: false,
  });
  assert.doesNotMatch(JSON.stringify(entry), /Users|private|profile/);
});

test('catalog protocol follows the registered driver protocol', t => {
  const cwd = workspace(t);
  const store = createConnectionStore({cwd});
  const drivers = {
    resolveDriver(driverId) {
      assert.equal(driverId, 'brand-neutral-jsonrpc');
      return {driverId, protocol: 'acp', driverVersion: '7', open() {}};
    },
  };
  const registry = createAgentRegistry({store, drivers});
  store.createConnection(base({driverId: 'brand-neutral-jsonrpc'}));
  const [entry] = registry.listAgentCapabilities({userId: 'local-user'});
  assert.equal(entry.protocol, 'acp');
});

test('the directory refreshes across store instances after another writer commits', t => {
  const cwd = workspace(t);
  const storeA = createConnectionStore({cwd});
  const storeB = createConnectionStore({cwd});
  const registryA = createAgentRegistry({store: storeA});
  assert.equal(registryA.listAgentCapabilities({userId: 'local-user'}).length, 0);
  const created = storeB.createConnection(base({displayName: 'Committed elsewhere'}));
  assert.deepEqual(registryA.listAgentCapabilities({userId: 'local-user'}).map(item => item.id), [created.id]);
  storeB.disableConnection(created.id, created.revision);
  assert.equal(registryA.listAgentCapabilities({userId: 'local-user'}).length, 0);
});

test('snapshot identity and fingerprint cannot be changed after creation', t => {
  const {store, registry} = setup(t);
  const created = store.createConnection(base());
  const snapshot = registry.freezeConnection(created.id, created.revision, {
    role: 'execute',
    identity: {verified: true, source: 'native_session', providerId: 'p', accountId: 'a', modelId: 'm'},
  });
  const originalFingerprint = snapshot.fingerprint;
  assert.throws(() => { snapshot.identity.verified = false; }, TypeError);
  assert.throws(() => { snapshot.allowedRoles.push('verify'); }, TypeError);
  assert.equal(snapshot.identity.verified, true);
  assert.deepEqual(snapshot.allowedRoles, ['execute']);
  assert.equal(snapshot.fingerprint, originalFingerprint);
});

test('fingerprint changes when executable, driver version or probe changes', t => {
  const {store, registry} = setup(t);
  const created = store.createConnection(base());
  const first = registry.freezeConnection(created.id, created.revision, {role: 'execute'});
  const changedDriver = store.updateConnection(created.id, created.revision, {driverVersion: '2'});
  const second = registry.freezeConnection(changedDriver.id, changedDriver.revision, {role: 'execute'});
  const changedLaunch = store.updateConnection(changedDriver.id, changedDriver.revision, {
    launch: {executable: process.execPath, args: ['other.mjs'], envRefs: {}},
  });
  const third = registry.freezeConnection(changedLaunch.id, changedLaunch.revision, {role: 'execute'});
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.notEqual(second.fingerprint, third.fingerprint);
});

test('driver resolution requires the complete lifecycle instead of a brand-shaped object', () => {
  const registry = createDriverRegistry({
    drivers: [{
      driverId: 'future-acp',
      protocol: 'acp',
      driverVersion: '1',
      create: () => ({open() {}}),
    }],
  });
  assert.throws(() => registry.resolveDriver('future-acp'),
    error => error.code === 'invalid_driver_profile');
});

test('host evidence objects preserve capability status instead of degrading to unverified', t => {
  const {cwd, store, registry} = setup(t);
  const created = store.createConnection(base({allowedRoles: ['execute']}));
  setHostEvidence(cwd, created.id, {
    status: 'handshake_ok',
    capabilities: {
      execute: {status: 'supported', evidenceLevel: 'handshake', source: 'acp_initialize'},
      verify: {status: 'unsupported', evidenceLevel: 'handshake', source: 'acp_initialize'},
    },
  });
  const [entry] = registry.listAgentCapabilities({userId: 'local-user'});
  assert.equal(entry.capabilities.execute.status, 'supported');
  assert.equal(entry.capabilities.execute.evidenceLevel, 'handshake');
  assert.equal(entry.capabilities.verify.status, 'unsupported');
  assert.equal(entry.qualification.execute, 'eligible');
  assert.equal(entry.qualification.verify, 'not_allowed');
  const denied = store.createConnection(base({
    displayName: 'Verify-only denied',
    allowedRoles: ['verify'],
  }));
  setHostEvidence(cwd, denied.id, {
    capabilities: {verify: {status: 'supported'}},
  });
  assert.throws(() => registry.freezeConnection(denied.id, denied.revision + 1, {role: 'execute'}),
    error => error.code === 'role_not_allowed');
});

test('model routing rejects execution roles for model providers', () => {
  const result = selectModelCandidate({
    role: 'execute',
    config: {version: 1, enabled: true, maxHopsPerRole: 1,
      fundingOrder: ['credits', 'subscription', 'free', 'cash_balance', 'metered', 'unknown'],
      minimumCredits: 0, minimumCashBalance: 0, allowUnverifiedIdentity: false,
      roleOrder: {main: [], execute: [], verify: [], reflect: []}},
    candidates: [{
      candidateId: 'model:gateway',
      adapterId: 'magpie',
      kind: 'model_provider',
      providerId: 'gateway',
      accountId: 'account',
      modelId: 'model',
      identityVerified: true,
      roleCapabilities: ['execute'],
      health: 'ready',
      funding: 'api',
    }],
  });
  assert.equal(result.candidate, null);
  assert.match(JSON.stringify(result.excluded), /model provider/i);
});
