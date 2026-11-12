import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createDispatchService} from '../src/dispatch.mjs';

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
