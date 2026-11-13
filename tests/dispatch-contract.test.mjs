import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDispatchInput,
  validateResponseInput,
} from '../src/dispatch-contract.mjs';

function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-contract-'));
  t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
  return cwd;
}

const task = (patch = {}) => ({
  taskId: 'task-one',
  role: 'execute',
  connectionId: 'connection-one',
  revision: 1,
  goal: 'Implement the bounded task',
  allowedPaths: ['src'],
  acceptance: ['The bounded task is complete'],
  dependsOn: [],
  budgetMs: 5000,
  ...patch,
});

test('dispatch input freezes a concrete connection and never accepts launch data from the caller', t => {
  const cwd = workspace(t);
  const input = createDispatchInput({
    requestId: 'request-one',
    controllerWorkId: 'controller-one',
    workspaceRoot: cwd,
    tasks: [task()],
  });
  assert.equal(input.schemaVersion, 1);
  assert.equal(input.requestId, 'request-one');
  assert.equal(input.workspaceRoot, path.resolve(cwd));
  assert.equal(input.tasks[0].connectionId, 'connection-one');
  assert.equal(input.tasks[0].revision, 1);
  assert.equal(input.tasks[0].adapterId, undefined);
  assert.equal(input.tasks[0].launch, undefined);
  assert.equal(input.tasks[0].cwd, path.resolve(cwd));
  assert.match(input.fingerprint, /^[a-f0-9]{64}$/);

  for (const forbidden of ['launch', 'adapterId', 'cwd', 'prompt', 'model', 'provider', 'endpoint', 'env', 'sessionId']) {
    assert.throws(() => createDispatchInput({
      requestId: `bad-${forbidden}`,
      controllerWorkId: 'controller-one',
      workspaceRoot: cwd,
      tasks: [{...task(), [forbidden]: 'caller-controlled'}],
    }), error => error.code === 'invalid_dispatch');
  }
});

test('dispatch input validates identity, roles, paths, budgets and dependency order', t => {
  const cwd = workspace(t);
  const base = {requestId: 'request-validation', controllerWorkId: 'controller-one', workspaceRoot: cwd};
  for (const patch of [
    {taskId: '../escape'},
    {role: 'admin'},
    {connectionId: ''},
    {revision: 0},
    {goal: 'short'},
    {acceptance: []},
    {allowedPaths: ['../outside']},
    {allowedPaths: ['C:/outside']},
    {budgetMs: 0},
  ]) {
    assert.throws(() => createDispatchInput({...base, tasks: [task(patch)]}),
      error => error.code === 'invalid_dispatch', JSON.stringify(patch));
  }
  assert.throws(() => createDispatchInput({...base, tasks: [
    task({taskId: 'a', dependsOn: ['b']}),
    task({taskId: 'b', dependsOn: ['a']}),
  ]}), error => error.code === 'dependency_cycle');
  assert.throws(() => createDispatchInput({...base, tasks: [
    task({taskId: 'a'}), task({taskId: 'b', dependsOn: ['missing']}),
  ]}), error => error.code === 'dependency_missing');
});

test('response input binds the task, attempt, generation and answer; the host supplies native identity', () => {
  const response = validateResponseInput({
    taskId: 'task-one',
    attemptId: 'attempt-one',
    promptId: 'prompt-one',
    generation: 2,
    responseId: 'response-one',
    answer: {id: 'accept'},
  });
  assert.equal(response.taskId, 'task-one');
  assert.equal(response.generation, 2);
  assert.equal(response.nativeSessionId, undefined);
  assert.equal(response.nativeTurnId, undefined);
  assert.equal(response.fingerprint.length, 64);
  for (const field of ['taskId', 'attemptId', 'promptId', 'responseId']) {
    const base = {
      taskId: 'task-one', attemptId: 'attempt-one', promptId: 'prompt-one', generation: 1,
      responseId: 'response-one', answer: {id: 'accept'},
    };
    assert.throws(() => validateResponseInput({
      ...base,
      [field]: '',
    }), error => error.code === 'invalid_response');
  }
  assert.throws(() => validateResponseInput({
    taskId: 'task-one', attemptId: 'attempt-one', promptId: 'prompt-one', generation: 0,
    responseId: 'response-one', answer: {id: 'accept'},
  }), error => error.code === 'invalid_response');
});
