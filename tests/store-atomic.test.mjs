import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {writeJson} from '../src/store.mjs';

test('原子记录替换遇到瞬时共享占用时有界重试，不丢记录',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agis-store-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const file=path.join(home,'state.json');writeJson(file,{old:true});
  const rename=fs.renameSync;let calls=0;
  t.mock.method(fs,'renameSync',(a,b)=>{if(++calls<3)throw Object.assign(new Error('busy'),{code:'EPERM'});return rename(a,b);});
  writeJson(file,{new:true});assert.equal(calls,3);assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{new:true});
  assert.deepEqual(fs.readdirSync(home),['state.json']);
});

test('持续替换失败不覆盖原记录，不无限重试并清理本次暂存文件',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agis-store-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const file=path.join(home,'state.json');writeJson(file,{old:true});let calls=0;
  t.mock.method(fs,'renameSync',()=>{calls++;throw Object.assign(new Error('denied'),{code:'EACCES'});});
  assert.throws(()=>writeJson(file,{new:true}),/denied/);assert.ok(calls<=6);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{old:true});assert.deepEqual(fs.readdirSync(home),['state.json']);
});
