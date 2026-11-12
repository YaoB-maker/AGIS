import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJobs } from '../src/jobs.mjs';
import { createMainAgent, prepareRetry } from '../src/main-agent.mjs';
import { prepareTaskPlan } from '../src/task-plan.mjs';
import { startServer } from '../src/web/server.mjs';

// All execution/model boundaries are injected; HTTP requests only target loopback.
function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-workspace-review-'));
  const cleanup = [];
  t.after(async () => {
    try { for (const fn of cleanup.reverse()) await fn(); }
    finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });
  return { cwd, cleanup };
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function ownJobs(f, createAgent = () => ({ handle: async () => {} })) {
  const jobs = createJobs({ cwd: f.cwd, createAgent });
  f.cleanup.push(async () => {
    if (jobs.active()) await jobs.stop(jobs.active());
    jobs.close();
  });
  return jobs;
}

async function closeServer(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
}

async function ownServer(f, createAgent = () => ({ handle: async () => {} })) {
  const result = await startServer({ cwd: f.cwd, port: 0, createAgent });
  f.cleanup.push(() => closeServer(result.server));
  return result;
}

function post(port, route, body) {
  return fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
  });
}

async function waitUntil(predicate) {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'state transition timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function spec(cwd, id = 't1') {
  return { id, title: id, goal: 'Complete the original task with its original requirements',
    cwd, acceptance: ['original acceptance'], allowedPaths: [id + '.txt'],
    adapterId: 'mock', attempt: 1, status: 'pending' };
}

function seedRetry(f, verdict) {
  const dir = path.join(f.cwd, 'runs', 'old-run');
  const first = { ...spec(f.cwd), status: 'rejected' };
  const retry = { ...first, id: 't1-r1', attempt: 2,
    status: verdict === 'pass' ? 'ok' : 'rejected' };
  write(path.join(dir, 'meta.json'), { goal: 'Original goal', finishedAt: '2026-11-09' });
  write(path.join(dir, 'plan.json'), [first, retry]);
  for (const task of [first, retry]) {
    write(path.join(dir, 'tasks', task.id + '.task.json'), task);
    write(path.join(dir, 'tasks', task.id + '.verify.json'), {
      verdict: task === first ? 'fail' : verdict,
    });
  }
}

test('project lock rejects a second owner before changing persisted state; close permits recovery', async t => {
  const f = workspace(t);
  const jobs = ownJobs(f);
  const metaFile = path.join(f.cwd, 'runs', 'live', 'meta.json');
  write(metaFile, { goal: 'live work', finishedAt: null });
  const before = fs.readFileSync(metaFile, 'utf8');
  assert.throws(() => createJobs({ cwd: f.cwd }), /已有.*运行/);
  assert.equal(fs.readFileSync(metaFile, 'utf8'), before);
  jobs.close();
  ownJobs(f);
  assert.equal(JSON.parse(fs.readFileSync(metaFile)).status, 'interrupted');
});

test('different HTTP ports cannot own one workspace; idle server close releases the lock', async t => {
  const f = workspace(t);
  const first = await ownServer(f);
  await assert.rejects(startServer({ cwd: f.cwd, port: 0 }), /已有.*运行/);
  await closeServer(first.server);
  const next = await ownServer(f);
  assert.equal((await fetch(`http://127.0.0.1:${next.port}/api/identity`)).status, 200);
});

test('occupied port does not recover or rewrite another workspace', async t => {
  const f = workspace(t);
  const first = await ownServer(f);
  const other = path.join(f.cwd, 'other');
  const metaFile = path.join(other, 'runs', 'live', 'meta.json');
  write(metaFile, { goal: 'live work', finishedAt: null });
  const before = fs.readFileSync(metaFile, 'utf8');
  await assert.rejects(startServer({ cwd: other, port: first.port }), { code: 'EADDRINUSE' });
  assert.equal(fs.readFileSync(metaFile, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(other, '.agis', 'workspace.lock')), false);
});

test('oversized legacy chat body returns an error and leaves the server usable', async t => {
  const f = workspace(t);
  const { port } = await ownServer(f, () => ({ handle: async () => assert.fail('must not execute') }));
  const response = await post(port, '/api/chat', { message: 'x'.repeat(1_000_001) });
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /过长/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/identity`)).status, 200);
});

test('legacy chat forwards requestId and replays the existing job instead of dispatching twice', async t => {
  const f = workspace(t);
  let calls = 0;
  const { port } = await ownServer(f, () => ({ handle: async (message, emit) => {
    calls++; emit({ type: 'reply', text: message });
  } }));
  const input = { message: 'one request', requestId: 'legacy-request' };
  for (let i = 0; i < 2; i++) {
    const response = await post(port, '/api/chat', input);
    assert.match(await response.text(), /job_end/);
  }
  const jobs = await (await fetch(`http://127.0.0.1:${port}/api/jobs`)).json();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'succeeded');
  assert.equal(calls, 1);
});

test('successful final retry produces done.success=true and a succeeded durable job', async t => {
  const f = workspace(t);
  const planned = spec(f.cwd);
  const jobs = ownJobs(f, options => createMainAgent({ ...options,
    allowedAdapters: ['mock'], buildContext: () => ({}),
    runMain: async ({ purpose }) => ({ ok: true, text: purpose === 'reflect' ? '{}'
      : JSON.stringify({ action: 'dispatch', goal: 'Complete the original requested work', tasks: [planned] }) }),
    run: async () => {
      const tasks = [{ ...planned, status: 'rejected' },
        { ...planned, id: 't1-r1', attempt: 2, status: 'ok' }];
      return { runCtx: { id: 'new-run', dir: path.join(f.cwd, 'runs', 'new-run') },
        tasks, results: new Map(tasks.map(task => [task.id, { task, result: {
          status: task.status, summary: task.status, evidence: { changedFiles: [], commands: [], notes: '' },
        } }])), verdicts: new Map([['t1', { verdict: 'fail' }], ['t1-r1', { verdict: 'pass' }]]),
        summary: '全部做完了（1 条）' };
    },
  }));
  const job = jobs.submit({ message: 'complete work', requestId: 'retry-success' });
  await waitUntil(() => job.finishedAt);
  assert.equal(job.events.find(e => e.type === 'done').success, true);
  assert.equal(job.status, 'succeeded');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.cwd, '.agis', 'jobs', job.id + '.json'))).status, 'succeeded');
});

test('recovery retains an unstarted plan-only task with its original acceptance and scope', t => {
  const f = workspace(t);
  const dir = path.join(f.cwd, 'runs', 'old-run');
  const first = { ...spec(f.cwd), status: 'ok' }, pending = spec(f.cwd, 't2');
  write(path.join(dir, 'meta.json'), { goal: 'Original goal', finishedAt: null });
  write(path.join(dir, 'plan.json'), [first, pending]);
  write(path.join(dir, 'tasks', 't1.task.json'), first);
  write(path.join(dir, 'tasks', 't1.verify.json'), { verdict: 'pass' });
  ownJobs(f);
  const retry = prepareRetry(f.cwd, 'old-run');
  assert.equal(retry.tasks.length, 1);
  assert.equal(retry.tasks[0].title, 't2');
  assert.deepEqual(retry.tasks[0].acceptance, ['original acceptance']);
  assert.deepEqual(retry.tasks[0].allowedPaths, ['t2.txt']);
  assert.equal(retry.tasks[0].adapterId, 'mock');
  assert.match(retry.tasks[0].goal, /Complete the original task/);
});

test('overlength messages are rejected without persistence; exact limit remains intact and deduplicates', async t => {
  const f = workspace(t);
  const jobs = ownJobs(f);
  const message = 'x'.repeat(100_000);
  assert.throws(() => jobs.submit({ message: message + 'x', requestId: 'length' }), /100000/);
  assert.equal(jobs.list().length, 0);
  assert.equal(jobs.active(), null);
  assert.deepEqual(fs.readdirSync(path.join(f.cwd, '.agis', 'jobs')), []);
  const job = jobs.submit({ message, requestId: 'length' });
  await waitUntil(() => job.finishedAt);
  jobs.close();
  const restored = ownJobs(f);
  assert.equal(restored.submit({ message, requestId: 'length' }).id, job.id);
  assert.equal(restored.get(job.id).message, message);
});

test('recovery does not requeue a passed retry that is also present in plan.json', t => {
  const f = workspace(t);
  seedRetry(f, 'pass');
  assert.throws(() => prepareRetry(f.cwd, 'old-run'), /没有可继续/);
});

test('recovery includes one latest failed attempt per base and yields an executable nonoverlapping plan', t => {
  const f = workspace(t);
  seedRetry(f, 'fail');
  const retry = prepareRetry(f.cwd, 'old-run');
  assert.equal(retry.tasks.length, 1, 'one original task must not become two overlapping tasks');
  assert.doesNotThrow(() => prepareTaskPlan(retry.tasks, { cwd: f.cwd, allowedAdapters: ['mock'] }));
});

test('failed job-manager initialization rolls back its lock so corrected startup can retry', t => {
  const f = workspace(t);
  const obstruction = path.join(f.cwd, '.agis', 'jobs');
  fs.mkdirSync(path.dirname(obstruction), { recursive: true });
  fs.writeFileSync(obstruction, 'not a directory');
  assert.throws(() => createJobs({ cwd: f.cwd }));
  fs.unlinkSync(obstruction);
  assert.doesNotThrow(() => ownJobs(f));
});

test('closing HTTP while a job runs releases its workspace lock after that job finishes', async t => {
  const f = workspace(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started = false;
  const { server, port } = await ownServer(f, () => ({ handle: async () => { started = true; await gate; } }));
  const response = await post(port, '/api/jobs', { message: 'background work', requestId: 'closing' });
  const job = await response.json();
  const jobFile = path.join(f.cwd, '.agis', 'jobs', job.id + '.json');
  try {
    await waitUntil(() => started);
    await closeServer(server);
    assert.throws(() => createJobs({ cwd: f.cwd }), /已有.*运行/);
  } finally { release(); }
  await waitUntil(() => JSON.parse(fs.readFileSync(jobFile)).finishedAt);
  assert.equal(fs.existsSync(path.join(f.cwd, '.agis', 'workspace.lock')), false,
    'a closed server must not retain the lock after its final job completes');
});
