import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createJobs} from '../src/jobs.mjs';

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return {promise, resolve};
}

function readAmendment(cwd) {
  const dir = path.join(cwd, '.agis', 'amendments');
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.json'));
  assert.equal(files.length, 1);
  return JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
}

test('暂停使纠正派发失败后，重启显式停止会持久撤销旧请求', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-amend-review-stop-'));
  const started = deferred();
  const cleanup = deferred();
  let calls = 0;
  let manager;
  t.after(async () => {
    cleanup.resolve();
    if (manager?.active()) await manager.stop(manager.active());
    manager?.close();
    assert.equal(path.dirname(cwd), path.resolve(os.tmpdir()));
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  manager = createJobs({cwd, createAgent: () => ({handle: async (message, emit, {signal}) => {
    calls++;
    const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
    started.resolve();
    await aborted;
    await cleanup.promise;
  }})});
  const source = manager.submit({message: '原目标：编写说明', requestId: 'source'});
  await started.promise;
  const input = {message: '增加示例', requestId: 'edit'};
  const amendment = manager.amend(source.id, input);
  const rejected = assert.rejects(amendment, /暂停/);
  manager.setPaused(true);
  cleanup.resolve();
  await rejected;
  assert.equal(readAmendment(cwd).status, 'pending');
  assert.notEqual(readAmendment(cwd).cancelled, true);
  manager.close();

  const createAgent = () => ({handle: async () => { calls++; }});
  manager = createJobs({cwd, createAgent});
  assert.equal(manager.control().paused, true);
  await manager.stop(source.id);
  assert.equal(readAmendment(cwd).cancelled, true);
  manager.setPaused(false);
  manager.close();

  // 再次重启，确保撤销不是只保存在当前管理器内存里。
  manager = createJobs({cwd, createAgent});
  await assert.rejects(manager.amend(source.id, input), /取消/);
  assert.equal(manager.list().length, 1);
  assert.equal(manager.active(), null);
  assert.equal(calls, 1, '重发已撤销请求不得调用新 agent');
});

test('继续任务尚无新运行时，纠正向新 agent 传入原运行和完整原契约', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-amend-review-retry-'));
  const started = deferred();
  const inputs = [];
  let manager;
  t.after(async () => {
    if (manager?.active()) await manager.stop(manager.active());
    manager?.close();
    assert.equal(path.dirname(cwd), path.resolve(os.tmpdir()));
    fs.rmSync(cwd, {recursive: true, force: true});
  });
  const runId = 'original-run';
  const runDir = path.join(cwd, 'runs', runId);
  fs.mkdirSync(path.join(runDir, 'tasks'), {recursive: true});
  const goal = '生成学生成绩报告';
  const task = {
    id: 't1', cwd, title: '导出成绩报告', goal: '按班级汇总成绩并生成报告',
    acceptance: ['保留全部学生记录', '按班级核对汇总成绩'],
    allowedPaths: ['output/report.csv'], adapterId: 'claude', attempt: 1, status: 'pending',
  };
  fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify({
    runId, cwd, goal, status: 'failed', startedAt: '2026-11-09T00:00:00Z',
    finishedAt: '2026-11-09T00:01:00Z',
  }));
  fs.writeFileSync(path.join(runDir, 'tasks', 't1.task.json'), JSON.stringify(task));
  fs.writeFileSync(path.join(runDir, 'mandate.json'), JSON.stringify({tasks: [task]}));
  manager = createJobs({cwd, createAgent: () => ({handle: async (message, emit, {signal}) => {
    inputs.push(message);
    if (inputs.length === 1) {
      const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
      started.resolve();
      await aborted;
    }
  }})});
  const source = manager.submit({
    message: '按原标准继续未完成任务', retryRunId: runId, requestId: 'retry',
  });
  await started.promise;
  assert.equal(source.runId, undefined, '复现继续任务尚未产生新运行的窗口');
  const amended = await manager.amend(source.id, {message: '另外增加图表', requestId: 'edit-retry'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inputs.length, 2);
  assert.equal(amended.sourceJobId, source.id);
  assert.equal(amended.status, 'succeeded');
  assert.ok(inputs[1].includes(runId));
  assert.ok(inputs[1].includes('另外增加图表'));
  const contractLine = inputs[1].split('\n').find(line => line.startsWith('原契约：'));
  assert.ok(contractLine, '原契约必须交给新 agent，不能只有通用继续文案');
  const contract = JSON.parse(contractLine.slice('原契约：'.length));
  assert.equal(contract.goal, goal + '（按原标准继续未完成的工作）');
  assert.equal(contract.tasks.length, 1);
  const original = contract.tasks[0];
  assert.equal(original.title, task.title);
  assert.ok(original.goal.startsWith(task.goal + '\n\n'));
  assert.equal(original.cwd, cwd);
  assert.deepEqual(original.acceptance, task.acceptance);
  assert.deepEqual(original.allowedPaths, task.allowedPaths);
  assert.equal(original.adapterId, task.adapterId);
});
