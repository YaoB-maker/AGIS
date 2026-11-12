import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {startServer} from '../src/web/server.mjs';
async function fixture(t){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-web-trust-'));let calls=0,picks=0;
  const runtime=await startServer({cwd,port:0,createAgent:()=>({handle:async()=>{calls++;}}),workspacePicker:async()=>{picks++;return null;}});
  const base='http://127.0.0.1:'+runtime.port;
  t.after(async()=>{runtime.server.closeAllConnections();await new Promise(r=>runtime.server.close(r));fs.rmSync(cwd,{recursive:true,force:true});});
  return {...runtime,cwd,base,calls:()=>calls,picks:()=>picks};
}
async function token(base){const r=await fetch(base+'/api/client-session',{headers:{'X-AGIS-Client':'1'}});assert.equal(r.status,200);return (await r.json()).token;}
test('default production guard rejects cross-origin simple JSON jobs and projects before side effects',async t=>{
  const f=await fixture(t);
  for(const route of ['/api/jobs','/api/projects','/api/chat-workspace/pick']){
    const r=await fetch(f.base+route,{method:'POST',headers:{Origin:'https://untrusted.example','Content-Type':'text/plain'},body:JSON.stringify({message:'must not run',requestId:'bad'})});
    assert.equal(r.status,403);assert.equal((await r.json()).code,'origin_rejected');
  }
  assert.equal(f.calls(),0);assert.equal(f.picks(),0);
  assert.deepEqual((await(await fetch(f.base+'/api/jobs')).json()),[]);
});
test('bootstrap is same-origin/custom-header only, has no CORS and token never appears in identity',async t=>{
  const f=await fixture(t);
  assert.equal((await fetch(f.base+'/api/client-session')).status,403);
  assert.equal((await fetch(f.base+'/api/client-session',{headers:{'X-AGIS-Client':'1',Origin:'null'}})).status,403);
  assert.equal((await fetch(f.base+'/api/client-session',{headers:{'X-AGIS-Client':'1','Sec-Fetch-Site':'cross-site'}})).status,403);
  const r=await fetch(f.base+'/api/client-session',{headers:{'X-AGIS-Client':'1',Origin:f.base}});
  assert.equal(r.status,200);assert.equal(r.headers.get('access-control-allow-origin'),null);assert.equal(r.headers.get('cache-control'),'no-store');
  const key=(await r.json()).token;assert.match(key,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(await(await fetch(f.base+'/api/identity')).json()),new RegExp(key));
});
test('missing/wrong token, mismatched origin and text/plain are refused; explicit CLI token succeeds',async t=>{
  const f=await fixture(t),key=await token(f.base),url=f.base+'/api/jobs',body=JSON.stringify({message:'local authorized fixture',requestId:'ok'});
  for(const headers of [{'Content-Type':'application/json'},{'Content-Type':'application/json','X-AGIS-Client-Token':'wrong'},{'Content-Type':'application/json','X-AGIS-Client-Token':key,Origin:'http://localhost:1'},{'Content-Type':'text/plain','X-AGIS-Client-Token':key}]){
    const r=await fetch(url,{method:'POST',headers,body});assert.ok([403,415].includes(r.status));
  }
  assert.equal(f.calls(),0);
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-AGIS-Client-Token':key},body});assert.equal(r.status,202);
  await new Promise(r=>setTimeout(r,30));assert.equal(f.calls(),1);
});
test('valid same-origin binary upload works and forged Host is rejected',async t=>{
  const f=await fixture(t),key=await token(f.base);
  const upload=await fetch(f.base+'/api/uploads?name=fixture.txt',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-AGIS-Client-Token':key,Origin:f.base},body:'fixture'});
  assert.equal(upload.status,201);
  const forged=await new Promise((resolve,reject)=>{const req=http.request(f.base+'/api/identity',{headers:{Host:'evil.example:'+f.port}},r=>{r.resume();r.on('end',()=>resolve(r.statusCode));});req.on('error',reject);req.end();});
  assert.equal(forged,403);
});
