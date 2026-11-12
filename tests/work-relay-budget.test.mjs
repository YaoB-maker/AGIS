import {test} from 'node:test';
import assert from 'node:assert/strict';
import {withWorkRelayBudget,reserveRoleRelay} from '../src/work-relay-budget.mjs';
import {runRoleWithRelay} from '../src/model-relay.mjs';
import {defaultRoutingConfig} from '../src/model-routing.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {inheritedRelayBudget} from '../src/work-relay-budget.mjs';

test('continuation inherits role consumption from the full saved run chain',t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-relay-chain-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  for(const id of ['prior','latest'])fs.mkdirSync(path.join(cwd,'runs',id,'routing'),{recursive:true});
  fs.writeFileSync(path.join(cwd,'runs','latest','mandate.json'),JSON.stringify({sourceRunId:'prior'}));
  fs.writeFileSync(path.join(cwd,'runs','latest','routing','relays.json'),'[]');
  fs.writeFileSync(path.join(cwd,'runs','prior','routing','relays.json'),JSON.stringify([{role:'execute',decision:'selected'}]));
  fs.writeFileSync(path.join(cwd,'runs','prior','main-agent.json'),JSON.stringify({relays:[{role:'main',decision:'selected'}]}));
  assert.deepEqual(inheritedRelayBudget(cwd,'latest').roleRelays,{execute:1,main:1});
  assert.throws(()=>inheritedRelayBudget(cwd,'../escape'));
  assert.throws(()=>inheritedRelayBudget(cwd,'missing'));
});

test('relay reservations persist before invocation and survive separate phases',async()=>{
  const ledger={},saved=[];
  const candidate=id=>({candidateId:id,adapterId:id,modelId:id,providerId:id,accountId:id,health:'ready',funding:'credits',remaining:10,roleCapabilities:['main'],identityVerified:true});
  let secondary=0;
  const run=()=>runRoleWithRelay({role:'main',initialCandidate:candidate('first'),config:defaultRoutingConfig(),inventory:{candidates:[candidate('next')]},invoke:async c=>{
    if(c.candidateId==='first')return {ok:false,error:'HTTP 402 Insufficient Balance'};
    assert.equal(saved.at(-1).roleRelays.main,1);secondary++;return {ok:true};
  }});
  await withWorkRelayBudget({ledger,persist:()=>saved.push(structuredClone(ledger))},run);
  await withWorkRelayBudget({ledger:structuredClone(ledger),persist:()=>{}},run);
  assert.equal(secondary,1);
});

test('failed durable reservation does not authorize a relay or mutate consumed budget',()=>{
  const ledger={};
  withWorkRelayBudget({ledger,persist:()=>{throw Error('disk failure');}},()=>{
    assert.throws(()=>reserveRoleRelay('execute'),/disk failure/);
    assert.deepEqual(ledger,{});
  });
});
