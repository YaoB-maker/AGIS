import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { spawnManaged, runManaged } from '../src/process.mjs';
import { runClaude } from '../src/adapters/claude.mjs';
import { runCodex } from '../src/adapters/codex.mjs';
import { runQoder } from '../src/adapters/qoder.mjs';
import { runDsh } from '../src/adapters/dsh.mjs';
import { runMagpie } from '../src/adapters/magpie.mjs';
import { runMock } from '../src/adapters/mock.mjs';
import {withAgentBudget} from '../src/agent-budget.mjs';

test('host process records carry the same confirmed tree shutdown as the managed receipt',async()=>{
  const records=[];
  const result=await withAgentBudget({invoke:(_meta,work)=>work(),onProcess:info=>records.push(info)},()=>runManaged(process.execPath,['-e','setInterval(()=>{},1000)'],{timeoutMs:200}));
  assert.equal(result.raw.treeExitConfirmed,true);
  assert.equal(records.find(r=>r.closed)?.treeExitConfirmed,true);
  records.length=0;
  const normal=await withAgentBudget({invoke:(_meta,work)=>work(),onProcess:info=>records.push(info)},()=>runManaged(process.execPath,['-e','process.exit(0)']));
  assert.equal(normal.raw.treeExitConfirmed,false);
  assert.equal(records.find(r=>r.closed)?.treeExitConfirmed,false);
});

test('managed spawn keeps ChildProcess streams and waits for actual tree shutdown',async()=>{
  const c=new AbortController();
  const script=`const {spawn}=require('node:child_process');const sub=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});console.log(sub.pid);setInterval(()=>{},1000);`;
  const child=spawnManaged(process.execPath,['-e',script],{signal:c.signal,stdio:['pipe','pipe','pipe']});
  assert.equal(typeof child.stdin.end,'function');
  const [chunk]=await once(child.stdout,'data');const pid=Number(String(chunk).trim());
  let closed=false;child.once('close',()=>{closed=true;});
  c.abort();const end=await child.managedClose;
  assert.equal(closed,true);assert.equal(end.cancelled,true);assert.equal(end.stopError,null);
  assert.throws(()=>process.kill(pid,0),e=>e.code==='ESRCH');
});
test('timeout preserves stdout and waits for close',async()=>{
  const r=await runManaged(process.execPath,['-e',`console.log('partial evidence');setInterval(()=>{},1000)`],{timeoutMs:1000});
  assert.equal(r.ok,false);assert.equal(r.timedOut,true);assert.match(r.text,/partial evidence/);
});
test('spawn overload passes options and does not close stdin automatically',async()=>{
  const child=spawnManaged(process.execPath,{stdio:['pipe','pipe','pipe']});
  let stdout='';child.stdout.on('data',d=>{stdout+=d;});
  child.stdin.end("console.log('stdin semantics')");
  const end=await child.managedClose;
  assert.equal(end.code,0);assert.match(stdout,/stdin semantics/);
});
test('failed spawn resolves only after close, with startup error',async()=>{
  const child=spawnManaged('agis-does-not-exist-7f321',[],{});let closed=false;
  child.on('close',()=>{closed=true;});
  const end=await child.managedClose;
  assert.equal(closed,true);assert.ok(end.error);
});
test('Codex excludes implicit temp roots from its Windows workspace sandbox',async()=>{
  let invocation;
  const result=await runCodex({
    prompt:'fixture',cwd:process.cwd(),bin:'codex-fixture',
    run:async(bin,args,options)=>{
      invocation={bin,args,options};
      return {ok:true,text:'codex\n{"status":"ok"}\ntokens used\n1'};
    },
  });
  assert.equal(result.ok,true);
  assert.equal(invocation.bin,'codex-fixture');
  assert.ok(invocation.args.includes('sandbox_workspace_write.exclude_tmpdir_env_var=true'));
  assert.ok(invocation.args.includes('sandbox_workspace_write.exclude_slash_tmp=true'));
});
test('nonzero exit cannot be hidden by successful JSON text',async()=>{
  const r=await runManaged(process.execPath,['-e',`console.log('{"status":"ok"}');process.exitCode=7`]);
  assert.equal(r.ok,false);assert.match(r.text,/"status":"ok"/);assert.equal(r.raw.exitCode,7);
});
for(const [name,run] of Object.entries({claude:runClaude,codex:runCodex,qoder:runQoder,dsh:runDsh,magpie:runMagpie,mock:runMock})) {
  test(`${name} handles pre-aborted signal without executing`,async()=>{
    const r=await run({prompt:'test',task:{id:'t1',title:'test',allowedPaths:[]},signal:AbortSignal.abort(),bin:'must-not-start'});
    assert.equal(r.ok,false);assert.equal(r.cancelled,true);
  });
}
