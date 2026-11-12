import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createNativeToolBindings} from '../src/native-tool-bindings.mjs';
import {createNativeDispatchHost} from '../src/native-dispatch-host.mjs';

function fixture(t){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-host-'));
  const connectionFile=path.join(cwd,'plugins','agis-dispatch','connection.json');
  const job={id:'job1',message:'执行已确认的测试任务',policy:{hash:'policy1'}};
  const source={sessionId:'native1',taskId:'native1',sessionKey:'gui:native1',workspaceRoot:cwd,profile:'default'};
  const authority={...source,admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:2,executionGeneration:3,status:'started',controllerWorkId:'job1'};
  const bindings=createNativeToolBindings({verifyCurrent:async()=>authority,pendingTimeoutMs:50});
  const host=createNativeDispatchHost({
    bindings,connectionFile,endpoint:'http://127.0.0.1:51234',startupInstance:'startup1',
    authorizationForJob:()=>({id:'approval1',revision:1,policyHash:'policy1',allowedAdapters:['fixture'],
      allowedPaths:['.'],acceptance:['原请求验收'],maxTaskMs:10000,maxCalls:2,maxActiveMs:20000,verificationPolicy:'session'}),
  });
  t.after(()=>{host.close();bindings.close();fs.rmSync(cwd,{recursive:true,force:true});});
  return {cwd,connectionFile,job,source,authority,bindings,host};
}

test('host prepares an owner-only connection before admission and provisions it atomically',async t=>{
  const f=fixture(t);
  const receipt=f.host.prepare({job:f.job,nativeSession:f.source});
  assert.deepEqual(receipt,{admissionHandshake:true});
  const connection=JSON.parse(fs.readFileSync(f.connectionFile,'utf8'));
  assert.equal(connection.endpoint,'http://127.0.0.1:51234');
  assert.match(connection.toolToken,/^[a-f0-9]{64}$/);
  assert.equal(connection.owner,'agis-dispatch');
  assert.equal(connection.startupInstance,'startup1');
  await assert.rejects(f.bindings.resolve(connection.toolToken,f.source,{operation:'status'}),error=>error.code==='context_unbound');
  f.host.authorize({jobId:f.job.id,proof:f.authority});
  const context=await f.bindings.resolve(connection.toolToken,f.source,{operation:'status'});
  assert.equal(context.controllerWorkId,f.job.id);
  assert.equal(context.admissionId,'admit1');
});

test('terminal revocation removes only the connection owned by this host',async t=>{
  const f=fixture(t);
  f.host.prepare({job:f.job,nativeSession:f.source});
  const connection=JSON.parse(fs.readFileSync(f.connectionFile,'utf8'));
  f.host.authorize({jobId:f.job.id,proof:f.authority});
  f.host.revokeController(f.job.id);
  assert.equal(fs.existsSync(f.connectionFile),false);
  assert.equal(await f.bindings.resolve(connection.toolToken,f.source,{operation:'status'}),null);

  fs.mkdirSync(path.dirname(f.connectionFile),{recursive:true});
  fs.writeFileSync(f.connectionFile,JSON.stringify({endpoint:'http://127.0.0.1:9999',toolToken:'a'.repeat(64),owner:'another'}));
  f.host.revokeController('unrelated');
  assert.equal(fs.existsSync(f.connectionFile),true);
});

test('a second admission cannot replace the active host connection',t=>{
  const f=fixture(t);
  f.host.prepare({job:f.job,nativeSession:f.source});
  assert.throws(()=>f.host.prepare({job:{...f.job,id:'job2'},nativeSession:{...f.source,sessionId:'native2',taskId:'native2'}}),/already bound/i);
});
