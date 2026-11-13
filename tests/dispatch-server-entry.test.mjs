import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startServer} from '../src/web/server.mjs';

test('normal server exposes bound tools and requires a separate trusted UI session for child responses',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-tool-server-'));
  const calls=[];
  const app=await startServer({cwd,port:0,createAgent:()=>({async handle(){}}),
    nativeDispatchOptions:{registry:{},dispatcher:{async respond(auth,input){calls.push({auth,input});return {accepted:true};}}}});
  t.after(async()=>{await new Promise(resolve=>app.server.close(resolve));fs.rmSync(cwd,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+app.port;
  const invalid=await fetch(origin+'/api/native-tools',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({operation:'capabilities',arguments:{},source:{}})});
  assert.equal(invalid.status,403);
  assert.equal((await fetch(origin+'/api/dispatch/ui-session')).status,403);
  const session=await fetch(origin+'/api/dispatch/ui-session',{headers:{'sec-fetch-site':'same-origin'}});
  const {token}=await session.json();
  assert.match(token,/^[a-f0-9]{64}$/);
  const response=await fetch(origin+'/api/dispatch/child/respond',{method:'POST',headers:{
    origin,'content-type':'application/json','x-agis-ui-token':token},body:JSON.stringify({responseId:'answer',answer:'deny'})});
  assert.equal(response.status,200);
  assert.equal(calls[0].auth.userId,'local-user');
  assert.equal(calls[0].input.taskId,'child');
});
