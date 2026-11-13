import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createDispatchStore} from '../src/dispatch-store.mjs';

const moduleUrl = new URL('../src/dispatch-store.mjs', import.meta.url).href;

function fixture(t, {active = true} = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-dispatch-store-recovery-'));
  t.after(() => fs.rmSync(cwd, {recursive:true, force:true}));
  const store = createDispatchStore({cwd});
  const input = {requestId:'request', fingerprint:'payload', controllerWorkId:'controller', workspaceRoot:cwd,
    tasks:[{taskId:'logical',role:'execute',connectionId:'connection',revision:1,goal:'One approved task',
      allowedPaths:['src'],acceptance:['Return the requested result'],dependsOn:[],budgetMs:1000}]};
  const receipt = store.beginBatch({ownerId:'owner',input,snapshots:[{driverId:'stub',fingerprint:'frozen'}]});
  const taskId = receipt.taskIds[0];
  const binding = {nativeSessionId:'session',nativeTurnId:'turn'};
  if (active) store.updateTask(taskId, task => {
    task.status = 'running';
    task.attempt = {attemptId:'attempt',status:'running'};
    task.binding = binding;
  });
  const reopen = () => createDispatchStore({cwd});
  const request = (generation, patch={}) => ({type:'user_request',promptId:'prompt',generation,
    sessionId:'session',turnId:'turn',kind:'approval',choices:[{id:'allow-once'},{id:'deny'}],...patch});
  const response = (patch={}) => ({taskId,attemptId:'attempt',promptId:'prompt',generation:2,
    responseId:'answer',nativeSessionId:'session',nativeTurnId:'turn',answer:{id:'allow-once'},
    fingerprint:'answer-content',...patch});
  const proof = (patch={}) => ({attemptId:'attempt',binding,promptId:'prompt',generation:2,
    evidence:{authoritative:true,readOnly:true},...patch});
  return {cwd,store,input,receipt,taskId,binding,reopen,request,response,proof};
}

test('existing batch lookup returns the original receipt without consulting a connection or rewriting state', t => {
  const f = fixture(t);
  const stateFile = path.join(f.cwd,'.agis/dispatch/state.json');
  const before = fs.readFileSync(stateFile);
  const receipt = f.reopen().getExistingBatch({ownerId:'owner',input:f.input});
  assert.deepEqual(receipt,f.receipt);
  receipt.taskIds.push('tampered');
  assert.deepEqual(f.reopen().getExistingBatch({ownerId:'owner',input:f.input}),f.receipt);
  assert.equal(f.store.getExistingBatch({ownerId:'other',input:f.input}),null);
  assert.throws(() => f.store.getExistingBatch({ownerId:'owner',input:{...f.input,fingerprint:'changed'}}),
    error => error.code === 'request_conflict');
  assert.deepEqual(fs.readFileSync(stateFile),before);
});

test('new tasks freeze directory device and inode using exact bigint values', t => {
  const f = fixture(t,{active:false});
  const realPath = fs.realpathSync(f.cwd);
  const stat = fs.statSync(realPath,{bigint:true});
  assert.deepEqual(f.reopen().get(f.taskId).workspaceIdentity,{
    realPath:process.platform === 'win32' ? realPath.toLowerCase() : realPath,
    device:String(stat.dev),inode:String(stat.ino),
  });
});

test('older question generations cannot overwrite a current pending question after reopening', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.reopen().appendEvents(f.taskId,{events:[f.request(1)]});
  assert.equal(f.reopen().get(f.taskId).pendingRequests.prompt.generation,2);
});

test('an old settled event cannot delete a newer pending question', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.reopen().appendEvents(f.taskId,{events:[{...f.request(1),type:'user_settled'}]});
  assert.equal(f.reopen().get(f.taskId).pendingRequests.prompt.generation,2);
});

test('a settled generation remains closed across restart and cannot be resurrected', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2),{...f.request(2),type:'user_settled'}]});
  f.reopen().appendEvents(f.taskId,{events:[f.request(2),f.request(1)]});
  assert.equal(f.reopen().get(f.taskId).pendingRequests.prompt,undefined);
  f.reopen().appendEvents(f.taskId,{events:[f.request(3)]});
  assert.equal(f.reopen().get(f.taskId).pendingRequests.prompt.generation,3);
});

test('question state is scoped to the active attempt, native session and native turn', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  for (const patch of [{attemptId:'old-attempt'},{sessionId:'other-session'},{turnId:'other-turn'}]) {
    f.reopen().appendEvents(f.taskId,{events:[{...f.request(9,patch),type:'user_settled'}]});
    assert.equal(f.reopen().get(f.taskId).pendingRequests.prompt.generation,2);
  }
});

test('transport gaps quarantine pending questions until a complete authoritative snapshot is checked', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.store.appendEvents(f.taskId,{events:[],gap:true});
  const afterGap = f.reopen().get(f.taskId);
  assert.equal(afterGap.pendingRequestsTrusted,false);
  assert.deepEqual(afterGap.pendingRequests,{});
  assert.equal(afterGap.quarantinedPendingRequests.prompt.generation,2);
  f.reopen().appendEvents(f.taskId,{events:[f.request(3)]});
  assert.deepEqual(f.reopen().get(f.taskId).pendingRequests,{});
  assert.throws(() => f.store.reserveResponse(f.taskId,f.response()),error => error.code === 'response_state_unconfirmed');
  assert.throws(() => f.store.reconcilePendingRequests(f.taskId,{...f.proof(),complete:false,pendingRequests:[f.request(2)]}),
    error => error.code === 'invalid_recovery_evidence');
  assert.throws(() => f.store.reconcilePendingRequests(f.taskId,{...f.proof({binding:{...f.binding,nativeTurnId:'other'}}),complete:true,pendingRequests:[]}),
    error => error.code === 'stale_response');
  assert.throws(() => f.store.reconcilePendingRequests(f.taskId,{...f.proof(),complete:true,pendingRequests:[f.request(2)]}),
    error => error.code === 'stale_response');
  f.store.reconcilePendingRequests(f.taskId,{...f.proof(),complete:true,pendingRequests:[f.request(3)]});
  const restored = f.reopen().get(f.taskId);
  assert.equal(restored.pendingRequestsTrusted,true);
  assert.equal(restored.eventGap,true);
  assert.deepEqual(restored.pendingRequests.prompt.choices,[{id:'allow-once'},{id:'deny'}]);
  assert.equal(f.store.reserveResponse(f.taskId,f.response({generation:3})).existing,false);
});

test('natural language and incomplete proofs cannot restore pending questions', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)],gap:true});
  for (const evidence of [{success:true},{authoritative:'true',readOnly:true},{authoritative:true},{authoritative:true,readOnly:false}]) {
    assert.throws(() => f.store.reconcilePendingRequests(f.taskId,{...f.proof({evidence}),complete:true,pendingRequests:[]}),
      error => error.code === 'invalid_recovery_evidence');
  }
  assert.equal(f.reopen().get(f.taskId).pendingRequestsTrusted,false);
});

test('a complete snapshot closes missing questions durably without allowing old events to revive them', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.store.reconcilePendingRequests(f.taskId,{...f.proof(),complete:true,pendingRequests:[]});
  f.reopen().appendEvents(f.taskId,{events:[f.request(2)]});
  assert.equal(f.reopen().get(f.taskId).pendingRequests.prompt,undefined);
});

test('response reservation rechecks live generation and native binding inside its transaction', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  for (const patch of [{generation:1},{attemptId:'other'},{nativeSessionId:'other'},{nativeTurnId:'other'}]) {
    assert.throws(() => f.reopen().reserveResponse(f.taskId,f.response(patch)),error => error.code === 'stale_response');
  }
  f.store.appendEvents(f.taskId,{events:[{...f.request(2),type:'user_settled'}]});
  assert.throws(() => f.reopen().reserveResponse(f.taskId,f.response()),error => error.code === 'stale_response');
  assert.equal(f.store.getResponse(f.taskId,'answer'),null);
});

test('competing response IDs cannot reserve two answers to the same native question', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.store.reserveResponse(f.taskId,f.response());
  assert.throws(() => f.reopen().reserveResponse(f.taskId,f.response({responseId:'another',fingerprint:'other'})),
    error => error.code === 'response_pending');
  assert.equal(f.reopen().reserveResponse(f.taskId,f.response()).existing,true);
});

test('an uncertain response survives restart and only matching read-only acknowledgement can reconcile it', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.store.reserveResponse(f.taskId,f.response());
  f.store.acknowledgeResponse(f.taskId,'answer',{status:'unknown',reasonCode:'ack_lost'});
  const unknown = f.reopen().getResponse(f.taskId,'answer');
  assert.equal(unknown.status,'unknown');
  assert.equal(unknown.accepted,null);
  assert.equal(unknown.acknowledgedAt,null);
  assert.equal(f.reopen().reserveResponse(f.taskId,f.response()).existing,true);
  assert.throws(() => f.store.reconcileResponse(f.taskId,'answer',{...f.proof({generation:1}),accepted:true}),
    error => error.code === 'stale_response');
  assert.throws(() => f.store.reconcileResponse(f.taskId,'answer',{...f.proof({evidence:{success:true}}),accepted:true}),
    error => error.code === 'invalid_recovery_evidence');
  const ack = f.store.reconcileResponse(f.taskId,'answer',{...f.proof(),accepted:true,status:'acknowledged'});
  assert.equal(ack.status,'acknowledged');
  assert.equal(ack.accepted,true);
  assert.equal(f.reopen().getResponse(f.taskId,'answer').acknowledgedAt,ack.acknowledgedAt);
  assert.equal(f.reopen().reserveResponse(f.taskId,f.response()).response.status,'acknowledged');
});

test('late transport errors cannot overwrite an already acknowledged response', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.store.reserveResponse(f.taskId,f.response());
  f.store.acknowledgeResponse(f.taskId,'answer',{accepted:true});
  assert.throws(() => f.reopen().acknowledgeResponse(f.taskId,'answer',{status:'unknown'}),
    error => error.code === 'response_conflict');
  assert.equal(f.store.getResponse(f.taskId,'answer').accepted,true);
});

test('four durable submission checkpoints survive abrupt stub process exit without inventing native evidence', t => {
  const phases = ['accepted_before_launch','attempt_before_open','native_accepted_before_binding','terminal_before_persistence'];
  for (const phase of phases) {
    const f = fixture(t,{active:false});
    const script = `import fs from 'node:fs';import {createDispatchStore} from ${JSON.stringify(moduleUrl)};
      const cwd=${JSON.stringify(f.cwd)},taskId=${JSON.stringify(f.taskId)},phase=${JSON.stringify(phase)};
      const store=createDispatchStore({cwd});
      if(phase!=='accepted_before_launch') store.updateTask(taskId,task=>{
        task.status='running';task.attempt={attemptId:'durable-attempt',phase:'intent_persisted'};
        if(phase==='terminal_before_persistence')task.binding={nativeSessionId:'s',nativeTurnId:'t'};
      });
      if(phase==='native_accepted_before_binding'||phase==='terminal_before_persistence')
        fs.writeFileSync(cwd+'/native-stub-evidence.json',JSON.stringify({accepted:true,terminal:phase==='terminal_before_persistence'}));
      process.exit(17);`;
    const result = spawnSync(process.execPath,['--input-type=module','--eval',script],{encoding:'utf8'});
    assert.equal(result.status,17,result.stderr || phase);
    const reopened = f.reopen();
    assert.deepEqual(reopened.getExistingBatch({ownerId:'owner',input:f.input}),f.receipt,phase);
    const task = reopened.get(f.taskId);
    assert.equal(task.status,phase==='accepted_before_launch'?'queued':'running',phase);
    assert.equal(task.terminal,null,phase);
    assert.equal(task.binding?.nativeSessionId??null,phase==='terminal_before_persistence'?'s':null,phase);
  }
});

test('corrupt and unsupported store originals remain byte-for-byte unchanged after failed reads and writes', t => {
  for (const corrupt of ['{broken',JSON.stringify({schemaVersion:999,batches:{},tasks:{},responses:{}})]) {
    const f = fixture(t);
    const file = path.join(f.cwd,'.agis/dispatch/state.json');
    fs.writeFileSync(file,corrupt);
    assert.throws(() => f.reopen().list(),error => error.code === 'dispatch_store_corrupt');
    assert.throws(() => f.store.beginBatch({ownerId:'owner',input:f.input,snapshots:[{}]}),
      error => error.code === 'dispatch_store_corrupt');
    assert.equal(fs.readFileSync(file,'utf8'),corrupt);
    assert.equal(fs.existsSync(path.join(f.cwd,'.agis/dispatch/state.lock')),false);
  }
});

test('malformed nested task state is rejected without rewriting the original', t => {
  const f = fixture(t);
  const file = path.join(f.cwd,'.agis/dispatch/state.json');
  const state = JSON.parse(fs.readFileSync(file,'utf8'));
  state.tasks[f.taskId].pendingRequests = [];
  const original = JSON.stringify(state);
  fs.writeFileSync(file,original);
  assert.throws(() => f.reopen().list(),error => error.code === 'dispatch_store_corrupt');
  assert.equal(fs.readFileSync(file,'utf8'),original);
});

test('response records can be listed after reopening without exposing mutable store state', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.store.reserveResponse(f.taskId,f.response());
  const responses = f.reopen().listResponses(f.taskId);
  assert.equal(responses.length,1);
  assert.equal(responses[0].responseId,'answer');
  responses[0].status = 'acknowledged';
  assert.equal(f.reopen().listResponses(f.taskId)[0].status,'intent');
  assert.throws(() => f.store.listResponses('unknown-task'),error => error.code === 'task_not_found');
});

test('a current-attempt question retains its native IDs while the start result binding is still in flight', t => {
  const f = fixture(t);
  f.store.updateTask(f.taskId,task => {task.binding = {nativeSessionId:'session',nativeTurnId:null};});
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  const pending = f.reopen().get(f.taskId).pendingRequests.prompt;
  assert.equal(pending.sessionId,'session');
  assert.equal(pending.turnId,'turn');
  assert.equal(pending.generation,2);
});

test('legacy gap records expose quarantined questions without rewriting their original bytes on read', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  const file = path.join(f.cwd,'.agis/dispatch/state.json');
  const state = JSON.parse(fs.readFileSync(file,'utf8'));
  const task = state.tasks[f.taskId];
  delete task.pendingRequestsTrusted;
  delete task.promptGenerations;
  delete task.quarantinedPendingRequests;
  task.eventGap = true;
  const original = JSON.stringify(state);
  fs.writeFileSync(file,original);
  const recovered = f.reopen().get(f.taskId);
  assert.equal(recovered.pendingRequestsTrusted,false);
  assert.deepEqual(recovered.pendingRequests,{});
  assert.equal(recovered.quarantinedPendingRequests.prompt.generation,2);
  assert.equal(fs.readFileSync(file,'utf8'),original);
});

test('a snapshot captured before a newer host event cannot close the newer pending question', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  const expectedEventCursor = f.store.get(f.taskId).eventCursor;
  f.store.appendEvents(f.taskId,{events:[f.request(3)]});
  assert.throws(() => f.store.reconcilePendingRequests(f.taskId,{
    ...f.proof(),complete:true,pendingRequests:[],expectedEventCursor,
  }),error => error.code === 'stale_snapshot');
  assert.equal(f.reopen().get(f.taskId).pendingRequests.prompt.generation,3);
});

test('settled events received during a gap still prevent a complete old snapshot from resurrecting a question', t => {
  const f = fixture(t);
  f.store.appendEvents(f.taskId,{events:[f.request(2)]});
  f.store.appendEvents(f.taskId,{events:[],gap:true});
  f.store.appendEvents(f.taskId,{events:[{...f.request(2),type:'user_settled'}]});
  const expectedEventCursor = f.store.get(f.taskId).eventCursor;
  assert.throws(() => f.store.reconcilePendingRequests(f.taskId,{
    ...f.proof(),complete:true,pendingRequests:[f.request(2)],expectedEventCursor,
  }),error => error.code === 'stale_response');
  assert.equal(f.reopen().get(f.taskId).pendingRequestsTrusted,false);
  assert.deepEqual(f.reopen().get(f.taskId).pendingRequests,{});
});
