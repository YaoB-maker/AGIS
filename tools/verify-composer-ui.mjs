import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {startServer} from '../src/web/server.mjs';
const cwd=fs.mkdtempSync(path.resolve('.agis/composer-ui-'));
const {server,port}=await startServer({cwd,port:0});
const base=`http://127.0.0.1:${port}`;
console.log(JSON.stringify({url:base,cwd}),true);
try{
  let result;
  for(let n=0;n<480;n++){
    const rows=await(await fetch(base+'/api/jobs')).json();
    if(rows.length&&rows.every(j=>j.finishedAt)){result=rows;break;}
    await new Promise(r=>setTimeout(r,500));
  }
  assert.equal(result?.length,1,'Answer must not create a second job');
  assert.equal(result[0].status,'succeeded');
  assert.ok(result[0].events.some(e=>e.type==='reply'&&e.text.includes('AGIS_COMPOSER_REPLY_OK')));
  fs.writeFileSync(path.join(cwd,'verification.json'),JSON.stringify({oneJob:true,reply:true,jobId:result[0].id},null,2));
  console.log('composer-ui-verified');
}finally{
  const rows=await(await fetch(base+'/api/jobs')).json();
  for(const job of rows.filter(j=>!j.finishedAt))await fetch(base+'/api/jobs/'+job.id+'/stop',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  server.closeAllConnections();await new Promise(r=>server.close(r));
}
