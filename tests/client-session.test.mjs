import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import vm from 'node:vm';
import {createRequestTrust} from '../src/web/request-trust.mjs';
import {createClientFetch} from '../src/web/client-fetch.mjs';

for(const kind of ['node','browser'])test(kind+' client refreshes token after explicit pre-execution rejection without duplicating effects',async t=>{
  let actions=0,trust;
  const server=http.createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    try{const result=trust.inspect(req);if(result.session)return res.end(JSON.stringify(result.session));actions++;req.resume();res.end('{"ok":true}');}
    catch(e){req.resume();res.statusCode=e.statusCode||500;res.end(JSON.stringify({code:e.code}));}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
  const origin='http://127.0.0.1:'+server.address().port;
  const rotate=()=>trust=createRequestTrust({host:'127.0.0.1',getPort:()=>server.address().port});rotate();
  let client;
  if(kind==='node')client=createClientFetch();
  else{
    const context={window:{},location:{href:origin+'/',origin},URL,Headers,fetch:(url,options)=>fetch(new URL(url,origin),options)};
    vm.runInNewContext(fs.readFileSync(new URL('../src/web/session-client.js',import.meta.url),'utf8'),context);
    client=context.window.agisFetch;
  }
  assert.equal((await client(origin+'/api/action',{method:'POST',body:'{}'})).status,200);
  rotate();
  assert.equal((await client(origin+'/api/action',{method:'POST',body:'{}'})).status,200);
  assert.equal(actions,2);
});
