import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startServer} from '../src/web/server.mjs';
import {clientFetch} from '../src/web/client-fetch.mjs';

test('application token cannot impersonate dispatch controller; tool context is resolved outside model body',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-dispatch-http-'));let submitted=0;
  const context={controllerWorkId:'bound-controller',authorization:{allowedAdapters:['codex']}};
  const service={submit:(input,binding)=>{assert.equal(binding,context);submitted++;return {accepted:true,batchId:'batch1'};},get:binding=>{assert.equal(binding,context);return {status:'running'};},wait:async()=>({status:'running'}),cancel:()=>({status:'stopping'})};
  const runtime=await startServer({cwd,port:0,createAgent:()=>({handle:async()=>{}}),dispatchOptions:{service,resolveContext:token=>token==='fixture-tool-token'?context:null}});
  t.after(async()=>{runtime.server.closeAllConnections();await new Promise(r=>runtime.server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+runtime.port;
  let r=await clientFetch(base+'/api/dispatch',{method:'POST',body:JSON.stringify({sessionId:'forged'})});
  assert.equal(r.status,403);assert.equal(submitted,0);
  r=await clientFetch(base+'/api/dispatch',{method:'POST',headers:{'X-AGIS-Tool-Token':'fixture-tool-token'},body:'{}'});
  assert.equal(r.status,202);assert.equal(submitted,1);
  r=await fetch(base+'/api/dispatch/batch1');assert.equal(r.status,403);
  r=await fetch(base+'/api/dispatch/batch1',{headers:{'X-AGIS-Tool-Token':'fixture-tool-token'}});assert.equal(r.status,200);
});
