import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import {startServer} from '../src/web/server.mjs';
const cwd=fs.mkdtempSync(path.resolve('.agis/workspace-live-'));
const roots=['中文项目 A','中文项目 B'].map(name=>path.join(cwd,name));
for(const [index,root]of roots.entries()){fs.mkdirSync(root);fs.writeFileSync(path.join(root,'说明.txt'),'WORKSPACE_'+index,'utf8');}
const {server,port}=await startServer({cwd,port:0});const base=`http://127.0.0.1:${port}`;
const call=async(route,body)=>{
  const r=await fetch(base+route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw new Error(d.error);return d;
};
const result={cwd,checks:[]};let active;
try{
  for(const [index,root]of roots.entries()){
    await call('/api/chat-workspace',{path:root});
    const job=await call('/api/jobs',{message:'这是工作区绑定只读验证。请用 read_file 读取当前工作目录下相对路径“说明.txt”，只返回文件内容。不要搜索其他目录，不修改文件、不保存记忆。',requestId:crypto.randomUUID()});active=job.id;
    let row;
    for(let n=0;n<200;n++){row=await call('/api/jobs/'+job.id);if(row.finishedAt)break;await new Promise(r=>setTimeout(r,500));}
    assert.equal(row.status,'succeeded',JSON.stringify(row.events.filter(e=>e.type==='error')));
    const native=row.events.find(e=>e.type==='native_session');assert.equal(native.cwd,fs.realpathSync.native(root));
    assert.ok(row.events.some(e=>e.type==='reply'&&e.text.includes('WORKSPACE_'+index)));
    result.checks.push({path:root,sessionId:native.sessionId,cwd:native.cwd,relativeRead:true});
    assert.deepEqual(fs.readdirSync(root),['说明.txt']);
  }
  assert.notEqual(result.checks[0].sessionId,result.checks[1].sessionId);
  await call('/api/chat-workspace',{path:roots[0]});
  assert.equal((await call('/api/chat-workspace')).selectedPath,fs.realpathSync.native(roots[0]));
  result.reselectedFirst=true;active=null;
  fs.writeFileSync(path.join(cwd,'verification.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}finally{if(active)try{await call('/api/jobs/'+active+'/stop',{});}catch{}server.closeAllConnections();await new Promise(r=>server.close(r));}
