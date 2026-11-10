import assert from 'node:assert/strict';
import { test } from 'node:test';
const task = {id:'t1',title:'写说明',goal:'为这个项目补充说明文档，内容应清晰准确。',acceptance:['README.md 包含运行方式'],allowedPaths:['README.md']};

test('主控计划拒绝重复 ID、空标准、路径越界与超量任务', async () => {
  const { prepareTaskPlan } = await import('../src/task-plan.mjs');
  const options = {cwd:process.cwd(),allowedAdapters:['mock']};
  assert.throws(()=>prepareTaskPlan([task,task],options),/重复/);
  assert.throws(()=>prepareTaskPlan([{...task,acceptance:[]}],options),/acceptance/);
  for (const path of ['../outside','src/../../outside','C:\\outside','/outside']) {
    assert.throws(()=>prepareTaskPlan([{...task,allowedPaths:[path]}],options),/路径/);
  }
  assert.throws(()=>prepareTaskPlan(Array.from({length:5},(_,i)=>({...task,id:'t'+i})),options),/4/);
  assert.throws(()=>prepareTaskPlan([{...task,id:'t1-r1'}],options),/重试/);
  assert.equal(prepareTaskPlan([{...task,id:'a'.repeat(29)}],options)[0].id.length,29);
  for(const size of [30,31,32]) assert.throws(()=>prepareTaskPlan([{...task,id:'a'.repeat(size)}],options),/29/);
});

test('主控计划保留指定执行器，并限制单任务预算', async () => {
  const { prepareTaskPlan } = await import('../src/task-plan.mjs');
  const options = {cwd:process.cwd(),allowedAdapters:['mock'],maxBudgetMs:180000};
  const [prepared] = prepareTaskPlan([{...task,adapterId:'mock',budgetMs:900000}],options);
  assert.equal(prepared.adapterId,'mock');
  assert.equal(prepared.budgetMs,180000);
  assert.equal(prepareTaskPlan([{...task,budgetMs:-1}],{...options,maxBudgetMs:1000})[0].budgetMs,1000);
  assert.throws(()=>prepareTaskPlan([{...task,adapterId:'unknown'}],options),/执行器/);
});

test('并行计划不允许重叠的改动范围', async () => {
  const { prepareTaskPlan } = await import('../src/task-plan.mjs');
  assert.throws(()=>prepareTaskPlan([task,{...task,id:'t2'}],{cwd:process.cwd()}),/重叠/);
  assert.throws(()=>prepareTaskPlan([{...task,allowedPaths:['.']},{...task,id:'t2'}],{cwd:process.cwd()}),/重叠/);
  assert.throws(()=>prepareTaskPlan([{...task,allowedPaths:['src/a*']},{...task,id:'t2',allowedPaths:['src/ab*']}],{cwd:process.cwd()}),/重叠/);
  assert.throws(()=>prepareTaskPlan([{...task,allowedPaths:['src']},{...task,id:'t2',allowedPaths:['././src']}],{cwd:process.cwd()}),/重叠/);
});
