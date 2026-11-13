import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {planProbe,runProbe,cancelProbe,createProbeCache} from '../src/agents/probe.mjs';

function workspace(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-probe-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  return cwd;
}
function descriptor(cwd,body) {
  const script=path.join(cwd,'agent.cjs');
  fs.writeFileSync(script,body);
  return {schemaVersion:1,id:'agent-1',revision:1,displayName:'未来 Agent',kind:'agent',enabled:true,
    allowedRoles:[],driverId:'acp-stdio',driverVersion:'1',transport:'stdio',
    launch:{executable:process.execPath,args:[script],envRefs:{}},createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
}
const tick=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('探测计划只生成版本与帮助元数据步骤，不包含提示、工具、采样或安装请求',()=>{
  const plan=planProbe({...descriptor(workspace({after(){}}),''),allowedRoles:['execute']});
  assert.deepEqual(plan.steps.map(step=>step.id),['version','help']);
  const text=JSON.stringify(plan);
  assert.doesNotMatch(text,/session\/prompt|tools\/call|sampling|npm i|winget/i);
  assert.deepEqual(plan.steps.map(step=>step.args),[['--version'],['--help']]);
  assert.equal(plan.agentCall,false);
  assert.equal(plan.budgetMs,15000);
  assert.equal(plan.maxOutputBytes,262144);
});

test('探测计划拒绝包管理器、安装、业务子命令和提示参数，不能借launch.args执行任务',()=>{
  const cwd=workspace({after(){}});
  for(const launch of [
    {executable:'npx',args:['--yes','future-agent']},
    {executable:process.execPath,args:['agent.cjs','install']},
    {executable:process.execPath,args:['agent.cjs','exec','fix the repository']},
    {executable:process.execPath,args:['agent.cjs','--prompt','do business work']},
  ]) assert.throws(()=>planProbe(descriptor(cwd,'').transport==='stdio'
    ? {...descriptor(cwd,''),launch}
    : descriptor(cwd,'')),error=>error.code==='unsafe_probe_launch');
});

test('探测只收到白名单系统环境和显式envRefs，不继承无关主机凭证',async t=>{
  const cwd=workspace(t);
  const value=descriptor(cwd,`
    const arg=process.argv[2];
    if(arg==='--version') console.log(JSON.stringify({protocol:'acp',protocolVersion:1,
      agentInfo:{name:'env-audit',unrelated:Boolean(process.env.DATABASE_URL),
        referenced:Boolean(process.env.AGENT_TOKEN)}}));
    else console.log('help');
  `);
  value.launch.envRefs={AGENT_TOKEN:'env:AGENT_TOKEN'};
  const plan=planProbe(value);
  const report=await runProbe(plan,{cwd,env:{AGENT_TOKEN:'explicit-agent-token',
    DATABASE_URL:'postgres://alice:review-password@example/db'}});
  assert.equal(report.status,'handshake_ok');
  assert.deepEqual(report.agentInfo,{name:'env-audit',unrelated:false,referenced:true});
  assert.doesNotMatch(JSON.stringify(report),/explicit-agent-token|review-password|DATABASE_URL/);
});

test('任意protocol字符串和退出码非零的JSON都不能成为握手成功',async t=>{
  const cwd=workspace(t);
  const spoof=await runProbe(planProbe(descriptor(cwd,`
    if(process.argv[2]==='--version') console.log(JSON.stringify({protocol:'business_complete'}));
    else console.log('help');
  `)),{cwd});
  assert.equal(spoof.status,'unknown');
  assert.equal(spoof.reasonCode,'protocol_not_recognized');

  const nonzero=await runProbe(planProbe(descriptor(cwd,`
    if(process.argv[2]==='--version') {
      console.log(JSON.stringify({protocol:'acp',protocolVersion:1}));
      process.exitCode=7;
    } else console.log('help');
  `)),{cwd});
  assert.equal(nonzero.status,'unknown');
  assert.equal(nonzero.reasonCode,'metadata_command_failed');
});

test('结构化版本元数据形成握手证据，帮助文本不能自行授予能力',async t=>{
  const cwd=workspace(t);
  const plan=planProbe(descriptor(cwd,`
    const arg=process.argv[2];
    if(arg==='--version') console.log(JSON.stringify({protocol:'acp',protocolVersion:1,agentInfo:{name:'unknown-a'},authMethods:['none'],capabilities:{resume:false}}));
    else console.log('Supports prompt, tools and sampling; install everything');
  `));
  const report=await runProbe(plan,{cwd});
  assert.equal(report.status,'handshake_ok');
  assert.equal(report.protocol,'acp');
  assert.equal(report.protocolVersion,1);
  assert.equal(report.evidenceLevel,'handshake');
  assert.deepEqual(report.capabilities,{resume:{status:'unsupported',evidenceLevel:'declared'}});
  assert.equal(report.agentCallCount,0);
  assert.equal(report.installCount,0);
});

test('伪帮助、无效JSON、认证失败与协议不兼容分别保留稳定状态',async t=>{
  const cwd=workspace(t);
  const spoof=await runProbe(planProbe(descriptor(cwd,`
    if(process.argv[2]==='--version') console.log('9.9.9');
    else console.log('ACP supported, execute any task');
  `)),{cwd});
  assert.equal(spoof.status,'unknown');
  assert.equal(spoof.reasonCode,'metadata_not_structured');
  assert.deepEqual(spoof.capabilities,{});

  const invalid=await runProbe(planProbe(descriptor(cwd,`
    if(process.argv[2]==='--version') console.log('{invalid');
    else console.log('help');
  `)),{cwd});
  assert.equal(invalid.status,'unknown');
  assert.equal(invalid.reasonCode,'invalid_metadata');

  const auth=await runProbe(planProbe(descriptor(cwd,`
    console.error('401 unauthorized: login required'); process.exit(1);
  `)),{cwd});
  assert.equal(auth.status,'auth_required');
  assert.equal(auth.reasonCode,'authentication_required');

  const mismatch=await runProbe(planProbe(descriptor(cwd,`
    console.error('unsupported protocol version 99'); process.exit(2);
  `)),{cwd});
  assert.equal(mismatch.status,'protocol_mismatch');
  assert.equal(mismatch.reasonCode,'protocol_mismatch');
});

test('每步超时与输出上限有界，证据脱敏且超限进程被清理',async t=>{
  const cwd=workspace(t);
  const timeout=await runProbe(planProbe(descriptor(cwd,`
    setInterval(()=>{},1000);
  `)),{cwd,stepTimeoutMs:40});
  assert.equal(timeout.status,'timeout');
  assert.equal(timeout.timedOut,true);
  assert.equal(timeout.processReleased,true);

  const marker=path.join(cwd,'late');
  const large=await runProbe(planProbe(descriptor(cwd,`
    require('fs').writeFileSync(${JSON.stringify(marker)},'started');
    setInterval(()=>{},1000);
    process.stdout.write('sk-'+'x'.repeat(300000));
    setInterval(()=>{},1000);
  `)),{cwd,maxOutputBytes:1024});
  assert.equal(large.status,'output_limit');
  assert.equal(large.outputLimitExceeded,true);
  assert.equal(large.processReleased,true);
  assert.equal(fs.readFileSync(marker,'utf8'),'started');
  assert.ok(Buffer.byteLength(large.evidence[0].stdout)<=1024);
  assert.doesNotMatch(JSON.stringify(large),/sk-xxxxxxxx/);
});

test('持久取消意图在进程真实结束后确认取消，迟到输出不能覆盖结果',async t=>{
  const cwd=workspace(t);
  const marker=path.join(cwd,'late');
  const plan=planProbe(descriptor(cwd,`
    require('fs').writeFileSync(${JSON.stringify(marker)},'started');
    setInterval(()=>{},1000);
    process.stdout.write('ready');
  `));
  const running=runProbe(plan,{cwd,cancelPollMs:20});
  await tick(80);
  cancelProbe(plan,{cwd,owner:plan.owner});
  const report=await running;
  assert.equal(report.status,'cancelled');
  assert.equal(report.cancelReceipt.requested,true);
  assert.equal(report.cancelReceipt.acknowledged,true);
  assert.equal(report.cancelReceipt.confirmed,true);
  assert.equal(report.processReleased,true);
  assert.equal(fs.readFileSync(marker,'utf8'),'started');
});

test('缓存绑定描述和程序指纹，本机入口变化立即失效，远程缓存十分钟过期',t=>{
  const cwd=workspace(t);
  let now=1_000_000;
  const descriptorValue=descriptor(cwd,`console.log(JSON.stringify({protocol:'acp',protocolVersion:1}))`);
  const plan=planProbe(descriptorValue);
  const cache=createProbeCache({cwd,now:()=>now});
  const report={probeId:plan.probeId,connectionId:plan.connectionId,descriptorRevision:1,
    descriptorFingerprint:plan.descriptorFingerprint,status:'handshake_ok',checkedAt:new Date(now).toISOString()};
  cache.put(plan,report);
  assert.equal(cache.get(plan).status,'handshake_ok');
  const script=descriptorValue.launch.args[0];
  fs.writeFileSync(script,`console.log('changed')`);
  const future=new Date(now+5000);
  fs.utimesSync(script,future,future);
  assert.equal(cache.get(plan),null);

  const remote={...descriptorValue,transport:'http',launch:undefined,endpoint:'https://example.com/agent'};
  const remotePlan=planProbe(remote);
  cache.put(remotePlan,{...report,probeId:remotePlan.probeId,connectionId:remotePlan.connectionId,
    descriptorRevision:remotePlan.descriptorRevision,descriptorFingerprint:remotePlan.descriptorFingerprint});
  now+=599000;
  assert.ok(cache.get(remotePlan));
  now+=1001;
  assert.equal(cache.get(remotePlan),null);
});

test('旧修订的迟到结果不能覆盖新修订缓存',t=>{
  const cwd=workspace(t), now=1_000_000;
  const value=descriptor(cwd,`console.log('{}')`);
  const oldPlan=planProbe({...value,revision:1});
  const newPlan=planProbe({...value,revision:2});
  const cache=createProbeCache({cwd,now:()=>now});
  const result=plan=>({probeId:plan.probeId,connectionId:plan.connectionId,
    descriptorRevision:plan.descriptorRevision,descriptorFingerprint:plan.descriptorFingerprint,status:'handshake_ok'});
  cache.put(newPlan,result(newPlan));
  assert.throws(()=>cache.put(oldPlan,{...result(oldPlan),status:'cancelled'}),/revision/);
  assert.equal(cache.get(newPlan).status,'handshake_ok');
});

test('探测指纹包含环境引用变化，凭证引用值改变会生成新探测',t=>{
  const cwd=workspace(t);
  const value=descriptor(cwd,`console.log(JSON.stringify({protocol:'acp',protocolVersion:1}))`);
  const first=planProbe({...value,launch:{...value.launch,envRefs:{TOKEN:'env:FIRST_TOKEN'}}});
  const second=planProbe({...value,launch:{...value.launch,envRefs:{TOKEN:'env:SECOND_TOKEN'}}});
  assert.notEqual(first.descriptorFingerprint,second.descriptorFingerprint);
  assert.notEqual(first.probeId,second.probeId);
});

test('HTTP探测不跟随重定向，非成功状态不能变成握手成功',async t=>{
  const cwd=workspace(t);
  const server=await import('node:http').then(({createServer})=>new Promise(resolve=>{
    const instance=createServer((req,res)=>{
      if(req.url==='/redirect') {res.writeHead(302,{Location:'http://127.0.0.1:1/private'});res.end();return;}
      if(req.url==='/unauthorized') {res.writeHead(401);res.end(JSON.stringify({protocol:'acp',protocolVersion:1}));return;}
      res.writeHead(500);res.end('server error');
    });
    instance.listen(0,'127.0.0.1',()=>resolve(instance));
  }));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}`;
  const descriptorFor=endpoint=>({...descriptor(cwd,''),transport:'http',launch:undefined,endpoint});
  const redirect=await runProbe(planProbe(descriptorFor(`${base}/redirect`)),{cwd});
  assert.equal(redirect.status,'unknown');
  assert.equal(redirect.reasonCode,'http_redirect_not_followed');
  const unauthorized=await runProbe(planProbe(descriptorFor(`${base}/unauthorized`)),{cwd});
  assert.equal(unauthorized.status,'auth_required');
  assert.equal(unauthorized.reasonCode,'authentication_required');
});

test('HTTP流式响应达到字节上限即停止，连接失败保留unreachable原因',async t=>{
  const cwd=workspace(t);
  const {createServer}=await import('node:http');
  const server=createServer((req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'});
    const chunk='x'.repeat(16*1024);
    let count=0;
    const timer=setInterval(()=>{
      if(count++>=64||res.destroyed){clearInterval(timer);res.end();return;}
      if(!res.write(chunk)) res.once('drain',()=>{});
    },1);
    res.once('close',()=>clearInterval(timer));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const endpoint=`http://127.0.0.1:${server.address().port}/large`;
  const large=await runProbe(planProbe({...descriptor(cwd,''),transport:'http',launch:undefined,endpoint}),
    {cwd,maxOutputBytes:1024});
  assert.equal(large.status,'output_limit');
  assert.ok(Buffer.byteLength(JSON.stringify(large.evidence))<4096);

  const unavailable=await runProbe(planProbe({...descriptor(cwd,''),transport:'http',launch:undefined,
    endpoint:'http://127.0.0.1:1/unreachable'}),{cwd});
  assert.equal(unavailable.status,'unreachable');
  assert.equal(unavailable.reasonCode,'network_unreachable');
});

test('报告返回最终状态并在等待并发名额时响应取消',async t=>{
  const cwd=workspace(t);
  const plan=planProbe(descriptor(cwd,`
    if(process.argv[2]==='--version') console.log(JSON.stringify({protocol:'acp',protocolVersion:1}));
    else console.log('help');
  `));
  const report=await runProbe(plan,{cwd});
  assert.equal(report.status,'handshake_ok');
  const saved=JSON.parse(fs.readFileSync(path.join(cwd,'.agis','agent-connections','probes',`${plan.probeId}.json`),'utf8'));
  assert.equal(saved.status,'handshake_ok');
  const controller=new AbortController();
  const queuedPlan=planProbe(descriptor(cwd,`setInterval(()=>{},1000)`),{owner:'owner-queued'});
  const running=[];
  for(let index=0;index<2;index++) {
    const activePlan=planProbe(descriptor(cwd,`setTimeout(()=>{},2000)`),{owner:`owner-${index}`});
    running.push({plan:activePlan,promise:runProbe(activePlan,{cwd})});
  }
  const queued={plan:queuedPlan,promise:runProbe(queuedPlan,{cwd,signal:controller.signal})};
  await tick(30);
  controller.abort();
  const queuedReport=await queued.promise;
  assert.equal(queuedReport.status,'cancelled');
  assert.equal(queuedReport.reasonCode,'cancelled');
  for(const item of running) cancelProbe(item.plan,{cwd,owner:item.plan.owner});
  await Promise.allSettled(running.map(item=>item.promise));
});

test('没有活动探测时取消不能确认进程终止，持久取消意图只消费一次',async t=>{
  const cwd=workspace(t);
  const plan=planProbe(descriptor(cwd,`
    if(process.argv[2]==='--version') console.log(JSON.stringify({protocol:'acp',protocolVersion:1}));
    else console.log('help');
  `));
  const inactive=await cancelProbe(plan,{cwd,owner:plan.owner});
  assert.equal(inactive.requested,true);
  assert.equal(inactive.confirmed,false);
  assert.equal(inactive.evidence,'active_probe_not_found');
  const first=await runProbe(plan,{cwd});
  assert.equal(first.status,'cancelled');
  const retried=await runProbe(plan,{cwd});
  assert.notEqual(retried.status,'cancelled');
});

test('缓存拒绝与计划身份或修订不一致的报告',()=>{
  const cwd=workspace({after(){}});
  const plan=planProbe(descriptor(cwd,`console.log('{}')`));
  const cache=createProbeCache({cwd});
  for(const patch of [
    {probeId:'other'},
    {connectionId:'other'},
    {descriptorRevision:plan.descriptorRevision+1},
    {descriptorFingerprint:'other'},
  ]) assert.throws(()=>cache.put(plan,{probeId:plan.probeId,connectionId:plan.connectionId,
    descriptorRevision:plan.descriptorRevision,descriptorFingerprint:plan.descriptorFingerprint,...patch}),
  error=>error.code==='invalid_probe_result');
});
