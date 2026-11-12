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

test('100 synthetic fault cycles preserve deduplication, unknown gates and verification boundaries', async () => {
  for (let index = 0; index < 100; index += 1) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-fault-loop-'));
    const cwd = path.join(root, 'host');
    const workspace = path.join(root, 'project');
    fs.mkdirSync(cwd);
    fs.mkdirSync(workspace);
    fs.mkdirSync(path.join(workspace, 'src'));
    let calls = 0;
    const mode = index % 4;
    const service = createDispatchService({
      cwd,
      adapters: [{id: 'writer', roleCapabilities: ['execute', 'verify']}],
      executeTask: async () => {
        calls += 1;
        if (mode === 1) return {status: 'failed', summary: 'synthetic failure'};
        if (mode === 2) return {
          status: 'interrupted',
          summary: 'synthetic unconfirmed exit',
          execution: {interrupted: true},
        };
        return {status: 'ok', summary: 'synthetic success'};
      },
    });
    const context = {
      controllerWorkId: `controller-${index}`,
      sessionId: `session-${index}`,
      admissionId: `admission-${index}`,
      workspaceRoot: workspace,
      authorization: {
        id: `approval-${index}`,
        revision: 1,
        policyHash: `policy-${index}`,
        allowedAdapters: ['writer'],
        allowedPaths: ['src'],
        acceptance: ['synthetic acceptance'],
        maxTaskMs: 1000,
        maxCalls: 8,
        maxActiveMs: 10000,
      },
      callsUsed: 0,
      activeMs: 0,
      reservedMs: 0,
    };
    const input = {
      protocolVersion: 1,
      requestId: `request-${index}`,
      authorizationId: `approval-${index}`,
      tasks: [{
        id: 't1',
        role: 'execute',
        goal: `Run synthetic fault cycle ${index}`,
        adapterId: 'writer',
        allowedPaths: ['src/out.mjs'],
        acceptance: ['synthetic task acceptance'],
        dependsOn: [],
        budgetMs: 1000,
      }],
    };
    try {
      const first = service.submit(input, context);
      assert.equal(service.submit(input, context).batchId, first.batchId);
      const result = await settle(service, context, first.batchId);
      assert.equal(calls, 1, `cycle ${index} must execute once`);
      assert.equal((await settle(service, context, first.batchId)).resultVersion, 1);
      assert.equal(calls, 1, `cycle ${index} must not be redispatched by repeated reads`);
      if (mode === 0 || mode === 3) {
        assert.equal(result.status, 'succeeded');
        assert.equal(result.verificationStatus, 'not_verified');
      } else if (mode === 1) {
        assert.equal(result.status, 'failed');
        assert.equal(result.verificationStatus, 'not_verified');
      } else {
        assert.equal(result.status, 'execution_unknown');
        assert.equal(service.busy(), true);
        assert.throws(
          () => service.submit({...input, requestId: `blocked-${index}`}, context),
          error => error.code === 'execution_unknown',
        );
        assert.equal(calls, 1, `cycle ${index} must retain the unknown-execution gate`);
      }
    } finally {
      await service.close();
      fs.rmSync(root, {recursive: true, force: true});
    }
  }
});
