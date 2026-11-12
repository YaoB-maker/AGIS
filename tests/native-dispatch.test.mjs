import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runNativeDispatch} from '../src/adapters/native-dispatch.mjs';
import {runManaged} from '../src/process.mjs';
import {renderTaskPrompt,renderVerificationPrompt} from '../src/contract.mjs';

const task={id:'t1',adapterId:'codex',role:'execute',title:'fixture',goal:'Implement explicitly approved fixture only',cwd:process.cwd(),budgetMs:2000,allowedPaths:['src'],acceptance:['fixture check']};
const identity={adapterId:'codex',identityVerified:true,source:'host_bound_native',observationId:'native-observation',modelId:'host-model',providerId:'host-provider',accountId:'host-account'};
const makeAdapter=(id,run)=>({id,roleCapabilities:['execute','verify'],nativeDispatch:{supported:true},run});
test('strict unknown identity blocks before any native invocation',async()=>{
  let calls=0;const result=await runNativeDispatch({task,authorization:{verificationPolicy:'identity'},adapters:[makeAdapter('codex',async()=>{calls++;})]});
  assert.equal(calls,0);assert.equal(result.ok,false);assert.equal(result.reason,'identity_unverified');assert.equal(result.invocation.startedAt,null);
});
test('host identity is frozen before calling the explicitly selected adapter without model overrides',async()=>{
  let options;
  const result=await runNativeDispatch({task,authorization:{verificationPolicy:'identity'},resolveIdentity:(_,ctx)=>({...identity,invocationId:ctx.invocationId}),adapters:[makeAdapter('codex',async input=>{options=input;return {ok:true,text:'fixture',raw:{exitCode:0,pid:123,processExited:true,treeExitConfirmed:true}};})]});
  assert.equal(result.ok,true);assert.equal(options.cwd,task.cwd);assert.equal(options.model,undefined);assert.equal(options.provider,undefined);
  assert.equal(result.invocation.mode,'new_native_call');assert.equal(result.invocation.identity.modelId,'host-model');assert.equal(result.invocation.pid,123);
});
test('model-reported identity cannot satisfy strict preflight and mismatched adapter proof is rejected',async()=>{
  let calls=0;const adapters=[makeAdapter('codex',async()=>{calls++;return {ok:true,identityVerified:true};})];
  for(const proof of [{...identity,source:'model_report'},{...identity,adapterId:'claude'},{...identity,observationId:null}]){
    const r=await runNativeDispatch({task,authorization:{verificationPolicy:'identity'},resolveIdentity:()=>proof,adapters});
    assert.equal(r.reason,'identity_unverified');
  }
  assert.equal(calls,0);
});
test('explicit session policy permits unknown identity without claiming identity or acceptance',async()=>{
  const r=await runNativeDispatch({task,authorization:{verificationPolicy:'session'},adapters:[makeAdapter('codex',async()=>({ok:true,text:'fixture',raw:{response:{session_id:'native-123'}}}))]});
  assert.equal(r.ok,true);assert.equal(r.invocation.identity.identityVerified,false);assert.equal(r.invocation.nativeSessionId,'native-123');
  assert.equal(r.invocation.verificationStatus,'not_verified');
});
test('Claude dispatch inherits CLI permissions instead of adding bypassPermissions',async()=>{
  let options;
  await runNativeDispatch({task:{...task,adapterId:'claude'},authorization:{verificationPolicy:'session'},adapters:[makeAdapter('claude',async value=>{options=value;return {ok:true,text:'fixture'};})]});
  assert.equal(options.permissionMode,null);assert.equal(options.model,undefined);
});
test('unsupported adapters never fall back and native throw stays execution unknown',async()=>{
  let calls=0;const adapters=[makeAdapter('codex',async()=>{calls++;throw Error('lost handle');})];
  assert.equal((await runNativeDispatch({task:{...task,adapterId:'other'},authorization:{verificationPolicy:'session'},adapters})).reason,'unsupported_adapter');
  const result=await runNativeDispatch({task,authorization:{verificationPolicy:'session'},adapters});
  assert.equal(calls,1);assert.equal(result.interrupted,true);assert.equal(result.invocation.outcome,'execution_unknown');
});
test('real local process has pid and confirmed exit evidence without model calls',async()=>{
  const r=await runNativeDispatch({task,authorization:{verificationPolicy:'session'},adapters:[makeAdapter('codex',options=>runManaged(process.execPath,['-e',"process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('fixture'));"],{agentCall:false,cwd:options.cwd,signal:options.signal,timeoutMs:options.timeoutMs,input:options.prompt,stdio:['pipe','pipe','pipe']}))]});
  assert.equal(r.ok,true);assert.ok(Number.isInteger(r.invocation.pid));assert.equal(r.invocation.processExited,true);
  assert.equal(r.invocation.treeExitConfirmed,false,'ordinary parent exit is not evidence the entire tree stopped');
});
test('task snapshot cannot change while host identity resolution is pending',async()=>{
  let resolve;
  const pending=new Promise(r=>resolve=r),mutable={...task};let prompt;
  const result=runNativeDispatch({task:mutable,authorization:{verificationPolicy:'session'},resolveIdentity:()=>pending,adapters:[makeAdapter('codex',async options=>{prompt=options.prompt;return {ok:true,text:'fixture'};})]});
  mutable.goal='Mutated after the invocation was admitted';
  resolve(null);await result;assert.ok(prompt.includes(task.goal));assert.ok(!prompt.includes(mutable.goal));
});

test('verification role receives a read-only verdict contract instead of the execute worker contract',async()=>{
  let prompt;
  const verify={...task,id:'v1',role:'verify',sourceTaskIds:['t1']};
  const result=await runNativeDispatch({
    task:verify,
    authorization:{verificationPolicy:'session'},
    adapters:[makeAdapter('codex',async options=>{
      prompt=options.prompt;
      return {ok:true,text:'{"status":"ok","verdict":"pass","reason":"verified"}',raw:{processExited:true}};
    })],
  });
  assert.equal(result.ok,true);
  assert.match(prompt,/独立验收员/);
  assert.match(prompt,/"verdict":"pass"/);
  assert.match(prompt,/只读/);
  assert.doesNotMatch(prompt,/你是一个执行者/);
});
test('cancel interrupts a stalled identity resolver before the native call starts',async()=>{
  let resolve,calls=0;const pending=new Promise(r=>resolve=r),controller=new AbortController();
  const work=runNativeDispatch({task,authorization:{verificationPolicy:'identity'},signal:controller.signal,resolveIdentity:()=>pending,adapters:[makeAdapter('codex',async()=>{calls++;return {ok:true};})]});
  controller.abort(new Error('user stopped'));
  const outcome=await Promise.race([work,new Promise(r=>setTimeout(()=>r('still waiting'),80))]);
  resolve(null);await work;
  assert.notEqual(outcome,'still waiting');assert.equal(outcome.reason,'cancelled_before_start');assert.equal(calls,0);
});

test('Windows Codex execution receives file-writing guidance while other native prompts keep their contracts',async()=>{
  const originalPlatform=Object.getOwnPropertyDescriptor(process,'platform');
  const cases=[
    {platform:'win32',adapterId:'codex',role:'execute',guidance:true},
    {platform:'linux',adapterId:'codex',role:'execute',guidance:false},
    {platform:'win32',adapterId:'claude',role:'execute',guidance:false},
    {platform:'win32',adapterId:'codex',role:'verify',guidance:false},
    {platform:'win32',adapterId:'claude',role:'verify',guidance:false},
  ];
  try{
    for(const entry of cases){
      Object.defineProperty(process,'platform',{...originalPlatform,value:entry.platform});
      const input={...task,adapterId:entry.adapterId,role:entry.role,allowedPaths:['report.txt']};
      let prompt;
      await runNativeDispatch({
        task:input,
        authorization:{verificationPolicy:'session'},
        adapters:[makeAdapter(entry.adapterId,async options=>{
          prompt=options.prompt;
          return {ok:true,text:'fixture'};
        })],
      });
      if(entry.guidance){
        assert.match(prompt,/Set-Content/);
        assert.match(prompt,/-LiteralPath/);
        assert.match(prompt,/-NoNewline/);
        assert.match(prompt,/-Encoding/);
        assert.match(prompt,/受限语言模式/);
        assert.match(prompt,/权限拒绝/);
        assert.doesNotMatch(prompt,/hello\.txt|AGIS_HC11_OK/);
      }else{
        const expected=entry.role==='verify'?renderVerificationPrompt(input):renderTaskPrompt(input);
        assert.equal(prompt,expected);
      }
    }
  }finally{
    Object.defineProperty(process,'platform',originalPlatform);
  }
});
