import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildCallChainView} from '../src/call-chain.mjs';

function nativeJob(overrides = {}) {
  return {
    id: 'controller-1',
    requestId: 'request-1',
    message: 'Complete the explicitly approved task',
    status: 'succeeded',
    phase: 'succeeded',
    reason: null,
    needsUser: false,
    deadline: null,
    nativeMode: true,
    startedAt: '2026-11-12T01:00:00.000Z',
    finishedAt: '2026-11-12T01:02:00.000Z',
    events: [
      {
        eventId: 1,
        type: 'native_session',
        sessionId: 'hermes-session-1',
        model: 'native-model',
        cwd: 'D:\\work\\project',
        profile: 'default',
        gateway: 'gateway-1',
      },
      {eventId: 2, type: 'reply', text: 'Hermes 回合完成'},
      {eventId: 3, type: 'job_end', status: 'succeeded'},
    ],
    ...overrides,
  };
}

function dispatchBatch(overrides = {}) {
  return {
    batchId: 'batch-1',
    requestKey: 'private-request-key',
    owner: {
      controllerWorkId: 'controller-1',
      sessionId: 'hermes-session-1',
      admissionId: 'admission-1',
      workspaceRoot: 'D:\\work\\project',
      authorizationId: 'approval-1',
    },
    contract: {
      tasks: [{id: 't1', role: 'execute'}],
    },
    status: 'succeeded',
    verificationStatus: 'not_verified',
    eventSequence: 4,
    resultVersion: 1,
    resultId: 'batch-1:v1',
    createdAt: '2026-11-12T01:00:10.000Z',
    updatedAt: '2026-11-12T01:01:00.000Z',
    tasks: [{
      id: 't1',
      role: 'execute',
      adapterId: 'codex',
      status: 'succeeded',
      attemptId: 'attempt-1',
      startedAt: '2026-11-12T01:00:12.000Z',
      finishedAt: '2026-11-12T01:00:58.000Z',
      manifestHash: 'd'.repeat(64),
      manifestBeforeHash: 'c'.repeat(64),
      manifestAfterHash: 'd'.repeat(64),
      manifestEvidence: {
        integrityChecked: true,
        beforeComplete: true,
        afterComplete: true,
        beforeError: null,
        afterError: null,
        changedFiles: ['src/example.mjs'],
        observedChanges: ['src/example.mjs'],
      },
      result: {
        status: 'ok',
        summary: '执行完成',
        evidence: {
          commands: ['npm test'],
          changedFiles: ['src/example.mjs'],
        },
        invocation: {
          id: 'native-invocation-1',
          adapterId: 'codex',
          mode: 'new_native_call',
          nativeSessionId: 'codex-session-1',
          pid: 4242,
          processExited: true,
          treeExitConfirmed: true,
          identity: {
            identityVerified: true,
            modelId: 'host-verified-model',
            providerId: 'host-verified-provider',
          },
        },
      },
      resultRef: {
        kind: 'dispatch_state_result',
        sha256: 'a'.repeat(64),
        byteLength: 321,
      },
    }],
    events: [{eventId: 4, type: 'batch_finished', status: 'succeeded'}],
    ...overrides,
  };
}

test('native round, execution, verification and adoption remain separate structured stages', () => {
  const chain = buildCallChainView({
    job: nativeJob(),
    batches: [dispatchBatch()],
    now: () => Date.parse('2026-11-12T02:00:00.000Z'),
  });

  assert.equal(chain.version, 1);
  assert.equal(chain.controllerWorkId, 'controller-1');
  assert.equal(chain.round.mode, 'native_chat');
  assert.equal(chain.round.status, 'succeeded');
  assert.equal(chain.round.native.sessionId, 'hermes-session-1');
  assert.equal(chain.round.budget.kind, 'external_unknown');
  assert.equal(chain.round.budget.cost.status, 'unknown');
  assert.equal(chain.dispatch.status, 'succeeded');
  assert.equal(chain.dispatch.lookupStatus, 'recorded');
  assert.equal(chain.dispatch.batches.length, 1);
  assert.equal(chain.dispatch.batches[0].tasks[0].invocation.id, 'native-invocation-1');
  assert.equal(chain.dispatch.batches[0].tasks[0].manifestHash, 'd'.repeat(64));
  assert.deepEqual(chain.dispatch.batches[0].tasks[0].manifestEvidence.changedFiles, ['src/example.mjs']);

  const stages = Object.fromEntries(chain.stages.map(stage => [stage.id, stage.status]));
  assert.deepEqual(stages, {
    native_round: 'succeeded',
    dispatch: 'succeeded',
    agent_execution: 'succeeded',
    verification: 'not_verified',
    adoption: 'not_recorded',
  });
  assert.notEqual(stages.native_round, stages.verification);
  assert.notEqual(stages.agent_execution, stages.adoption);
});

test('verification and adoption appear only when explicit linked records are supplied', () => {
  const verification = {
    status: 'pass',
    reason: '独立验收完成',
    manifestHash: 'b'.repeat(64),
    verifiedAt: '2026-11-12T01:03:00.000Z',
    evidenceRef: {kind: 'verification_manifest', sha256: 'b'.repeat(64)},
  };
  const adoption = {
    status: 'adopted',
    requestId: 'adoption-request-1',
    deliveryHash: 'c'.repeat(64),
    adoptedAt: '2026-11-12T01:04:00.000Z',
  };
  const chain = buildCallChainView({
    job: nativeJob(),
    batches: [dispatchBatch({verificationStatus: 'pass'})],
    verification,
    adoption,
  });
  assert.equal(chain.stages.find(stage => stage.id === 'verification').status, 'pass');
  assert.equal(chain.stages.find(stage => stage.id === 'adoption').status, 'adopted');
  assert.equal(chain.verification.manifestHash, verification.manifestHash);
  assert.equal(chain.adoption.requestId, adoption.requestId);
});

test('ordinary chat does not invent an AGIS dispatch batch', () => {
  const chain = buildCallChainView({job: nativeJob({events: [
    {
      eventId: 1,
      type: 'native_session',
      sessionId: 'hermes-session-1',
      cwd: 'D:\\work\\project',
    },
    {eventId: 2, type: 'reply', text: '普通答复'},
  ]})});
  assert.equal(chain.dispatch.status, 'not_recorded');
  assert.equal(chain.dispatch.reason, 'native_tool_dispatch_not_recorded');
  assert.equal(chain.dispatch.batches.length, 0);
  assert.equal(chain.stages.find(stage => stage.id === 'verification').status, 'not_recorded');
  assert.match(chain.limitations.join(' '), /原生回合完成.*不等同.*独立验收/);
});

test('dispatch lookup failure stays explicit and never becomes a terminal success', () => {
  const chain = buildCallChainView({
    job: nativeJob({status: 'running', phase: 'executing', finishedAt: null}),
    batches: [],
    dispatchLookup: {available: false, reason: 'dispatch_service_unavailable'},
  });
  assert.equal(chain.dispatch.status, 'unavailable');
  assert.equal(chain.dispatch.reason, 'dispatch_service_unavailable');
  assert.equal(chain.stages.find(stage => stage.id === 'dispatch').status, 'unavailable');
  assert.equal(chain.stages.find(stage => stage.id === 'verification').status, 'not_recorded');
});

test('public chain redacts secrets and does not expose owner or request internals', () => {
  const chain = buildCallChainView({
    job: nativeJob({
      events: [{
        eventId: 1,
        type: 'native_session',
        sessionId: 'session-safe',
        cwd: 'D:\\work\\project',
        model: 'model api_key=synthetic-native-secret',
        gateway: 'gateway Bearer synthetic-gateway-secret',
      }],
    }),
    batches: [dispatchBatch({
      tasks: [{
        ...dispatchBatch().tasks[0],
        result: {
          status: 'ok',
          summary: 'ok token=synthetic-result-secret',
        },
      }],
    })],
  });
  const json = JSON.stringify(chain);
  assert.doesNotMatch(json, /synthetic-native-secret|synthetic-gateway-secret|synthetic-result-secret/);
  assert.equal(Object.hasOwn(chain.dispatch.batches[0], 'owner'), false);
  assert.equal(Object.hasOwn(chain.dispatch.batches[0], 'requestKey'), false);
});

test('bounded legacy work reports its deadline while native work reports unknown external cost', () => {
  const chain = buildCallChainView({
    job: nativeJob({
      id: 'legacy-job',
      nativeMode: false,
      deadline: '2026-11-12T01:10:00.000Z',
      events: [],
    }),
  });
  assert.equal(chain.round.mode, 'legacy_pipeline');
  assert.equal(chain.round.budget.kind, 'bounded');
  assert.equal(chain.round.budget.deadline, '2026-11-12T01:10:00.000Z');
});

test('oversized call chains retain the newest batches and expose the truncation boundary', () => {
  const batches = Array.from({length: 101}, (_, index) => dispatchBatch({
    batchId: `batch-${index}`,
    status: index === 0 ? 'failed' : 'succeeded',
    verificationStatus: index === 0 ? 'failed' : 'not_verified',
    verification: index === 0 ? {status: 'failed', reason: 'omitted verification failure'} : undefined,
    adoption: index === 0
      ? {status: 'failed', reason: 'omitted adoption failure'}
      : index === 100 ? {status: 'not_recorded'} : undefined,
    tasks: index === 0 ? [{
      ...dispatchBatch().tasks[0],
      status: 'failed',
    }] : undefined,
    eventSequence: index,
    createdAt: `2026-11-12T01:${String(index).padStart(2, '0')}:00.000Z`,
  }));
  const chain = buildCallChainView({job: nativeJob(), batches});

  assert.equal(chain.dispatch.batchCount, 101);
  assert.equal(chain.dispatch.batchesOmitted, 1);
  assert.equal(chain.dispatch.batchesTruncated, true);
  assert.equal(chain.dispatch.batches.length, 100);
  assert.equal(chain.dispatch.batches[0].batchId, 'batch-1');
  assert.equal(chain.dispatch.batches.at(-1).batchId, 'batch-100');
  assert.equal(chain.dispatch.status, 'failed');
  assert.equal(chain.stages.find(stage => stage.id === 'agent_execution').status, 'failed');
  assert.equal(chain.stages.find(stage => stage.id === 'verification').status, 'failed');
  assert.equal(chain.stages.find(stage => stage.id === 'adoption').status, 'failed');
  assert.match(chain.verification.reason, /omitted verification failure/);
  assert.match(chain.adoption.reason, /omitted adoption failure/);
});

test('an earlier explicit pass or adoption cannot override a later failed or unrecorded batch', () => {
  const chain = buildCallChainView({
    job: nativeJob(),
    batches: [
      dispatchBatch({
        batchId: 'batch-old',
        status: 'succeeded',
        verificationStatus: 'pass',
        verification: {status: 'pass', reason: 'old verification passed'},
        adoption: {status: 'adopted', requestId: 'old-adoption', reason: 'old batch adopted'},
      }),
      dispatchBatch({
        batchId: 'batch-new',
        status: 'failed',
        verificationStatus: 'failed',
        verification: {status: 'failed', reason: 'new verification failed'},
        adoption: {status: 'not_recorded', reason: 'new batch has no adoption'},
      }),
    ],
  });

  const stages = Object.fromEntries(chain.stages.map(stage => [stage.id, stage.status]));
  assert.equal(stages.verification, 'failed');
  assert.equal(stages.adoption, 'not_recorded');
  assert.equal(chain.verification.reason, 'new verification failed');
  assert.equal(chain.adoption.reason, 'new batch has no adoption');
});

test('missing, unknown and incomplete adoption records cannot be hidden by an earlier adopted batch', () => {
  const adopted = dispatchBatch({
    batchId: 'batch-adopted',
    adoption: {status: 'adopted', requestId: 'adoption-1', reason: 'adopted evidence'},
  });
  const missing = dispatchBatch({batchId: 'batch-missing'});
  delete missing.adoption;

  const missingChain = buildCallChainView({job: nativeJob(), batches: [adopted, missing]});
  const missingStages = Object.fromEntries(missingChain.stages.map(stage => [stage.id, stage.status]));
  assert.equal(missingStages.adoption, 'not_recorded');
  assert.equal(missingChain.adoption.status, 'not_recorded');
  assert.match(missingChain.adoption.reason, /没有关联成果采用记录/);

  for (const [uncertain, expected] of [
    ['unknown', 'unknown'],
    ['incomplete', 'incomplete'],
    ['failed', 'failed'],
    ['needs_review', 'unknown'],
  ]) {
    for (const batches of [
      [adopted, dispatchBatch({batchId: 'batch-uncertain', adoption: {status: uncertain}})],
      [dispatchBatch({batchId: 'batch-uncertain', adoption: {status: uncertain}}), adopted],
    ]) {
      const chain = buildCallChainView({job: nativeJob(), batches});
      assert.equal(chain.stages.find(stage => stage.id === 'adoption').status, expected);
      assert.equal(chain.adoption.status, expected);
    }
    const explicitChain = buildCallChainView({
      job: nativeJob(),
      batches: [dispatchBatch({batchId: 'batch-uncertain', adoption: {status: uncertain}})],
      adoption: {status: 'adopted', requestId: 'explicit-overall-adoption'},
    });
    assert.equal(explicitChain.stages.find(stage => stage.id === 'adoption').status, expected);
    assert.equal(explicitChain.adoption.status, expected);
  }
});
