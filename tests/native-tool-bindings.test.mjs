import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createNativeToolBindings} from '../src/native-tool-bindings.mjs';
import {createDispatchApi} from '../src/web/dispatch-api.mjs';

function fixture(t){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-binding-'));t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const source={sessionId:'native1',taskId:'hosttask1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default'};
  const context={controllerWorkId:'work1',sessionId:'native1',admissionId:'admit1',workspaceRoot:cwd,authorization:{id:'approval1'},callsUsed:0,activeMs:0,reservedMs:0};
  const authority={...source,admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:4,executionGeneration:2,status:'started'};
  let current=authority;
  const bindings=createNativeToolBindings({verifyCurrent:async()=>current});t.after(()=>bindings.close());
  const token=bindings.bind(context,authority);
  return {cwd,source,context,authority,bindings,token,setCurrent:value=>current=value};
}
test('native tool authority is host bound and returned contexts cannot mutate the original',async t=>{
  const f=fixture(t),ctx=await f.bindings.resolve(f.token,f.source,{operation:'dispatch'});
  assert.equal(ctx.controllerWorkId,'work1');ctx.authorization.id='changed';f.context.authorization.id='also changed';
  assert.equal((await f.bindings.resolve(f.token,f.source,{operation:'status'})).authorization.id,'approval1');
  assert.equal(await f.bindings.resolve('not-a-tool-token',f.source,{operation:'dispatch'}),null);
});
test('plugin observations and current Gateway receipt must both match the saved admission and generation',async t=>{
  const f=fixture(t);
  for(const [key,value] of [['sessionId','forged'],['taskId','forged'],['sessionKey','forged'],['workspaceRoot',os.tmpdir()],['profile','forged']])await assert.rejects(f.bindings.resolve(f.token,{...f.source,[key]:value},{operation:'dispatch'}),e=>e.code==='context_mismatch');
  for(const [key,value] of [['admissionId','next'],['gatewayInstanceId','next'],['gatewayEpoch',5],['executionGeneration',3]]){
    f.setCurrent({...f.authority,[key]:value});await assert.rejects(f.bindings.resolve(f.token,f.source,{operation:'dispatch'}),e=>e.code==='stale_native_binding');
  }
});
test('terminal receipt is readable but cannot admit new work; revoked or unavailable proof rejects',async t=>{
  const f=fixture(t);f.setCurrent({...f.authority,status:'terminal'});
  assert.ok(await f.bindings.resolve(f.token,f.source,{operation:'status'}));
  await assert.rejects(f.bindings.resolve(f.token,f.source,{operation:'dispatch'}),e=>e.code==='parent_stopped');
  f.setCurrent(null);await assert.rejects(f.bindings.resolve(f.token,f.source,{operation:'status'}),e=>e.code==='context_unbound');
  f.bindings.revokeController('work1');assert.equal(await f.bindings.resolve(f.token,f.source,{operation:'status'}),null);
});

test('revocation between asynchronous authority resolution and service invocation prevents side effects',async t=>{
  const f=fixture(t);let bindings,submitted=0,code;
  bindings=createNativeToolBindings({verifyCurrent:async()=>{queueMicrotask(()=>queueMicrotask(()=>bindings.revokeController('work1')));return f.authority;}});
  t.after(()=>bindings.close());const token=bindings.bind(f.context,f.authority);
  const api=createDispatchApi({nativeBindings:bindings,service:{submit(){submitted++;return {accepted:true};}}});
  await api({req:{method:'POST',headers:{'x-agis-tool-token':token}},url:new URL('http://127.0.0.1/api/native-tools'),readBody:async()=>JSON.stringify({operation:'dispatch',arguments:{},source:f.source}),json:(_status,result)=>{code=result.code;}});
  assert.equal(submitted,0);assert.equal(code,'context_unbound');
});
