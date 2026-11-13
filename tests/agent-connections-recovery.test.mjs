import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createAgentConnectionsApi} from '../src/web/agent-connections-api.mjs';
import {createConnectionStore} from '../src/agents/connection-store.mjs';
import {createAgentRegistry} from '../src/agents/registry.mjs';
import * as probes from '../src/agents/probe.mjs';

function workspace(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-t214-storage-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  return cwd;
}
const input=(patch={})=>({schemaVersion:1,displayName:'Agent',kind:'agent',enabled:true,
  allowedRoles:['execute'],driverId:'acp-stdio',driverVersion:'1',transport:'stdio',
  launch:{executable:process.execPath,args:[],envRefs:{}},...patch});
const entry=(patch={})=>({...input(),id:'old-agent',revision:3,capabilities:{},probeEvidence:null,
  createdAt:'2026-11-13T00:00:00.000Z',updatedAt:'2026-11-13T00:00:00.000Z',deletedAt:null,...patch});
const files=cwd=>{const home=path.join(cwd,'.agis','agent-connections');return {home,
  connections:path.join(home,'connections.json'),lock:path.join(home,'connections.lock'),
  journal:path.join(home,'migration','v1-to-v2.json'),backup:path.join(home,'migration','connections.v1.backup.json')};};
function legacy(cwd,connections=[entry()]) {
  const f=files(cwd);fs.mkdirSync(f.home,{recursive:true});
  const bytes=Buffer.from(JSON.stringify({schemaVersion:1,connections},null,3)+'\n');
  fs.writeFileSync(f.connections,bytes);return bytes;
}
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const drivers=version=>({resolveDriver:()=>({driverVersion:version,protocol:'acp'})});

test('actual v1 envelope migrates once with byte-exact backup, item journal and unchanged descriptors',t=>{
  const cwd=workspace(t),bytes=legacy(cwd),f=files(cwd);
  const store=createConnectionStore({cwd});
  assert.equal(store.listConnections()[0].revision,3);
  const record=JSON.parse(fs.readFileSync(f.connections,'utf8'));
  assert.equal(record.schemaVersion,2);
  assert.equal(record.connections[0].schemaVersion,1);
  assert.deepEqual(fs.readFileSync(f.backup),bytes);
  const journal=JSON.parse(fs.readFileSync(f.journal,'utf8'));
  assert.equal(journal.state,'complete');
  assert.equal(journal.sourceHash,digest(bytes));
  assert.equal(journal.items[0].status,'applied');
  const before=fs.readFileSync(f.journal,'utf8');
  assert.equal(createConnectionStore({cwd}).listConnections().length,1);
  assert.equal(fs.readFileSync(f.journal,'utf8'),before);
});

for(const window of ['after_backup','after_journal','after_replace','before_complete']) {
  test('migration recovers idempotently after '+window,t=>{
    const cwd=workspace(t),bytes=legacy(cwd),f=files(cwd);
    const store=createConnectionStore({cwd,recoveryFault:point=>{if(point===window)throw new Error('injected crash');}});
    assert.throws(()=>store.listConnections(),/injected crash/);
    assert.deepEqual(fs.readFileSync(f.backup),bytes);
    const restored=createConnectionStore({cwd});
    assert.equal(restored.listConnections().length,1);
    assert.equal(JSON.parse(fs.readFileSync(f.journal,'utf8')).state,'complete');
    assert.equal(restored.getConnection('old-agent').revision,3);
    assert.equal(restored.listConnections().length,1);
  });
}

test('bad individual records are isolated, raw backup and healthy connection remain readable',t=>{
  const cwd=workspace(t),bad={...entry({id:'bad-agent'}),driverId:'bad driver'};
  const bytes=legacy(cwd,[entry(),bad]),f=files(cwd),store=createConnectionStore({cwd});
  assert.deepEqual(store.listConnections().map(x=>x.id),['old-agent']);
  assert.equal(store.getRecoveryDiagnostics().quarantined[0].id,'bad-agent');
  assert.throws(()=>store.getConnection('bad-agent'),e=>e.code==='connection_quarantined');
  assert.deepEqual(fs.readFileSync(f.backup),bytes);
  store.updateConnection('old-agent',3,{displayName:'still usable'});
  assert.deepEqual(JSON.parse(fs.readFileSync(f.connections,'utf8')).quarantined[0].entry,bad);
});

test('known-dead lock owner is reclaimed; live and unknown owner locks are retained',t=>{
  const cwd=workspace(t),f=files(cwd);fs.mkdirSync(f.home,{recursive:true});
  const record={schemaVersion:1,pid:214214,ownerToken:'old-owner',processStartedAt:'2020-01-01T00:00:00Z'};
  fs.writeFileSync(f.lock,JSON.stringify(record));
  const dead=createConnectionStore({cwd,lockOwnerStatus:()=> 'dead'});
  assert.ok(dead.createConnection(input()));
  for(const [bytes,status] of [[JSON.stringify({...record,pid:process.pid}),'alive'],['','unknown']]) {
    fs.writeFileSync(f.lock,bytes);
    const store=createConnectionStore({cwd,lockOwnerStatus:()=>status});
    assert.throws(()=>store.createConnection(input()),e=>e.code==='connection_store_busy');
    assert.equal(fs.readFileSync(f.lock,'utf8'),bytes);
  }
});

test('rollback refuses later revision, deletion or added connections and preserves all bytes',t=>{
  for(const change of [
    store=>store.updateConnection('old-agent',3,{displayName:'User changed'}),
    store=>store.removeConnection('old-agent',3),
    store=>store.createConnection(input({displayName:'New user connection'})),
  ]) {
    const cwd=workspace(t);legacy(cwd);const f=files(cwd),store=createConnectionStore({cwd});
    store.listConnections();change(store);const before=fs.readFileSync(f.connections);
    assert.equal(store.rollbackMigration({activeWork:false}).status,'conflict');
    assert.deepEqual(fs.readFileSync(f.connections),before);
  }
});

test('rollback requires work reconciliation and restores only the unchanged migration bytes',t=>{
  const cwd=workspace(t),bytes=legacy(cwd),store=createConnectionStore({cwd}),f=files(cwd);
  store.listConnections();
  assert.equal(store.rollbackMigration().reasonCode,'migration_rollback_reconciliation_required');
  assert.equal(store.rollbackMigration({activeWork:true}).reasonCode,'migration_rollback_active_work');
  assert.equal(store.rollbackMigration({activeWork:false}).status,'rolled_back');
  assert.deepEqual(fs.readFileSync(f.connections),bytes);
  assert.equal(createConnectionStore({cwd}).listConnections()[0].revision,3);
  assert.deepEqual(fs.readFileSync(f.connections),bytes);
});

test('probe evidence cache restores across instances without execution and keeps original remote TTL',t=>{
  const cwd=workspace(t);let now=1_000_000;
  const descriptor=entry({transport:'http',launch:undefined,endpoint:'https://example.com/agent'});
  const plan=probes.planProbe(descriptor,{cwd,drivers:drivers('1')});
  const report={probeId:plan.probeId,connectionId:plan.connectionId,descriptorRevision:plan.descriptorRevision,
    descriptorFingerprint:plan.descriptorFingerprint,status:'handshake_ok',checkedAt:new Date(now).toISOString()};
  const first=probes.createProbeCache({cwd,now:()=>now});first.put(plan,report);
  now+=599000;
  const second=probes.createProbeCache({cwd,now:()=>now});
  assert.equal(second.get(plan)?.status,'handshake_ok');
  now+=1001;
  assert.equal(second.get(plan),null);
  assert.equal(typeof probes.resumeProbeCache,'function');
  assert.equal(probes.resumeProbeCache(plan.descriptorFingerprint,{cwd,plan,now:()=>now}),null);
});

test('runtime guard detects same-size/timestamp binary content and actual driver upgrades; old snapshot stays unchanged',t=>{
  assert.equal(typeof probes.captureConnectionRuntime,'function');
  assert.equal(typeof probes.inspectSnapshotRuntime,'function');
  const cwd=workspace(t),script=path.join(cwd,'agent.mjs');
  fs.writeFileSync(script,'original');
  const descriptor=entry({launch:{executable:process.execPath,args:[script],envRefs:{}}});
  const binding=probes.captureConnectionRuntime(descriptor,{cwd,drivers:drivers('1')});
  const snapshot={connection:descriptor,runtimeBinding:binding};
  assert.equal(probes.inspectSnapshotRuntime(snapshot,{cwd,drivers:drivers('1')}).matches,true);
  const before=JSON.stringify(snapshot),stat=fs.statSync(script);
  fs.writeFileSync(script,'upgraded');fs.utimesSync(script,stat.atime,stat.mtime);
  assert.equal(probes.inspectSnapshotRuntime(snapshot,{cwd,drivers:drivers('1')}).reasonCode,'connection_runtime_changed');
  assert.equal(probes.inspectSnapshotRuntime(snapshot,{cwd,drivers:drivers('2')}).matches,false);
  assert.equal(JSON.stringify(snapshot),before);
  assert.equal(probes.inspectSnapshotRuntime({connection:descriptor},{cwd,drivers:drivers('1')}).reasonCode,'snapshot_runtime_unknown');
});

test('new freezing refuses stale probe runtime and keeps existing frozen binding immutable',t=>{
  assert.equal(typeof probes.captureConnectionRuntime,'function');
  const cwd=workspace(t),script=path.join(cwd,'agent.mjs');fs.writeFileSync(script,'original');
  const store=createConnectionStore({cwd}),d=drivers('1');
  const created=store.createConnection(input({launch:{executable:process.execPath,args:[script],envRefs:{}}}));
  const runtimeBinding=probes.captureConnectionRuntime(created,{cwd,drivers:d});
  const checked=store.attachProbeEvidence(created.id,created.revision,{status:'handshake_ok',runtimeBinding});
  const registry=createAgentRegistry({store,drivers:d,cwd});
  const snapshot=registry.freezeConnection(checked.id,checked.revision,{role:'execute'});
  assert.equal(snapshot.runtimeBinding.fingerprint,runtimeBinding.fingerprint);
  fs.writeFileSync(script,'upgraded');
  assert.throws(()=>registry.freezeConnection(checked.id,checked.revision,{role:'execute'}),e=>e.code==='probe_recheck_required');
  assert.equal(snapshot.runtimeBinding.fingerprint,runtimeBinding.fingerprint);
});

test('restored cache rejects newer revision replacement, binary/driver upgrades and corrupt entries locally',t=>{
  const cwd=workspace(t),script=path.join(cwd,'cache-agent.mjs');fs.writeFileSync(script,'original');
  const descriptor=entry({launch:{executable:process.execPath,args:[script],envRefs:{}}});
  const plan=probes.planProbe(descriptor,{cwd,drivers:drivers('1')});
  const report={probeId:plan.probeId,connectionId:plan.connectionId,descriptorRevision:plan.descriptorRevision,
    descriptorFingerprint:plan.descriptorFingerprint,status:'handshake_ok',checkedAt:new Date().toISOString()};
  probes.createProbeCache({cwd}).put(plan,report);
  const upgraded=probes.planProbe(descriptor,{cwd,drivers:drivers('2')});
  assert.equal(probes.createProbeCache({cwd}).get(upgraded),null);
  fs.writeFileSync(script,'upgraded');
  assert.equal(probes.createProbeCache({cwd}).get(plan),null);
});

test('rollback recovery after replaced bytes completes without remigrating restored source',t=>{
  const cwd=workspace(t),bytes=legacy(cwd),f=files(cwd);
  const store=createConnectionStore({cwd,recoveryFault:point=>{if(point==='after_rollback_replace')throw new Error('rollback crash');}});
  store.listConnections();
  assert.throws(()=>store.rollbackMigration({activeWork:false}),/rollback crash/);
  assert.deepEqual(fs.readFileSync(f.connections),bytes);
  assert.equal(createConnectionStore({cwd}).listConnections().length,1);
  assert.deepEqual(fs.readFileSync(f.connections),bytes);
  assert.equal(JSON.parse(fs.readFileSync(f.journal,'utf8')).state,'rolled_back');
});

test('default owner check reclaims an actually exited Node pid and retains current live pid',t=>{
  const cwd=workspace(t),f=files(cwd);fs.mkdirSync(f.home,{recursive:true});
  const child=spawnSync(process.execPath,['-e','process.stdout.write(String(process.pid))'],{encoding:'utf8',windowsHide:true});
  assert.equal(child.status,0);
  const deadPid=Number(child.stdout);
  assert.ok(deadPid>0&&deadPid!==process.pid);
  fs.writeFileSync(f.lock,JSON.stringify({schemaVersion:1,pid:deadPid,ownerToken:'finished-child'}));
  assert.ok(createConnectionStore({cwd}).createConnection(input()));
  const live=JSON.stringify({schemaVersion:1,pid:process.pid,ownerToken:'live-owner'});
  fs.writeFileSync(f.lock,live);
  assert.throws(()=>createConnectionStore({cwd}).createConnection(input()),e=>e.code==='connection_store_busy');
  assert.equal(fs.readFileSync(f.lock,'utf8'),live);
});

test('runtime fingerprint resolves relative script in the requested work directory',t=>{
  const cwd=workspace(t);fs.writeFileSync(path.join(cwd,'relative-agent.mjs'),'original');
  const store=createConnectionStore({cwd});
  const created=store.createConnection(input({launch:{executable:process.execPath,args:['relative-agent.mjs'],envRefs:{}}}));
  const registry=createAgentRegistry({store,drivers:drivers('1')});
  const frozen=registry.freezeConnection(created.id,created.revision,{role:'execute',cwd});
  assert.equal(probes.inspectSnapshotRuntime(frozen,{cwd,drivers:drivers('1')}).matches,true);
});

test('corrupt persisted cache fails closed even if this process still holds the former evidence',t=>{
  const cwd=workspace(t),descriptor=entry(),plan=probes.planProbe(descriptor,{cwd});
  const report={probeId:plan.probeId,connectionId:plan.connectionId,descriptorRevision:plan.descriptorRevision,
    descriptorFingerprint:plan.descriptorFingerprint,status:'handshake_ok'};
  const cache=probes.createProbeCache({cwd});cache.put(plan,report);
  const home=path.join(files(cwd).home,'probes'),name=fs.readdirSync(home).find(x=>x.endsWith('.cache.json'));
  fs.writeFileSync(path.join(home,name),'{broken');
  assert.equal(cache.get(plan),null);
  assert.equal(fs.readFileSync(path.join(home,name),'utf8'),'{broken');
});

test('restarting API marks unfinished probe execution unknown and starts no process',async t=>{
  const cwd=workspace(t),f=files(cwd),probeId='d'.repeat(32),directory=path.join(f.home,'probes');
  fs.mkdirSync(directory,{recursive:true});
  const record={schemaVersion:1,probeId,owner:'prior-owner',connectionId:'old-agent',descriptorRevision:3,
    descriptorFingerprint:'a'.repeat(64),status:'probing',descriptor:entry(),report:null};
  fs.writeFileSync(path.join(directory,probeId+'.api.json'),JSON.stringify(record));
  let calls=0;
  const api=createAgentConnectionsApi({cwd,run:()=>{calls++;throw new Error('unexpected run');}});
  t.after(()=>api.close());
  const result=await api.handle({url:new URL('/api/agent-probes/'+probeId,'http://127.0.0.1'),
    req:{method:'GET'},json:(status,payload)=>({status,payload})});
  assert.equal(result.payload.probe.status,'unknown');
  assert.equal(result.payload.probe.reasonCode,'probe_execution_unknown');
  assert.equal(result.payload.probe.processReleased,false);
  assert.equal(calls,0);
});

test('corrupt migration journal restricts writes and rollback while healthy v2 records stay readable',t=>{
  const cwd=workspace(t);legacy(cwd);const f=files(cwd),store=createConnectionStore({cwd});
  store.listConnections();fs.writeFileSync(f.journal,'{broken journal');
  const bytes=fs.readFileSync(f.connections);
  assert.equal(createConnectionStore({cwd}).getConnection('old-agent').revision,3);
  assert.equal(store.getRecoveryDiagnostics().migrationReasonCode,'connection_migration_corrupt');
  assert.throws(()=>store.updateConnection('old-agent',3,{displayName:'not written'}),e=>e.code==='connection_migration_corrupt');
  assert.deepEqual(fs.readFileSync(f.connections),bytes);
  assert.equal(fs.readFileSync(f.journal,'utf8'),'{broken journal');
});

test('persistent revision guard survives cache reconstruction and corruption stays local',t=>{
  const cwd=workspace(t),descriptor=entry(),oldPlan=probes.planProbe(descriptor,{cwd});
  const newPlan=probes.planProbe({...descriptor,revision:4},{cwd});
  const result=plan=>({probeId:plan.probeId,connectionId:plan.connectionId,descriptorRevision:plan.descriptorRevision,
    descriptorFingerprint:plan.descriptorFingerprint,status:'handshake_ok'});
  probes.createProbeCache({cwd}).put(newPlan,result(newPlan));
  assert.throws(()=>probes.createProbeCache({cwd}).put(oldPlan,result(oldPlan)),e=>e.code==='stale_probe_result');
  const otherPlan=probes.planProbe(entry({id:'another-agent'}),{cwd});
  probes.createProbeCache({cwd}).put(otherPlan,result(otherPlan));
  const badFile=path.join(files(cwd).home,'probes',digest('old-agent')+'.cache.json');
  fs.writeFileSync(badFile,'{broken');
  assert.equal(probes.createProbeCache({cwd}).get(newPlan),null);
  assert.equal(probes.createProbeCache({cwd}).get(otherPlan)?.status,'handshake_ok');
});

test('expired remote probe evidence cannot qualify a new frozen connection',t=>{
  const cwd=workspace(t),d=drivers('1'),time=Date.parse('2026-11-13T12:00:00Z');
  const store=createConnectionStore({cwd});
  const created=store.createConnection(input({transport:'http',launch:undefined,endpoint:'https://example.com/agent'}));
  const runtimeBinding=probes.captureConnectionRuntime(created,{cwd,drivers:d});
  const checked=store.attachProbeEvidence(created.id,created.revision,{status:'handshake_ok',runtimeBinding,
    checkedAt:new Date(time-600001).toISOString()});
  const registry=createAgentRegistry({store,drivers:d,cwd,now:()=>new Date(time)});
  assert.throws(()=>registry.freezeConnection(checked.id,checked.revision,{role:'execute'}),e=>e.code==='probe_recheck_required');
});

test('malformed quarantine metadata does not hide healthy v2 entries or crash diagnostics',t=>{
  const cwd=workspace(t),store=createConnectionStore({cwd}),created=store.createConnection(input()),f=files(cwd);
  const record=JSON.parse(fs.readFileSync(f.connections,'utf8'));
  record.quarantined=[null,{id:created.id,entry:'malformed'}];
  const bytes=JSON.stringify(record);fs.writeFileSync(f.connections,bytes);
  assert.equal(store.listConnections().length,1);
  assert.equal(store.getConnection(created.id).id,created.id);
  const diagnostics=store.getRecoveryDiagnostics();
  assert.deepEqual(diagnostics.quarantined.map(item=>item.reasonCode),['invalid_quarantine_record','invalid_quarantine_record']);
  assert.equal(fs.readFileSync(f.connections,'utf8'),bytes);
  store.updateConnection(created.id,created.revision,{displayName:'still readable'});
  assert.equal(JSON.parse(fs.readFileSync(f.connections,'utf8')).quarantined[0].entry,null);
});
