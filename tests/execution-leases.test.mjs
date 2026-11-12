import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {getExecutionLeases} from '../src/execution-leases.mjs';

function fixture(t){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-leases-')),clients=[];
  t.after(()=>{for(const client of clients)client.close();fs.rmSync(cwd,{recursive:true,force:true});});
  return {cwd,open:()=>{const client=getExecutionLeases(cwd);clients.push(client);return client;}};
}

test('synchronous adoption writer refuses busy gates and stale closed clients',t=>{
  const f=fixture(t),leases=f.open(),p=leases.openParent({workId:'p',workspaceRoot:f.cwd});
  const writer=leases.tryAcquireWriter(p,{workId:'adopt'});
  assert.throws(()=>leases.tryAcquireWriter(p,{workId:'other'}),e=>e.code==='lease_busy');
  leases.settleWriter(writer,{confirmed:true});leases.finishParent(p);leases.close();
  assert.throws(()=>leases.tryAcquireWriter(p,{workId:'closed'}),e=>e.code==='lease_closed');
});
test('a coordinating parent may admit its own writer without self-deadlock',async t=>{
  const f=fixture(t),leases=f.open(),parent=leases.openParent({workId:'p1',workspaceRoot:f.cwd,exclusive:true});
  leases.addChild(parent,'batch1');
  const writer=await leases.acquireWriter(parent,{workId:'child1'});
  assert.equal(leases.snapshot().writer.workId,'child1');
  leases.settleWriter(writer,{confirmed:true});leases.completeChild(parent,'batch1');leases.finishParent(parent);
  assert.equal(leases.busy(),false);
});
test('clients share one registry and different controllers cannot concurrently hold a writer',async t=>{
  const f=fixture(t),a=f.open(),b=f.open(),pa=a.openParent({workId:'a',workspaceRoot:f.cwd}),pb=b.openParent({workId:'b',workspaceRoot:f.cwd});
  const first=await a.acquireWriter(pa,{workId:'a-child'});let entered=false;
  const second=b.acquireWriter(pb,{workId:'b-child'}).then(w=>{entered=true;return w;});
  await new Promise(r=>setTimeout(r,20));assert.equal(entered,false);
  a.settleWriter(first,{confirmed:true});const next=await second;b.settleWriter(next,{confirmed:true});
  a.finishParent(pa);b.finishParent(pb);
});

test('legacy adoption reconciliation requires the original request and durable settlement proof',async t=>{
  const f=fixture(t),first=f.open(),parent=first.openParent({workId:'legacy-adopt:goal:1',workspaceRoot:f.cwd,kind:'legacy_adoption'});
  first.tryAcquireWriter(parent,{workId:'legacy-adopt:goal:1:write'});first.close();
  const reopened=f.open(),state=reopened.snapshot();
  assert.equal(state.writer.state,'execution_unknown');assert.equal(state.parents['legacy-adopt:goal:1'].status,'execution_unknown');
  assert.throws(()=>reopened.reconcileLegacyAdoption({workId:'legacy-adopt:goal:1',requestId:'wrong',workspaceRoot:f.cwd,proof:{status:'adopted',requestId:'right',hash:'h'}}),e=>e.code==='invalid_recovery_proof');
  reopened.reconcileLegacyAdoption({workId:'legacy-adopt:goal:1',requestId:'right',workspaceRoot:f.cwd,proof:{status:'adopted',requestId:'right',hash:'h'}});
  assert.equal(reopened.busy(),false);assert.equal(reopened.snapshot().parents['legacy-adopt:goal:1'].reconciliation.requestId,'right');
});
test('stopping parent aborts children, denies new children and waits for actual exit',async t=>{
  const f=fixture(t),leases=f.open(),parent=leases.openParent({workId:'p',workspaceRoot:f.cwd});
  leases.addChild(parent,'batch1');const writer=await leases.acquireWriter(parent,{workId:'child'});
  leases.stopParent(parent,'user_stopped');assert.equal(leases.signal(parent).aborted,true);
  assert.throws(()=>leases.addChild(parent,'batch2'),e=>e.code==='parent_stopped');assert.equal(leases.busy(),true);
  leases.settleWriter(writer,{confirmed:true});leases.completeChild(parent,'batch1');leases.finishParent(parent);
  assert.equal(leases.busy(),false);
});
test('unknown writer remains a persistent blocker across registry reconstruction',async t=>{
  const f=fixture(t),a=f.open(),p=a.openParent({workId:'p',workspaceRoot:f.cwd});
  const writer=await a.acquireWriter(p,{workId:'child'});a.settleWriter(writer,{confirmed:false});a.finishParent(p);
  assert.equal(a.busy(),true);a.close();const b=f.open();
  assert.throws(()=>b.openParent({workId:'new',workspaceRoot:f.cwd,exclusive:true}),e=>e.code==='execution_unknown');
  assert.equal(b.snapshot().writer.state,'execution_unknown');
});

test('authoritative native terminal proof may reconcile only its unknown child-free coordinating parent',t=>{
  const f=fixture(t),a=f.open(),p=a.openParent({workId:'native',workspaceRoot:f.cwd,kind:'native_job',exclusive:true});
  a.markUnknown(p);a.finishParent(p);
  const proof={source:'native_gateway_inspection',controllerWorkId:'native',status:'terminal',sessionId:'native1',admissionId:'admit1',workspaceRoot:f.cwd};
  assert.throws(()=>a.reconcileNativeParent({workId:'native',generation:'wrong',proof}),e=>e.code==='invalid_lease');
  a.reconcileNativeParent({workId:'native',generation:p.generation,proof});assert.equal(a.busy(),false);
  const q=a.openParent({workId:'with-child',workspaceRoot:f.cwd,kind:'native_job'});a.addChild(q,'unfinished');a.markUnknown(q);
  assert.throws(()=>a.reconcileNativeParent({workId:q.workId,generation:q.generation,proof:{...proof,controllerWorkId:q.workId}}),e=>e.code==='execution_unknown');
  assert.equal(a.busy(),true);
});
test('parent finishing early retains admitted child work and blocks a new external parent',async t=>{
  const f=fixture(t),leases=f.open(),p=leases.openParent({workId:'p',workspaceRoot:f.cwd,exclusive:true});
  leases.addChild(p,'child');leases.finishParent(p);
  assert.equal(leases.busy(),true);
  assert.throws(()=>leases.openParent({workId:'other',workspaceRoot:f.cwd,exclusive:true}),e=>e.code==='lease_busy');
  const writer=await leases.acquireWriter(p,{workId:'child'});
  leases.settleWriter(writer,{confirmed:true});leases.completeChild(p,'child');assert.equal(leases.busy(),false);
});
test('copied model-shaped handles and stale generations cannot settle another owner',async t=>{
  const f=fixture(t),leases=f.open(),p=leases.openParent({workId:'p',workspaceRoot:f.cwd}),writer=await leases.acquireWriter(p,{workId:'child'});
  assert.throws(()=>leases.settleWriter({...writer},{confirmed:true}),e=>e.code==='invalid_lease');
  leases.settleWriter(writer,{confirmed:true});leases.finishParent(p);
  const next=leases.openParent({workId:'p',workspaceRoot:f.cwd});
  assert.throws(()=>leases.stopParent(p),e=>e.code==='invalid_lease');leases.finishParent(next);
});
test('root binding must match a host parent and wait cancellation does not release another writer',async t=>{
  const f=fixture(t),leases=f.open(),p=leases.openParent({workId:'p',workspaceRoot:f.cwd}),other=leases.openParent({workId:'other',workspaceRoot:f.cwd});
  assert.equal(leases.findParent('p',f.cwd),p);
  assert.throws(()=>leases.findParent('p',os.tmpdir()),e=>e.code==='context_mismatch');
  const writer=await leases.acquireWriter(p,{workId:'child'}),stop=new AbortController();
  const pending=leases.acquireWriter(other,{workId:'queued',signal:stop.signal});stop.abort();
  await assert.rejects(pending);assert.equal(leases.snapshot().writer.workId,'child');
  leases.settleWriter(writer,{confirmed:true});leases.finishParent(p);leases.finishParent(other);
});
