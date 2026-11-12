import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createNativeHermesAgent,respondNative} from '../src/native-hermes.mjs';
import {createJobs} from '../src/jobs.mjs';
import {selectWorkspace} from '../src/chat-workspace.mjs';

function fixture(t,handler){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-'));t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const events=[],commands=[];let child;
  const agent=createNativeHermesAgent({cwd,invocation:()=>({python:'native-python',script:'bridge.py'}),spawnProcess:(bin,args,options)=>{
    assert.equal(bin,'native-python');assert.deepEqual(args,['-I','-X','utf8','bridge.py']);
    child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.kill=()=>child.emit('close',1);
    let buffer='';child.stdin.on('data',chunk=>{buffer+=chunk;let pos;while((pos=buffer.indexOf('\n'))>=0){const c=JSON.parse(buffer.slice(0,pos));buffer=buffer.slice(pos+1);commands.push(c);queueMicrotask(()=>handler(c,send,close));}});
    return child;
  }});
  const send=value=>child.stdout.write(JSON.stringify(value)+'\n');
  const close=()=>child.emit('close',0);
  return {cwd,agent,events,commands,send,close,emit:e=>events.push(e)};
}

test('原生审批公开事件只保留允许字段并脱敏，不泄漏原始命令参数',async t=>{
  const f=fixture(t,(c,send,close)=>{if(c.message){
    send({type:'native_request',promptId:'p-safe',executionGeneration:1,kind:'approval',text:'run --api_key=synthetic-private-value',choices:['allow','deny'],debug:'Bearer synthetic-private-value'});
    send({type:'result',ok:true,text:'done',outcome:'completed'});close();
  }});
  await f.agent.handle('test safe public approval',f.emit,{jobId:'public-safe'});
  const question=f.events.find(e=>e.type==='native_request');
  assert.equal(question.debug,undefined);assert.doesNotMatch(JSON.stringify(question),/synthetic-private-value/);
  assert.deepEqual(question.choices,['allow','deny']);
});
test('原生会话公开字段也脱敏且不转发未知调试字段',async t=>{
  const f=fixture(t,(c,send,close)=>{if(c.message){
    send({type:'native_session',sessionId:'native-safe',cwd:f.cwd,model:'model api_key=synthetic-model-key',debug:'Bearer synthetic-debug-key'});
    send({type:'result',ok:true,text:'done',outcome:'completed'});close();
  }});
  await f.agent.handle('test safe native session metadata',f.emit,{jobId:'metadata-safe'});
  const session=f.events.find(e=>e.type==='native_session');
  assert.equal(session.debug,undefined);assert.doesNotMatch(JSON.stringify(session),/synthetic-model-key|synthetic-debug-key/);
});

test('原生入口仅传用户请求和持久标识，不覆盖 Hermes 模型工具权限或注入旧主控提示',async t=>{
  const f=fixture(t,(c,send,close)=>{if(c.message){assert.equal(c.message,'读取中文路径');assert.ok(!('model' in c));assert.ok(!('toolsets' in c));assert.ok(!('yolo' in c));send({type:'native_session',sessionId:'native-1',cwd:f.cwd,model:'user-model'});send({type:'native_delta',text:'正在读取'});send({type:'result',ok:true,text:'读取完成',outcome:'completed'});close();}});
  await f.agent.handle('读取中文路径',f.emit,{jobId:'one',requestId:'stable'});
  assert.equal(f.commands[0].input_id,'stable');assert.ok(f.events.some(e=>e.type==='reply'&&e.text==='读取完成'));
  assert.ok(f.events.some(e=>e.type==='native_delta'));
});

test('澄清回应限定当前工作和有效问题，等待原生回应回执',async t=>{
  const f=fixture(t,(c,send,close)=>{
    if(c.message)send({type:'native_request',promptId:'p1',executionGeneration:1,kind:'clarify',text:'选择目录',choices:[]});
    if(c.type==='respond'){send({type:'response_ack',requestId:c.request_id,ok:true});send({type:'native_settled',promptId:'p1',executionGeneration:1});send({type:'result',ok:true,text:'继续',outcome:'completed'});close();}
  });
  const work=f.agent.handle('开始',f.emit,{jobId:'clarify'});
  await new Promise(r=>setTimeout(r,0));
  await assert.rejects(respondNative('other','p1','x'),/已结束/);
  await assert.rejects(respondNative('clarify','wrong','x'),/无效/);
  assert.ok(f.events.some(e=>e.type==='phase'&&e.needsUser));
  assert.deepEqual(await respondNative('clarify',f.events.find(e=>e.type==='native_request').promptId,'D:\\目标'),{ok:true});await work;
});

test('停止只发送控制消息，等原生终态后完成取消',async t=>{
  const controller=new AbortController();
  const f=fixture(t,(c,send,close)=>{if(c.type==='stop'){send({type:'result',ok:false,outcome:'interrupted'});close();}});
  const work=f.agent.handle('等待',f.emit,{jobId:'cancel',signal:controller.signal});
  controller.abort(new Error('用户停止'));
  await assert.rejects(work,/用户停止/);
  assert.equal(f.commands.filter(c=>c.type==='stop').length,1);
  assert.ok(!f.events.some(e=>e.type==='reply'));
});

test('连接丢失不自动重发、也不把文本或中间事件认作完成',async t=>{
  let count=0;const f=fixture(t,(c,send,close)=>{if(c.message){count++;send({type:'native_delta',text:'快完成了'});close();}});
  await assert.rejects(f.agent.handle('执行',f.emit,{jobId:'lost'}),e=>e.executionUnknown===true&&/结果未知/.test(e.message));assert.equal(count,1);
});

test('权限回应仅允许 Hermes 原请求提供的选项，不扩大权限',async t=>{
  const f=fixture(t,(c,send,close)=>{
    if(c.message)send({type:'native_request',promptId:'permit',executionGeneration:1,kind:'approval',text:'只读工具',choices:['once','deny']});
    if(c.type==='respond'){assert.equal(c.answer,'once');send({type:'response_ack',requestId:c.request_id,ok:true});send({type:'result',ok:true,text:'通过',outcome:'completed'});close();}
  });
  const work=f.agent.handle('检查',f.emit,{jobId:'approval'});await new Promise(r=>setTimeout(r,0));
  await assert.rejects(respondNative('approval',f.events.find(e=>e.type==='native_request').promptId,'always'),/选择无效/);
  await respondNative('approval',f.events.find(e=>e.type==='native_request').promptId,'once');await work;
});

test('停止未确认时工作记录为中断并要求核查，不冒称已经停止',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-native-uncertain-'));
  const jobs=createJobs({cwd,createAgent:()=>({handle:async(_message,_emit,{signal})=>{
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    throw Object.assign(new Error('未知停止状态'),{stopUnconfirmed:true});
  }})});
  t.after(async()=>{await jobs.close();fs.rmSync(cwd,{recursive:true,force:true});});
  const job=jobs.submit({message:'仅验证停止',requestId:'uncertain'});await new Promise(r=>setTimeout(r,0));
  const result=await jobs.stop(job.id);
  assert.equal(result.status,'interrupted');assert.equal(result.reason,'native_stop_unconfirmed');
  assert.ok(result.events.some(e=>e.type==='phase'&&e.phase==='interrupted'&&e.needsUser));
});

test('不同工作区使用不同原生会话绑定，目录以独立字段传给原生端',async t=>{
  const f=fixture(t,(c,send,close)=>{if(c.message){send({type:'result',ok:true,text:'ok',outcome:'completed'});close();}});
  const a=path.join(f.cwd,'目录 A'),b=path.join(f.cwd,'目录 B');fs.mkdirSync(a);fs.mkdirSync(b);
  selectWorkspace(f.cwd,a);await f.agent.handle('A',f.emit,{requestId:'A'});
  selectWorkspace(f.cwd,b);await f.agent.handle('B',f.emit,{requestId:'B'});
  const requests=f.commands.filter(c=>c.message);
  assert.equal(requests[0].workspace_path,fs.realpathSync.native(a));assert.equal(requests[1].workspace_path,fs.realpathSync.native(b));
  assert.notEqual(requests[0].binding_file,requests[1].binding_file);
  assert.deepEqual(fs.readdirSync(a),[]);assert.deepEqual(fs.readdirSync(b),[]);
});

test('同代次问题事件幂等且公开标识不暴露原生标识或generation',async t=>{
 const f=fixture(t,(c,send)=>{if(c.message){const event={type:'native_request',promptId:'raw-prompt',executionGeneration:101,kind:'clarify',text:'选择目录',choices:[]};send(event);send(event);}});
 const work=f.agent.handle('fixture',f.emit,{jobId:'deduplicated'});
 try{await new Promise(r=>setTimeout(r,0));const questions=f.events.filter(e=>e.type==='native_request');assert.equal(questions.length,1);assert.notEqual(questions[0].promptId,'raw-prompt');assert.equal(questions[0].executionGeneration,undefined);}
 finally{f.send({type:'result',ok:true,text:'fixture',outcome:'completed'});f.close();await work;}
});

test('复用原生promptId的新代次拒绝旧回应，旧settled不能清新问题',async t=>{
 const f=fixture(t,(c,send)=>{if(c.message)send({type:'native_request',promptId:'reused',executionGeneration:10,kind:'approval',text:'旧请求',choices:['once','deny']});if(c.type==='respond')send({type:'response_ack',requestId:c.request_id,ok:true});});
 const work=f.agent.handle('fixture',f.emit,{jobId:'generation-bound'});
 try{
  await new Promise(r=>setTimeout(r,0));const old=f.events.find(e=>e.type==='native_request').promptId;
  f.send({type:'native_request',promptId:'reused',executionGeneration:11,kind:'approval',text:'新请求',choices:['once','deny']});
  const current=f.events.filter(e=>e.type==='native_request').at(-1).promptId;assert.notEqual(old,current);
  await assert.rejects(respondNative('generation-bound',old,'once'),/无效/);
  f.send({type:'native_settled',promptId:'reused',executionGeneration:10});
  assert.deepEqual(f.events.filter(e=>e.type==='native_settled').map(e=>e.promptId),[old]);
  await respondNative('generation-bound',current,'once');const response=f.commands.find(c=>c.type==='respond');assert.equal(response.prompt_id,'reused');assert.equal(response.execution_generation,11);
  f.send({type:'native_settled',promptId:'reused',executionGeneration:11});f.send({type:'native_settled',promptId:'reused',executionGeneration:11});
  assert.deepEqual(f.events.filter(e=>e.type==='native_settled').map(e=>e.promptId),[old,current]);
  f.send({type:'native_request',promptId:'reused',executionGeneration:11,kind:'approval',text:'重复新请求',choices:['once','deny']});
  assert.equal(f.events.filter(e=>e.type==='native_request').length,2);
  await assert.rejects(respondNative('generation-bound',current,'once'),/无效/);
 }finally{f.send({type:'result',ok:true,text:'fixture',outcome:'completed'});f.close();await work;}
});

test('缺失execution generation的问题不能获得可回应的公开标识',async t=>{
 const f=fixture(t,(c,send,close)=>{if(c.message){send({type:'native_request',promptId:'unbound',kind:'clarify',text:'fixture',choices:[]});send({type:'result',ok:true,text:'fixture',outcome:'completed'});close();}});
 await f.agent.handle('fixture',f.emit,{jobId:'unbound'});assert.equal(f.events.some(e=>e.type==='native_request'),false);
});

test('首次乱序旧代次不能覆盖当前问题，先settled的代次不会复活',async t=>{
 const f=fixture(t,(c,send)=>{if(c.type==='respond')send({type:'response_ack',requestId:c.request_id,ok:true});});
 const work=f.agent.handle('fixture',f.emit,{jobId:'out-of-order'});
 try{
  const request=(generation)=>f.send({type:'native_request',promptId:'same',executionGeneration:generation,kind:'clarify',text:'fixture',choices:[]});
  request(2);const current=f.events.find(e=>e.type==='native_request').promptId;
  request(1);assert.equal(f.events.filter(e=>e.type==='native_request').length,1);
  f.send({type:'native_settled',promptId:'same',executionGeneration:1});await respondNative('out-of-order',current,'fixture');
  assert.equal(f.commands.find(c=>c.type==='respond').execution_generation,2);
  f.send({type:'native_settled',promptId:'same',executionGeneration:3});request(3);request(2);request(0);
  assert.equal(f.events.filter(e=>e.type==='native_request').length,1);await assert.rejects(respondNative('out-of-order',current,'fixture'),/无效/);
  request(4);assert.equal(f.events.filter(e=>e.type==='native_request').length,2);
  for(const generation of ['5','opaque',true,-1,Number.MAX_SAFE_INTEGER+1])request(generation);
  assert.equal(f.events.filter(e=>e.type==='native_request').length,2);
  f.send({type:'native_settled',promptId:'settled-first',executionGeneration:5});
  for(const generation of [4,5])f.send({type:'native_request',promptId:'settled-first',executionGeneration:generation,kind:'clarify',text:'fixture',choices:[]});
  assert.equal(f.events.filter(e=>e.type==='native_request').length,2);
 }finally{f.send({type:'result',ok:true,text:'fixture',outcome:'completed'});f.close();await work;}
});

test('主机会话回调取得真实cwd，公开路径仍脱敏',async t=>{
 const secret='synthetic-native-directory';const prior=process.env.AGIS_NATIVE_TEST_TOKEN;process.env.AGIS_NATIVE_TEST_TOKEN=secret;
 t.after(()=>{if(prior===undefined)delete process.env.AGIS_NATIVE_TEST_TOKEN;else process.env.AGIS_NATIVE_TEST_TOKEN=prior;});
 const f=fixture(t,(c,send,close)=>{if(c.message){send({type:'native_session',sessionId:'native',cwd:root});send({type:'result',ok:true,text:'fixture',outcome:'completed'});close();}});
 const root=path.join(f.cwd,secret);fs.mkdirSync(root);selectWorkspace(f.cwd,root);let session;
 await f.agent.handle('fixture',f.emit,{onNativeSession:value=>{session=value;}});
 assert.equal(session.cwd,fs.realpathSync.native(root));assert.doesNotMatch(f.events.find(e=>e.type==='native_session').cwd,/synthetic-native-directory/);
});

test('主机绑定回调失败会停止并保留executionUnknown',async t=>{
 const f=fixture(t,(c,send,close)=>{if(c.message){send({type:'native_session',sessionId:'native',cwd:f.cwd});send({type:'result',ok:true,text:'fixture',outcome:'completed'});close();}});
 await assert.rejects(f.agent.handle('fixture',f.emit,{onNativeSession:()=>{throw Error('binding save failed');}}),e=>e.executionUnknown===true&&/binding save failed/.test(e.message));
 assert.equal(f.commands.filter(c=>c.type==='stop').length,1);
});

test('native admission handshake installs the host capability before prompt submission and acknowledges authority',async t=>{
  const source={sessionId:'native-handshake',taskId:'native-handshake',sessionKey:'gui:native-handshake',workspaceRoot:'',profile:'default'};
  let proof;
  const f=fixture(t,(c,send,close)=>{
    if(c.message)send({type:'native_session',...source,cwd:f.cwd,model:'fixture'});
    if(c.type==='native_session_ready')send({type:'native_admission',...proof});
    if(c.type==='native_admission_ack'){send({type:'result',ok:true,text:'fixture',outcome:'completed'});close();}
  });
  source.workspaceRoot=f.cwd;
  proof={...source,admissionId:'admit-handshake',gatewayInstanceId:'gateway1',gatewayEpoch:1,executionGeneration:1,status:'started'};
  let prepared,admitted;
  await f.agent.handle('fixture',f.emit,{
    onNativeSession:value=>{prepared=value;return {admissionHandshake:true};},
    onNativeAdmission:value=>{admitted=value;},
    nativeBindingHandshake:true,
  });
  assert.equal(prepared.sessionId,'native-handshake');
  assert.equal(prepared.taskId,'native-handshake');
  assert.equal(admitted.admissionId,'admit-handshake');
  assert.deepEqual(f.commands.filter(command=>command.type).map(command=>command.type),['native_session_ready','native_admission_ack']);
});

test('原生会话cwd缺失或偏离选择目录时启动前拒绝',async t=>{
 const f=fixture(t,(c,send,close)=>{if(c.message){send({type:'native_session',sessionId:'native',cwd:f.cwd});send({type:'result',ok:true,text:'fixture',outcome:'completed'});close();}});
 const selected=path.join(f.cwd,'selected');fs.mkdirSync(selected);selectWorkspace(f.cwd,selected);
 await assert.rejects(f.agent.handle('fixture',f.emit),e=>e.executionUnknown===true&&/目录/.test(e.message));
 assert.equal(f.events.some(e=>e.type==='native_session'),false);
});

test('主机冻结工作区与排队后选择不一致时不启动原生进程',async t=>{
 const f=fixture(t,(c,send,close)=>{if(c.message){send({type:'result',ok:true,text:'fixture',outcome:'completed'});close();}});
 const first=path.join(f.cwd,'first'),next=path.join(f.cwd,'next');fs.mkdirSync(first);fs.mkdirSync(next);
 selectWorkspace(f.cwd,first);const frozen=fs.realpathSync.native(first);selectWorkspace(f.cwd,next);
 await assert.rejects(f.agent.handle('fixture',f.emit,{nativeWorkspacePath:frozen}),/目录/);
 await assert.rejects(f.agent.handle('fixture',f.emit,{nativeWorkspacePath:null}),/目录/);
 assert.equal(f.commands.length,0);
 await f.agent.handle('fixture',f.emit,{nativeWorkspacePath:fs.realpathSync.native(next)});
 assert.equal(f.commands[0].workspace_path,fs.realpathSync.native(next));
});
