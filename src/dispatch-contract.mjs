import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TASK_FIELDS = new Set([
  'taskId', 'role', 'connectionId', 'revision', 'goal', 'allowedPaths',
  'acceptance', 'dependsOn', 'budgetMs',
]);
const ROLES = new Set(['execute', 'verify']);
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MAX_TASKS = 16;
const MAX_BUDGET_MS = 24 * 60 * 60 * 1000;

export function dispatchError(code, message) {
  return Object.assign(new Error(message), {code});
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}

export function dispatchFingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function object(value, name, code = 'invalid_dispatch') {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw dispatchError(code, `${name} must be an object`);
  return value;
}

function boundedText(value, name, {min = 1, max = 100_000, code = 'invalid_dispatch'} = {}) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max || value.includes('\0'))
    throw dispatchError(code, `${name} must be a bounded non-empty string`);
  return value.trim();
}

function stringList(value, name, {max = 100} = {}) {
  if (!Array.isArray(value) || value.length < 1 || value.length > max ||
    value.some(item => typeof item !== 'string' || !item.trim() || item.length > 10_000 || item.includes('\0')))
    throw dispatchError('invalid_dispatch', `${name} must be a non-empty bounded string list`);
  return [...new Set(value.map(item => item.trim()))];
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || value.includes('\0'))
    throw dispatchError('invalid_dispatch', 'allowedPaths must contain bounded relative paths');
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '') || '.';
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(value) ||
    normalized.split('/').some(part => part === '..' || part === '') ||
    /^[A-Za-z]:/.test(normalized) ||
    /(^|\/)(?:\.git|\.agis|node_modules|runs)(?:\/|$)/i.test(normalized) ||
    /(^|\/)\.env(?:\.|$)/i.test(normalized))
    throw dispatchError('invalid_dispatch', `allowedPaths must stay inside the workspace: ${value}`);
  return normalized;
}

function validateWorkspaceRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value))
    throw dispatchError('invalid_dispatch', 'workspaceRoot must be an absolute host path');
  let root;
  try {
    root = fs.realpathSync(path.resolve(value));
    if (!fs.statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    throw dispatchError('invalid_workspace', 'workspaceRoot must be an existing host directory');
  }
  return root;
}

function normalizeTask(raw, workspaceRoot) {
  object(raw, 'task');
  for (const key of Object.keys(raw)) {
    if (!TASK_FIELDS.has(key))
      throw dispatchError('invalid_dispatch', `Caller cannot provide dispatch field: ${key}`);
  }
  const taskId = boundedText(raw.taskId, 'taskId', {max: 128});
  if (!ID.test(taskId))
    throw dispatchError('invalid_dispatch', `Invalid taskId: ${taskId}`);
  const role = String(raw.role ?? '');
  if (!ROLES.has(role))
    throw dispatchError('invalid_dispatch', 'Task role must be execute or verify');
  const connectionId = boundedText(raw.connectionId, 'connectionId', {max: 128});
  if (!ID.test(connectionId))
    throw dispatchError('invalid_dispatch', 'connectionId is invalid');
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 1)
    throw dispatchError('invalid_dispatch', 'Connection revision must be a positive integer');
  const goal = boundedText(raw.goal, 'goal', {min: 10});
  const acceptance = stringList(raw.acceptance, 'acceptance');
  const allowedPaths = [...new Set((Array.isArray(raw.allowedPaths) ? raw.allowedPaths : [])
    .map(safeRelativePath))];
  if (!allowedPaths.length)
    throw dispatchError('invalid_dispatch', 'allowedPaths must not be empty');
  const dependsOn = raw.dependsOn === undefined ? [] :
    (Array.isArray(raw.dependsOn) && raw.dependsOn.every(id => typeof id === 'string' && ID.test(id))
      ? [...new Set(raw.dependsOn)] : null);
  if (!dependsOn)
    throw dispatchError('invalid_dispatch', 'dependsOn must contain task identifiers');
  if (!Number.isSafeInteger(raw.budgetMs) || raw.budgetMs < 1 || raw.budgetMs > MAX_BUDGET_MS)
    throw dispatchError('invalid_dispatch', 'Task budget must be a positive integer up to 24 hours');
  return {
    taskId,
    role,
    connectionId,
    revision: raw.revision,
    goal,
    allowedPaths,
    acceptance,
    dependsOn,
    budgetMs: raw.budgetMs,
    cwd: workspaceRoot,
  };
}

function assertDependencies(tasks) {
  const byId = new Map(tasks.map(task => [task.taskId, task]));
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!byId.has(dependency))
        throw dispatchError('dependency_missing', `Missing dependency: ${dependency}`);
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const visit = id => {
    if (visiting.has(id)) throw dispatchError('dependency_cycle', 'Task dependencies contain a cycle');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id).dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.taskId);
}

export function createDispatchInput(raw) {
  object(raw, 'dispatch');
  const allowed = new Set(['requestId', 'controllerWorkId', 'workspaceRoot', 'tasks']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key))
      throw dispatchError('invalid_dispatch', `Unsupported dispatch field: ${key}`);
  }
  const requestId = boundedText(raw.requestId, 'requestId', {max: 200});
  if (!REQUEST_ID.test(requestId))
    throw dispatchError('invalid_dispatch', 'requestId contains unsupported characters');
  const controllerWorkId = boundedText(raw.controllerWorkId, 'controllerWorkId', {max: 200});
  if (!ID.test(controllerWorkId))
    throw dispatchError('invalid_dispatch', 'controllerWorkId is invalid');
  const workspaceRoot = validateWorkspaceRoot(raw.workspaceRoot);
  if (!Array.isArray(raw.tasks) || raw.tasks.length < 1 || raw.tasks.length > MAX_TASKS)
    throw dispatchError('invalid_dispatch', `tasks must contain 1-${MAX_TASKS} items`);
  const tasks = raw.tasks.map(task => normalizeTask(task, workspaceRoot));
  const ids = new Set();
  for (const task of tasks) {
    if (ids.has(task.taskId))
      throw dispatchError('invalid_dispatch', `Duplicate taskId: ${task.taskId}`);
    ids.add(task.taskId);
  }
  assertDependencies(tasks);
  const value = {
    schemaVersion: 1,
    requestId,
    controllerWorkId,
    workspaceRoot,
    tasks,
  };
  return Object.freeze({...value, tasks: Object.freeze(tasks.map(task => Object.freeze(task))),
    fingerprint: dispatchFingerprint(value)});
}

export function validateResponseInput(raw) {
  object(raw, 'response', 'invalid_response');
  const allowed = new Set([
    'taskId', 'attemptId', 'promptId', 'generation', 'responseId', 'answer',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key))
      throw dispatchError('invalid_response', `Unsupported response field: ${key}`);
  }
  const value = {
    taskId: boundedText(raw.taskId, 'taskId', {max: 200, code: 'invalid_response'}),
    attemptId: boundedText(raw.attemptId, 'attemptId', {max: 200, code: 'invalid_response'}),
    promptId: boundedText(raw.promptId, 'promptId', {max: 500, code: 'invalid_response'}),
    generation: raw.generation,
    responseId: boundedText(raw.responseId, 'responseId', {max: 200, code: 'invalid_response'}),
    answer: raw.answer,
  };
  if (!Number.isSafeInteger(value.generation) || value.generation < 1)
    throw dispatchError('invalid_response', 'generation must be a positive integer');
  if (!value.answer || typeof value.answer !== 'object' ||
    JSON.stringify(value.answer).length > 65_536)
    throw dispatchError('invalid_response', 'answer must be a bounded object');
  return Object.freeze({...value, answer: structuredClone(value.answer),
    fingerprint: dispatchFingerprint(value)});
}
