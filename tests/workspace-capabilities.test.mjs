import assert from 'node:assert/strict';
import {test} from 'node:test';
import {workspaceCapabilities} from '../src/web/capabilities.mjs';

test('capability API describes every user-visible mode from one structured source', () => {
  const value = workspaceCapabilities({
    nativeHermes: true,
    dispatchEnabled: false,
    projectAvailable: true,
    now: () => new Date('2026-11-12T03:00:00.000Z'),
  });
  assert.equal(value.protocolVersion, 1);
  assert.equal(value.generatedAt, '2026-11-12T03:00:00.000Z');
  assert.equal(value.modes.find(mode => mode.id === 'native_chat').active, true);
  assert.equal(value.modes.find(mode => mode.id === 'legacy_pipeline').available, false);
  assert.equal(value.modes.find(mode => mode.id === 'project_goal').available, true);

  const native = value.modes.find(mode => mode.id === 'native_chat');
  const dispatch = native.operations.find(operation => operation.id === 'dispatch');
  assert.equal(dispatch.available, false);
  assert.equal(dispatch.reason, 'native_dispatch_not_enabled');
  assert.equal(native.operations.find(operation => operation.id === 'stop').available, true);
  assert.match(native.limitations.join(' '), /回合完成.*不等同.*独立验收/);
});

test('discovery and learning remain read-only and cannot dispatch business work', () => {
  const value = workspaceCapabilities({
    nativeHermes: true,
    dispatchEnabled: true,
    projectAvailable: true,
  });
  assert.equal(value.readonly.discovery.modelCallsOnScan, 0);
  assert.equal(value.readonly.discovery.autoDispatch, false);
  assert.equal(value.readonly.learning.modelCallsOnRead, 0);
  assert.equal(value.readonly.learning.autoDispatch, false);
  assert.deepEqual(
    value.statusLayers.map(layer => layer.id),
    ['native_round', 'dispatch', 'agent_execution', 'verification', 'adoption'],
  );
});

test('legacy pipeline capability is available only when the server runs that mode', () => {
  const value = workspaceCapabilities({
    nativeHermes: false,
    dispatchEnabled: true,
    projectAvailable: false,
  });
  assert.equal(value.modes.find(mode => mode.id === 'legacy_pipeline').active, true);
  assert.equal(value.modes.find(mode => mode.id === 'project_goal').available, false);
});
