import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshot,checkBoundary } from '../src/guard.mjs';

test('等长且时间戳相同的源码改动仍能被边界检查发现',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agis-content-'));
  try {
    const file=path.join(dir,'code.mjs');
    fs.writeFileSync(file,'v1');fs.utimesSync(file,1000000000,1000000000);
    const before=snapshot(dir);
    fs.writeFileSync(file,'v2');fs.utimesSync(file,1000000000,1000000000);
    assert.deepEqual(checkBoundary(before,snapshot(dir),['other.txt']).outside,['code.mjs']);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
