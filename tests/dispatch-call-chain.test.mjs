import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createDispatchService} from '../src/dispatch.mjs';

async function settle(service, context, batchId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await service.wait(context, batchId, {timeoutMs: 20});
    if (['succeeded', 'failed', 'cancelled', 'execution_unknown'].includes(result.status)) return result;
  }
  throw new Error('dispatch did not settle');
}

test('host call-chain query lists only batches for the requested controller', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-chain-'));
  const service = createDispatchService({
    cwd,
    adapters: [{id: 'writer', roleCapabilities: ['execute']}],
    executeTask: async () => ({status: 'ok', summary: 'fixture'}),
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  const context = {
    controllerWorkId: 'controller-1',
    sessionId: 'session-1',
    admissionId: 'admission-1',
    workspaceRoot: cwd,
    authorization: {
      id: 'approval-1',
      revision: 1,
      policyHash: 'policy-1',
      allowedAdapters: ['writer'],
      allowedPaths: ['src'],
      acceptance: ['fixture'],
      maxTaskMs: 1000,
      maxCalls: 4,
      maxActiveMs: 5000,
    },
    callsUsed: 0,
    activeMs: 0,
    reservedMs: 0,
  };
  const receipt = service.submit({
    protocolVersion: 1,
    requestId: 'request-1',
    authorizationId: 'approval-1',
    tasks: [{
      id: 't1',
      role: 'execute',
      goal: 'Execute the explicitly approved fixture task',
      adapterId: 'writer',
      allowedPaths: ['src'],
      acceptance: ['fixture check'],
      dependsOn: [],
      budgetMs: 1000,
    }],
  }, context);

  const rows = service.listByController('controller-1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].batchId, receipt.batchId);
  assert.equal(rows[0].verificationStatus, 'not_verified');
  assert.equal(rows[0].owner, undefined);
  assert.equal(rows[0].requestKey, undefined);
  assert.deepEqual(service.listByController('controller-other'), []);
  assert.throws(() => service.listByController(''), error => error.code === 'invalid_request');
});

test('host call-chain query materializes only the newest bounded batches while aggregating all history', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-chain-cap-'));
  let service = createDispatchService({
    cwd,
    adapters: [{id: 'writer', roleCapabilities: ['execute']}],
    executeTask: async () => ({status: 'ok', summary: 'fixture'}),
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  const context = {
    controllerWorkId: 'controller-cap',
    sessionId: 'session-cap',
    admissionId: 'admission-cap',
    workspaceRoot: cwd,
    authorization: {
      id: 'approval-cap',
      revision: 1,
      policyHash: 'policy-cap',
      allowedAdapters: ['writer'],
      allowedPaths: ['.'],
      acceptance: ['fixture'],
      maxTaskMs: 1000,
      maxCalls: 4,
      maxActiveMs: 5000,
    },
    callsUsed: 0,
    activeMs: 0,
    reservedMs: 0,
  };
  const receipt = service.submit({
    protocolVersion: 1,
    requestId: 'request-cap',
    authorizationId: 'approval-cap',
    tasks: [{
      id: 't1',
      role: 'execute',
      goal: 'Create a durable fixture batch for capacity testing',
      adapterId: 'writer',
      allowedPaths: ['.'],
      acceptance: ['fixture check'],
      dependsOn: [],
      budgetMs: 1000,
    }],
  }, context);
  await settle(service, context, receipt.batchId);
  await service.close();

  const stateFile = path.join(cwd, '.agis', 'dispatch', 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const base = state.batches[receipt.batchId];
  state.batches = {};
  for (let index = 0; index < 101; index += 1) {
    const batch = structuredClone(base);
    const failed = index === 0;
    batch.batchId = `history-${index}`;
    batch.requestKey = `request-key-${index}`;
    batch.createdAt = `2026-11-12T01:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`;
    batch.updatedAt = batch.createdAt;
    batch.status = failed ? 'failed' : 'succeeded';
    batch.verificationStatus = failed ? 'failed' : index === 100 ? 'not_verified' : 'pass';
    batch.verification = {status: batch.verificationStatus, reason: `verification-${index}`};
    batch.adoption = {status: failed ? 'failed' : index === 100 ? 'not_recorded' : 'adopted'};
    batch.eventSequence = index;
    batch.events = [{eventId: index, type: 'fixture'}];
    batch.tasks[0].status = failed ? 'failed' : 'succeeded';
    state.batches[batch.batchId] = batch;
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  service = createDispatchService({
    cwd,
    adapters: [{id: 'writer', roleCapabilities: ['execute']}],
    executeTask: async () => ({status: 'ok', summary: 'must not run'}),
  });

  const view = service.getControllerView('controller-cap');
  assert.equal(view.batchCount, 101);
  assert.equal(view.batchesOmitted, 1);
  assert.equal(view.batchesTruncated, true);
  assert.equal(view.batches.length, 100);
  assert.equal(view.batches[0].batchId, 'history-1');
  assert.equal(view.batches.at(-1).batchId, 'history-100');
  assert.equal(view.dispatchStatus, 'failed');
  assert.equal(view.executionStatus, 'failed');
  assert.equal(view.verificationStatus, 'failed');
  assert.equal(view.adoptionStatus, 'failed');
  assert.ok(Buffer.byteLength(JSON.stringify(view.batches)) < 2_000_000);
  assert.equal(view.batches[0].owner, undefined);
  assert.equal(view.batches[0].requestKey, undefined);
  assert.equal(view.batches[0].inputHash, undefined);
  assert.equal(view.batches[0].contract, undefined);
  assert.equal(service.listByController('controller-cap').length, 100);
  view.batches.length = 0;
  view.dispatchStatus = 'tampered';
  const freshView = service.getControllerView('controller-cap');
  assert.equal(freshView.batches.length, 100);
  assert.equal(freshView.dispatchStatus, 'failed');

  await service.close();
  const adoptionState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const adopted = structuredClone(base);
  const missing = structuredClone(base);
  adopted.batchId = 'adoption-adopted';
  adopted.createdAt = '2026-11-12T02:00:00.000Z';
  adopted.adoption = {status: 'adopted'};
  missing.batchId = 'adoption-missing';
  missing.createdAt = '2026-11-12T02:01:00.000Z';
  delete missing.adoption;
  adoptionState.batches = {
    [adopted.batchId]: adopted,
    [missing.batchId]: missing,
  };
  fs.writeFileSync(stateFile, JSON.stringify(adoptionState));
  service = createDispatchService({
    cwd,
    adapters: [{id: 'writer', roleCapabilities: ['execute']}],
    executeTask: async () => ({status: 'ok', summary: 'must not run'}),
  });
  const adoptionView = service.getControllerView('controller-cap');
  assert.equal(adoptionView.adoptionStatus, 'not_recorded');
});
