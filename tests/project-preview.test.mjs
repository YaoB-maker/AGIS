import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
let api = {};
try { api = await import('../src/project-preview.mjs'); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-preview-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'server.cjs'), `const http=require('node:http');setTimeout(()=>http.createServer((req,res)=>res.end(process.env.PROJECT)).listen(Number(process.env.PORT),'127.0.0.1'),200);`);
  return cwd;
}
test('preview factory exposes managed lifecycle', () => assert.equal(typeof api.createPreviewManager, 'function'));

test('two previews use independent ports, override PORT, wait for HTTP, and really close', async t => {
  const cwd = fixture(t), m = api.createPreviewManager(); t.after(() => m.close());
  const starting = Date.now();
  const [a,b] = await Promise.all(['a','b'].map(key => m.start({ key, cwd, command: process.execPath, args: ['server.cjs'], env: { PROJECT: key, PORT: '1' } })));
  assert.ok(Date.now()-starting >= 200);
  assert.notEqual(a.url,b.url); assert.equal(a.status,'running'); assert.ok(a.pid > 0);
  assert.equal(new URL(a.url).hostname,'127.0.0.1'); assert.equal(await (await fetch(a.url)).text(),'a');
  assert.equal(await (await fetch(b.url)).text(),'b'); assert.equal(m.list().filter(p=>p.status==='running').length,2);
  await assert.rejects(m.start({key:'a',cwd,command:process.execPath,args:['server.cjs']}), /key|already|重复/i);
  await m.stop('a'); assert.throws(()=>process.kill(a.pid,0), e=>e.code==='ESRCH');
  await assert.rejects(fetch(a.url)); assert.equal(await (await fetch(b.url)).text(),'b');
  await m.close(); assert.throws(()=>process.kill(b.pid,0), e=>e.code==='ESRCH'); await assert.rejects(fetch(b.url));
});

test('external commands, Node eval/options and linked entrypoints are rejected before execution', async t => {
  const cwd=fixture(t), m=api.createPreviewManager(); t.after(()=>m.close());
  for (const args of [['-e','setInterval(()=>{},1000)'],['--require','outside.cjs','server.cjs'],[path.join(cwd,'..','outside.cjs')]]) {
    await assert.rejects(m.start({key:'bad',cwd,command:process.execPath,args}), /entry|入口|path|路径|option/i);
  }
  await assert.rejects(m.start({key:'bad',cwd,command:process.platform==='win32' ? 'C:/Windows/System32/cmd.exe' : '/bin/sh',args:[]}), /command|程序|工作区|outside/i);
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'agis-outside-')); t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  fs.writeFileSync(path.join(outside,'server.cjs'),'process.exit(0)');
  fs.symlinkSync(outside,path.join(cwd,'linked'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(m.start({key:'bad',cwd,command:process.execPath,args:['linked/server.cjs']}),/link|链接/i);
  await assert.rejects(m.start({key:'bad',cwd,command:process.execPath,args:['server.cjs'],env:{NODE_OPTIONS:'--require outside.cjs'}}),/env|NODE_OPTIONS/i);
});

test('early exit, missing HTTP readiness and cancellation never leave running processes', async t => {
  const cwd=fixture(t),m=api.createPreviewManager(); t.after(()=>m.close());
  fs.writeFileSync(path.join(cwd,'exit.cjs'),'process.exit(3)');
  await assert.rejects(m.start({key:'exit',cwd,command:process.execPath,args:['exit.cjs']}), /exit|退出|ready|就绪/i);
  fs.writeFileSync(path.join(cwd,'idle.cjs'),'setInterval(()=>{},1000)');
  await assert.rejects(m.start({key:'idle',cwd,command:process.execPath,args:['idle.cjs']}), /ready|就绪|timeout/i);
  const idle=m.list().find(p=>p.key==='idle'); assert.equal(idle.status,'failed'); assert.throws(()=>process.kill(idle.pid,0),e=>e.code==='ESRCH');
  const pending=m.start({key:'cancel',cwd,command:process.execPath,args:['idle.cjs']});
  const rejection=assert.rejects(pending,/stop|cancel|停止|关闭/i);
  await m.close(); await rejection;
  assert.equal(m.list().some(p=>['starting','running'].includes(p.status)),false);
});
