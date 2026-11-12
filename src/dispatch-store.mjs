import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {readRecord,saveRecord,unlinked} from './project-store.mjs';

export function openDispatchStore(cwd,{saveState=saveRecord}={}){
  const home=unlinked(path.join(cwd,'.agis','dispatch'));
  fs.mkdirSync(home,{recursive:true});
  const file=path.join(home,'state.json'),lock=path.join(home,'service.lock'),owner=crypto.randomUUID();
  const acquire=()=>fs.writeFileSync(lock,JSON.stringify({owner,pid:process.pid}),{flag:'wx',mode:0o600});
  try{acquire();}catch(error){
    if(error.code!=='EEXIST')throw error;
    const recovery=path.join(home,'recovery.lock');
    try{fs.writeFileSync(recovery,owner,{flag:'wx',mode:0o600});}
    catch{throw new Error('Dispatch owner recovery is busy; preserve lock for reconciliation');}
    try{
      // Serialize stale-owner inspection and deletion. A concurrent opener must not delete a new owner.
      const prior=readRecord(lock,null);
      if(prior){
        if(!Number.isSafeInteger(prior.pid)||prior.pid<=0)throw new Error('Dispatch owner lock is corrupt');
        try{process.kill(prior.pid,0);throw new Error('Dispatch service already has an owner');}
        catch(e){if(e.code!=='ESRCH')throw e;}
        fs.unlinkSync(lock);
      }
      acquire();
    }finally{if(fs.readFileSync(recovery,'utf8')===owner)fs.unlinkSync(recovery);}
  }
  const release=()=>{if(readRecord(lock,null)?.owner===owner)fs.unlinkSync(lock);};
  try{
    const state=readRecord(file,{schemaVersion:1,batches:{},ledgers:{}});
    if(state?.schemaVersion!==1||!state.batches||Array.isArray(state.batches)||!state.ledgers||Array.isArray(state.ledgers))throw new Error('Dispatch state is corrupt; original preserved');
    return {state,save:value=>saveState(file,value),close:release};
  }catch(error){release();throw error;}
}
