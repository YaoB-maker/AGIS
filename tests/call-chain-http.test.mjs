import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {clientFetch} from '../src/web/client-fetch.mjs';
import {startServer} from '../src/web/server.mjs';

test('workspace API exposes a read-only call chain and mode capabilities from structured fields', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-chain-http-'));
  const job = {
    id: 'job-1',
    requestId: 'request-1',
    message: 'fixture',
    status: 'succeeded',
    phase: 'succeeded',
    needsUser: false,
    reason: null,
    deadline: null,
    nativeMode: true,
    startedAt: '2026-11-12T01:00:00.000Z',
    finishedAt: '2026-11-12T01:01:00.000Z',
    events: [
      {
        eventId: 1,
        type: 'native_session',
        sessionId: 'hermes-session-1',
        cwd,
        model: 'fixture-model',
      },
      {eventId: 2, type: 'reply', text: 'fixture'},
      {eventId: 3, type: 'job_end', status: 'succeeded'},
    ],
  };
  const batch = {
    batchId: 'batch-1',
    status: 'succeeded',
    verificationStatus: 'not_verified',
    eventSequence: 2,
    resultVersion: 1,
    tasks: [{
      id: 'task-1',
      role: 'execute',
      adapterId: 'codex',
      status: 'succeeded',
      result: {
        status: 'ok',
        summary: 'task finished',
        invocation: {
          id: 'native-invocation-1',
          adapterId: 'codex',
          nativeSessionId: 'codex-session-1',
        },
      },
    }],
    owner: {controllerWorkId: 'job-1', sessionId: 'private-owner'},
    requestKey: 'private-request-key',
  };
  const manager = {
    list: () => [job],
    get: id => id === job.id ? job : null,
    events: () => [],
    close: async () => {},
    isBusy: () => false,
    active: () => null,
    backgroundBusy: () => false,
  };
  const runtime = await startServer({
    cwd,
    port: 0,
    createAgent: () => ({handle: async () => {}}),
    createJobManager: () => manager,
    dispatchOptions: {
      service: {
        listByController: id => id === job.id ? [batch] : [],
      },
      nativeBindings: {},
    },
  });
  t.after(async () => {
    runtime.server.closeAllConnections();
    await new Promise(resolve => runtime.server.close(resolve));
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  const base = `http://127.0.0.1:${runtime.port}`;

  let response = await clientFetch(base + '/api/jobs');
  assert.equal(response.status, 200);
  const jobs = await response.json();
  assert.equal(jobs[0].callChain.stages.find(stage => stage.id === 'native_round').status, 'succeeded');
  assert.equal(jobs[0].callChain.stages.find(stage => stage.id === 'verification').status, 'not_verified');
  assert.equal(JSON.stringify(jobs[0].callChain).includes('private-owner'), false);
  assert.equal(JSON.stringify(jobs[0].callChain).includes('private-request-key'), false);

  response = await clientFetch(base + '/api/conversation');
  assert.equal(response.status, 200);
  const conversation = await response.json();
  assert.equal(conversation.jobs[0].callChain.controllerWorkId, 'job-1');

  response = await clientFetch(base + '/api/jobs/job-1');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).callChain.dispatch.batches.length, 1);

  response = await clientFetch(base + '/api/call-chain/job-1');
  assert.equal(response.status, 200);
  const chain = await response.json();
  assert.equal(chain.controllerWorkId, 'job-1');
  assert.equal(chain.dispatch.batches[0].batchId, 'batch-1');
  assert.equal(chain.dispatch.batches[0].owner, undefined);
  assert.equal(chain.dispatch.batches[0].requestKey, undefined);

  response = await clientFetch(base + '/api/call-chain/missing');
  assert.equal(response.status, 404);
  response = await clientFetch(base + '/api/call-chain/job-1', {method: 'POST'});
  assert.equal(response.status, 405);

  response = await clientFetch(base + '/api/capabilities');
  assert.equal(response.status, 200);
  const capabilities = await response.json();
  assert.equal(capabilities.activeMode, 'legacy_pipeline');
  assert.equal(capabilities.readonly.discovery.autoDispatch, false);
  assert.equal(capabilities.readonly.learning.autoDispatch, false);
  assert.deepEqual(capabilities.statusLayers.map(layer => layer.id), [
    'native_round', 'dispatch', 'agent_execution', 'verification', 'adoption',
  ]);
  response = await clientFetch(base + '/api/capabilities', {method: 'POST'});
  assert.equal(response.status, 405);

  response = await clientFetch(base + '/api/identity');
  assert.equal(response.status, 200);
  const identity = await response.json();
  assert.equal(identity.app, 'agis');
  assert.equal(identity.version, 1);
  assert.equal(identity.protocolVersion, 1);
  assert.equal(typeof identity.appVersion, 'string');
  assert.equal(typeof identity.buildId, 'string');
  assert.equal(identity.workbenchRoot, path.resolve(cwd));
  assert.equal(typeof identity.startupInstance, 'string');
});
