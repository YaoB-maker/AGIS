import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS } from '../src/adapters/registry.mjs';
import { runPipeline } from '../src/pipeline.mjs';

test('Hermes 计划直接执行，使用指定执行器并经过独立文件验收',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-plan-'));let runDir;let writes=0,checks=0;
  const ids=['test-main-writer','test-main-review'];
  t.after(()=>{for(const id of ids){const i=ADAPTERS.findIndex(a=>a.id===id);if(i>=0)ADAPTERS.splice(i,1);}fs.rmSync(cwd,{recursive:true,force:true});if(runDir)fs.rmSync(runDir,{recursive:true,force:true});});
  ADAPTERS.push({id:ids[0],run:async()=>{writes++;fs.writeFileSync(path.join(cwd,'done.txt'),'verified');return {ok:true,text:JSON.stringify({status:'ok',summary:'已写入',evidence:{changedFiles:['done.txt'],commands:[]}}),durationMs:1};}});
  ADAPTERS.push({id:ids[1],run:async()=>{checks++;assert.equal(fs.readFileSync(path.join(cwd,'done.txt'),'utf8'),'verified');return {ok:true,text:'{"verdict":"pass","reason":"已读取实际文件"}',durationMs:1};}});
  const result=await runPipeline({goal:'在隔离工作目录创建并验证一个文件',cwd,taskPlan:[{id:'t1',title:'写验证文件',goal:'创建 done.txt，内容必须是 verified，作为管线验证。',acceptance:['done.txt 内容为 verified'],allowedPaths:['done.txt'],adapterId:ids[0]}],plannerAdapter:'must-not-run',verifierAdapter:ids[1]});
  runDir=result.runCtx.dir;
  assert.equal(path.dirname(runDir),path.join(cwd,'runs'));
  assert.equal(writes,1);assert.equal(checks,1);
  assert.equal(result.tasks[0].adapterId,ids[0]);
  assert.equal(result.verdicts.get('t1').verdict,'pass');
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir,'plan.json'),'utf8'))[0].adapterId,ids[0]);
});
