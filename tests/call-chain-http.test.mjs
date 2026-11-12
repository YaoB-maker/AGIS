import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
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

  job.status = 'failed';
  job.phase = 'failed';
  job.reason = 'fixture failed after cache warmup';
  job.events.push({eventId: 4, type: 'job_end', status: 'failed'});
  batch.status = 'failed';
  batch.tasks[0].status = 'failed';
  response = await clientFetch(base + '/api/call-chain/job-1');
  assert.equal(response.status, 200);
  const refreshed = await response.json();
  assert.equal(refreshed.round.status, 'failed');
  assert.equal(refreshed.stages.find(stage => stage.id === 'dispatch').status, 'failed');
});

test('no-model local HTTP queries keep P95 below 500 ms', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-api-latency-'));
  const job = {
    id: 'latency-job',
    requestId: 'latency-request',
    message: 'latency fixture',
    status: 'succeeded',
    phase: 'succeeded',
    needsUser: false,
    reason: null,
    deadline: null,
    nativeMode: true,
    startedAt: '2026-11-12T01:00:00.000Z',
    finishedAt: '2026-11-12T01:01:00.000Z',
    events: [],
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
  const batches = Array.from({length: 100}, (_, batchIndex) => ({
    batchId: `latency-batch-${batchIndex}`,
    status: 'succeeded',
    verificationStatus: 'not_verified',
    eventSequence: batchIndex,
    tasks: Array.from({length: batchIndex === 99 ? 4 : 0}, (_, taskIndex) => ({
      id: `task-${batchIndex}-${taskIndex}`,
      role: 'execute',
      adapterId: 'codex',
      status: 'succeeded',
      result: {
        status: 'ok',
        summary: `bounded summary ${batchIndex}-${taskIndex} `.repeat(5),
        evidence: {
          commands: [`npm test -- --case ${batchIndex}-${taskIndex} `.repeat(5)],
          changedFiles: [`src/generated-${batchIndex}-${taskIndex}.mjs`],
        },
      },
    })),
  }));
  let dispatchStatus = 'succeeded';
  let executionStatus = 'succeeded';
  let verificationStatus = 'not_verified';
  let summarySequence = 100;
  const dispatchService = {
    getControllerView: id => id === job.id ? {
      batches,
      batchCount: 101,
      batchesOmitted: 1,
      batchesTruncated: true,
      sequence: summarySequence,
      dispatchStatus,
      executionStatus,
      verificationStatus,
      adoptionStatus: 'not_recorded',
    } : {
      batches: [],
      batchCount: 0,
      batchesOmitted: 0,
      batchesTruncated: false,
      sequence: 0,
      dispatchStatus: 'not_recorded',
      executionStatus: 'not_recorded',
      verificationStatus: 'not_recorded',
      adoptionStatus: 'not_recorded',
    },
  };
  const runtime = await startServer({
    cwd,
    port: 0,
    createAgent: () => ({handle: async () => {}}),
    createJobManager: () => manager,
    dispatchOptions: {service: dispatchService, nativeBindings: {}},
  });
  t.after(async () => {
    runtime.server.closeAllConnections();
    await new Promise(resolve => runtime.server.close(resolve));
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  const base = `http://127.0.0.1:${runtime.port}`;
  const sample = async pathname => {
    const started = performance.now();
    const response = await clientFetch(base + pathname);
    assert.equal(response.status, 200);
    const body = await response.json();
    return {duration: performance.now() - started, bytes: Buffer.byteLength(JSON.stringify(body)), body};
  };
  const samples = {'/api/jobs': [], '/api/call-chain/latency-job': [], '/api/capabilities': []};
  let lastJobs;
  for (let index = 0; index < 34; index += 1) {
    const jobs = await sample('/api/jobs');
    samples['/api/jobs'].push(jobs.duration);
    lastJobs = jobs.body;
    samples['/api/call-chain/latency-job'].push((await sample('/api/call-chain/latency-job')).duration);
    samples['/api/capabilities'].push((await sample('/api/capabilities')).duration);
  }
  const p95 = values => {
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.ceil(sorted.length * 0.95) - 1];
  };
  const jobsP95 = p95(samples['/api/jobs']);
  const chainP95 = p95(samples['/api/call-chain/latency-job']);
  const capabilitiesP95 = p95(samples['/api/capabilities']);
  t.diagnostic(`102-query P95: jobs=${jobsP95.toFixed(3)}ms chain=${chainP95.toFixed(3)}ms capabilities=${capabilitiesP95.toFixed(3)}ms`);
  assert.equal(lastJobs[0].callChain.dispatch.batchCount, 101);
  assert.equal(lastJobs[0].callChain.dispatch.batches.length, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(lastJobs)) < 2_000_000);
  assert.ok(jobsP95 <= 500, `jobs P95 ${jobsP95.toFixed(3)} ms exceeds 500 ms`);
  assert.ok(chainP95 <= 500, `chain P95 ${chainP95.toFixed(3)} ms exceeds 500 ms`);
  assert.ok(capabilitiesP95 <= 500, `capabilities P95 ${capabilitiesP95.toFixed(3)} ms exceeds 500 ms`);

  dispatchStatus = 'failed';
  executionStatus = 'failed';
  verificationStatus = 'failed';
  summarySequence = 101;
  const refreshedResponse = await clientFetch(base + '/api/call-chain/latency-job');
  assert.equal(refreshedResponse.status, 200);
  const refreshed = await refreshedResponse.json();
  assert.equal(refreshed.sequence, 101);
  assert.equal(refreshed.stages.find(stage => stage.id === 'dispatch').status, 'failed');
  assert.equal(refreshed.stages.find(stage => stage.id === 'agent_execution').status, 'failed');
  assert.equal(refreshed.stages.find(stage => stage.id === 'verification').status, 'failed');
});
