import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {prepareRetry} from '../src/main-agent.mjs';
import {reflectionReason} from '../src/reflection.mjs';

test('已通过的同次接力不重新建议续做；失败接力继续保留原契约',t=>{
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-relay-continue-'));t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
 const dir=path.join(cwd,'runs','relay-run');fs.mkdirSync(path.join(dir,'tasks'),{recursive:true});
 const put=(name,data)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(data));
 const original={id:'t1',title:'测试',goal:'保留原范围与验收标准继续工作',cwd,allowedPaths:['out.txt'],acceptance:['原标准'],adapterId:'mock',attempt:1};
 put('meta.json',{goal:original.goal,finishedAt:'2026'});put('mandate.json',{tasks:[original]});
 put('tasks/t1.task.json',{...original,status:'failed'});
 put('tasks/t1-relay1.task.json',{...original,id:'t1-relay1',status:'ok'});put('tasks/t1-relay1.verify.json',{verdict:'pass'});
 assert.throws(()=>prepareRetry(cwd,'relay-run'),/没有可继续/);
 put('tasks/t1-relay1.task.json',{...original,id:'t1-relay1',status:'failed',allowedPaths:['.']});put('tasks/t1-relay1.verify.json',{verdict:'fail'});
 const retry=prepareRetry(cwd,'relay-run');assert.deepEqual(retry.tasks[0].allowedPaths,['out.txt']);assert.deepEqual(retry.tasks[0].acceptance,['原标准']);
});

test('接力被视为需复盘的恢复尝试，而非多个独立业务任务',()=>{
 assert.equal(reflectionReason([{id:'t1',status:'failed'},{id:'t1-relay1',status:'ok'}]),'relayed_task');
});
