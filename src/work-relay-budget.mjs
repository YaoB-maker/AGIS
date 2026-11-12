import {AsyncLocalStorage} from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

const budgets=new AsyncLocalStorage();
export function inheritedRelayBudget(cwd,runId){
  const ledger={roleRelays:{}},seen=new Set();
  const read=file=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
  while(runId){
    if(typeof runId!=='string'||! /^[a-zA-Z0-9_-]{1,150}$/.test(runId)||seen.has(runId)||seen.size>=32)throw Error('Invalid continuation relay chain');
    seen.add(runId);const dir=path.join(cwd,'runs',runId);
    if(!fs.statSync(dir).isDirectory()||fs.lstatSync(dir).isSymbolicLink())throw Error('Missing continuation relay evidence');
    const main=read(path.join(dir,'main-agent.json'));
    const relays=[...(read(path.join(dir,'routing','relays.json'))||[]),...(main?.relays||[])];
    for(const event of relays)if(event.decision==='selected'&&['main','execute','verify','reflect'].includes(event.role))ledger.roleRelays[event.role]=1;
    runId=read(path.join(dir,'mandate.json'))?.sourceRunId||read(path.join(dir,'meta.json'))?.sourceRunId||main?.sourceRunId;
  }
  return ledger;
}
// Only the host installs this scope. Nested phases share the outer work budget.
export function withWorkRelayBudget({ledger,persist},work){
  if(budgets.getStore())return work();
  if(!ledger||typeof ledger!=='object'||typeof persist!=='function')throw Error('Host relay ledger is required');
  return budgets.run({ledger,persist},work);
}
export function reserveRoleRelay(role){
  const context=budgets.getStore();
  if(!context)return true; // Standalone callers still enforce their local 0/1 policy.
  if(!['main','execute','verify','reflect','plan'].includes(role))throw Error('Unknown relay role');
  const {ledger,persist}=context,previous=ledger.roleRelays;
  if(previous?.[role]>=1)return false;
  ledger.roleRelays={...previous,[role]:1};
  try{persist();}catch(error){if(previous===undefined)delete ledger.roleRelays;else ledger.roleRelays=previous;throw error;}
  return true;
}
