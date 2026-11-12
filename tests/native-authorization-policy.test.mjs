import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadNativeAuthorizationPolicy} from '../src/native-authorization-policy.mjs';

const valid={
  version:1,id:'hc11-approval',revision:1,
  allowedAdapters:['codex','claude'],allowedPaths:['hello.txt'],
  acceptance:['hello.txt exists and contains exactly AGIS_HC11_OK'],
  maxTaskMs:180000,maxCalls:2,maxActiveMs:360000,verificationPolicy:'session',
};

function fixture(t,value=valid){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-authorization-'));
  const file=path.join(cwd,'.agis','native-dispatch-authorization.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify(value));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  return {cwd,file};
}

test('explicit native authorization policy is validated, frozen into a stable fingerprint and returns clones',t=>{
  const {cwd,file}=fixture(t);
  const policy=loadNativeAuthorizationPolicy({cwd,file,env:{}});
  assert.equal(policy.id,'hc11-approval');
  assert.deepEqual(policy.allowedAdapters,['codex','claude']);
  assert.deepEqual(policy.allowedPaths,['hello.txt']);
  assert.equal(policy.maxCalls,2);
  assert.equal(policy.policyHash,crypto.createHash('sha256').update(JSON.stringify({version:1,...policy,policyHash:undefined})).digest('hex'));
  assert.match(policy.policyHash,/^[a-f0-9]{64}$/);

  const other=loadNativeAuthorizationPolicy({cwd,file,env:{}});
  other.allowedAdapters.push('mutated');
  assert.deepEqual(policy.allowedAdapters,['codex','claude']);
});

test('an absent default policy stays fail-closed while an explicitly configured missing file blocks startup',t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-authorization-missing-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  assert.equal(loadNativeAuthorizationPolicy({cwd,env:{}}),null);
  assert.throws(()=>loadNativeAuthorizationPolicy({cwd,env:{AGIS_NATIVE_AUTHORIZATION_FILE:path.join(cwd,'missing.json')}}),/不存在或不可读取/);
});

test('native authorization rejects unknown fields, duplicate adapters and inconsistent budgets',t=>{
  const cases=[
    [{...valid,unexpected:true},/未知字段/],
    [{...valid,allowedAdapters:['codex','codex']},/不得重复/],
    [{...valid,allowedPaths:[]},/allowedPaths/],
    [{...valid,maxCalls:5},/maxCalls/],
    [{...valid,maxActiveMs:179999},/maxActiveMs/],
    [{...valid,verificationPolicy:'model'},/verificationPolicy/],
  ];
  for(const [value,expected] of cases){
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-authorization-invalid-'));
    const file=path.join(cwd,'.agis','native-dispatch-authorization.json');
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(value));
    t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
    assert.throws(()=>loadNativeAuthorizationPolicy({cwd,file,env:{}}),expected);
  }
});
