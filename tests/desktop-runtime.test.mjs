import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { matchesIdentity, connectService, hasActiveJobs, resolveWorkspace } from '../desktop/runtime.mjs';

test('reuse requires AGIS identity, protocol and exact canonical workspace', () => {
  const cwd = process.cwd();
  assert.equal(matchesIdentity({app:'agis',version:1,workspace:cwd}, cwd), true);
  for (const identity of [{app:'other',version:1,workspace:cwd}, {app:'agis',version:2,workspace:cwd}, {app:'agis',version:1}, {app:'agis',version:1,workspace:path.dirname(cwd)}]) assert.equal(matchesIdentity(identity,cwd),false);
});
test('packaged default workspace is writable user data, development keeps project', () => {
  assert.equal(resolveWorkspace({packaged:true,userData:'/user',project:'/program'}),path.resolve('/user/workspace'));
  assert.equal(resolveWorkspace({packaged:false,userData:'/user',project:'/program'}),path.resolve('/program'));
  assert.equal(resolveWorkspace({packaged:true,userData:'/user',project:'/program',selected:'/chosen'}),path.resolve('/chosen'));
});
test('only exact matching identity reuses service without starting one', async () => {
  let starts=0;
  const result=await connectService({workspace:process.cwd(),probe:async()=>({app:'agis',version:1,workspace:process.cwd()}),start:async()=>{starts++;}});
  assert.equal(result.owned,false);assert.equal(starts,0);assert.equal(result.url,'http://127.0.0.1:5180');
});
test('wrong or old service is never loaded; new service binds random port', async () => {
  for (const identity of [{app:'agis',version:1}, {app:'agis',version:1,workspace:path.dirname(process.cwd())},null]) {
    let options;
    const server={close(){}};
    const result=await connectService({workspace:process.cwd(),probe:async()=>identity,start:async o=>{options=o;return {server,port:12345};}});
    assert.deepEqual(options,{cwd:process.cwd(),port:0,host:'127.0.0.1'});
    assert.equal(result.owned,true);assert.equal(result.server,server);assert.equal(result.url,'http://127.0.0.1:12345');
  }
});
test('unavailable status and running/cancelling jobs block unconfirmed exit', () => {
  assert.equal(hasActiveJobs(null),true);
  assert.equal(hasActiveJobs([{status:'running'}]),true);
  assert.equal(hasActiveJobs([{status:'cancelling'}]),true);
  assert.equal(hasActiveJobs([{status:'succeeded',finishedAt:'now'}]),false);
  assert.equal(hasActiveJobs([]),false);
});
