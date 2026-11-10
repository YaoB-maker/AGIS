import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareExit } from '../desktop/shutdown.mjs';

test('shared service exit never accesses or closes jobs',async()=>{
  assert.equal(await prepareExit({service:{owned:false},jobs:new Proxy({},{get(){throw Error('shared jobs accessed');}})}),true);
});
test('cancel exit preserves active work and submissions',async()=>{
  let closed=false;
  const jobs={active:()=> 'running',close:()=>{closed=true;}};
  assert.equal(await prepareExit({service:{owned:true},jobs,confirm:async()=>false}),false);
  assert.equal(closed,false);
});
test('confirmed exit freezes submissions and waits for actual cancellation',async()=>{
  const events=[];let active='first',release;
  const cleanup=new Promise(resolve=>{release=resolve;});
  const jobs={active:()=>active,close:()=>events.push('freeze'),stop:async id=>{events.push(id);await cleanup;active=null;}};
  let finished=false;
  const result=prepareExit({service:{owned:true},jobs,confirm:async()=>{active='new-during-dialog';return true;}}).then(value=>{finished=true;return value;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(finished,false);assert.deepEqual(events,['freeze','new-during-dialog']);
  release();assert.equal(await result,true);
});
test('idle owned service freezes synchronously without confirmation',async()=>{
  let frozen=false;
  const result=prepareExit({service:{owned:true},jobs:{active:()=>null,close:()=>{frozen=true;}},confirm:()=>{throw Error('unnecessary prompt');}});
  assert.equal(frozen,true);assert.equal(await result,true);
});
