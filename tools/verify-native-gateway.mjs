import {clientFetch as fetch} from '../src/web/client-fetch.mjs';
// Explicit live verification against the user's existing Hermes; no native config changes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import {startServer} from '../src/web/server.mjs';
const cwd=fs.mkdtempSync(path.resolve('.agis/native-http-'));
fs.writeFileSync(path.join(cwd,'中文说明.txt'),'AGIS_HTTP_NATIVE_OK\n','utf8');
const {server,port}=await startServer({cwd,port:0});
const base=`http://127.0.0.1:${port}`;
let active;
const json=async(url,body)=>{
  const response=await fetch(base+url,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();if(!response.ok)throw new Error(data.error);return data;
};
async function submit(message){const job=await json('/api/jobs',{message,requestId:crypto.randomUUID()});active=job.id;return job;}
async function wait(job,fn,seconds=100){
  const until=Date.now()+seconds*1000;
  while(Date.now()<until){const row=await json('/api/jobs/'+job.id);if(fn(row))return row;if(row.finishedAt)throw new Error('任务提前结束：'+JSON.stringify(row.events.filter(e=>e.type==='error')));await new Promise(r=>setTimeout(r,350));}
  throw new Error('Live verification timeout');
}
const results={cwd};
try{
  const settings=await json('/api/settings');assert.equal(settings.nativeHermes,true);
  let job=await submit(`这是原生接入验证。仅用read_file读取这个UTF-8文件：${path.join(cwd,'中文说明.txt')}。只回复文件第一行，不修改文件，不保存记忆，不调用外部网络。`);
  let row=await wait(job,r=>r.finishedAt);
  assert.equal(row.status,'succeeded');assert.ok(row.events.some(e=>e.type==='reply'&&e.text.includes('AGIS_HTTP_NATIVE_OK')));
  assert.ok(row.events.some(e=>e.type==='log'&&e.text.includes('read_file')));
  results.read={jobId:job.id,status:row.status,streamed:row.events.some(e=>e.type==='native_delta'),native:row.events.find(e=>e.type==='native_session')};
  job=await submit('这是交互验证：请必须调用clarify工具，问我一个问题“继续吗”，收到回答后只回复“澄清已完成”。不修改文件或保存记忆。');
  row=await wait(job,r=>r.events.some(e=>e.type==='native_request'));
  const request=row.events.findLast(e=>e.type==='native_request');assert.equal(request.kind,'clarify');
  await json('/api/jobs/'+job.id+'/respond',{promptId:request.promptId,answer:'继续'});
  row=await wait(job,r=>r.finishedAt);assert.equal(row.status,'succeeded');
  results.clarify={jobId:job.id,status:row.status,settled:row.events.some(e=>e.type==='native_settled')};
  job=await submit('这是停止验证，请调用clarify问“等待停止测试”，等待回答，不执行其他工作。');
  await wait(job,r=>r.events.some(e=>e.type==='native_request'));
  row=await json('/api/jobs/'+job.id+'/stop',{});assert.equal(row.status,'cancelled');
  results.stop={jobId:job.id,status:row.status};active=null;
  fs.writeFileSync(path.join(cwd,'verification.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
}finally{
  if(active){try{await json('/api/jobs/'+active+'/stop',{});}catch{}}
  server.closeAllConnections();await new Promise(r=>server.close(r));
}
