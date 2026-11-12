import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {performance} from 'node:perf_hooks';
import {workspaceCapabilities} from '../src/web/capabilities.mjs';
import {PAGE} from '../src/web/ui.mjs';
import {STYLES} from '../src/web/styles.mjs';

// Execute the actual browser script; isolate only the browser/network boundary.
function browser({identityReady=true}={}) {
  class Element {
    constructor() { this.innerHTML=''; this.textContent=''; this.value=''; this.hidden=false; this.disabled=false; this.dataset={}; this.style={}; this.children=[]; this.scrollTop=0; this.scrollHeight=0; this.clientHeight=600; this.classList={toggle(){},contains(){return false;}}; }
    querySelector() { return this.span ||= new Element(); }
    querySelectorAll() { return []; }
    appendChild(el) { this.children.push(el); return el; }
    setAttribute() {} removeAttribute() {} addEventListener() {} focus() {}
    showModal() { this.open=true; } close() { this.open=false; }
  }
  const elements=new Map(), calls=[], sources=[], storage=new Map();
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  let respond=()=>[];
  class Source {
    constructor(url) { this.url=url; sources.push(this); this.listeners={}; }
    close() { this.closed=true; }
    addEventListener(name,fn) { this.listeners[name]=fn; }
  }
  const context=vm.createContext({document:{getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[],addEventListener(){},body:new Element(),hidden:false},window:{addEventListener(){},matchMedia:()=>({matches:false,addEventListener(){}})},EventSource:Source,AbortSignal,Intl,Date,Map,Set,console,crypto:{randomUUID:()=>`request-${calls.length}`},performance,sessionStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},setTimeout:()=>1,clearTimeout(){},fetch:async(url,options={})=>{calls.push({url,options});const data=await respond(url,options);return {ok:true,status:200,json:async()=>data};}});
  vm.runInContext(fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8'),context);
  if(identityReady)vm.runInContext('identityCompatible=true',context);
  return {get,calls,sources,storage,run:code=>vm.runInContext(code,context),respond:fn=>{respond=fn;}};
}

test('模型分组不可用不能被接力解释中的 balance 误报为余额不足',()=>{
  const b=browser();
  const error='HTTP 404: Model "gpt-sol-6.1" is not available for this group; failure category unknown is not balance';
  assert.match(b.run(`describeError(${JSON.stringify(error)})`),/模型.*不可用/);
  assert.doesNotMatch(b.run(`describeError(${JSON.stringify(error)})`),/余额不足/);
});

test('运行工作持续展示阶段、耗时及最近活动并转义工具名',()=>{
  const b=browser();
  b.run(`mergeJob({id:'active',status:'running',phase:'executing',startedAt:new Date(Date.now()-12000).toISOString(),events:[{eventId:1,type:'log',text:'正在运行测试 <script>',time:new Date().toISOString()}]})`);
  assert.match(b.get('chat-log').innerHTML,/已运行.*12.*秒/);
  assert.match(b.get('chat-log').innerHTML,/最近活动/);
  assert.match(b.get('chat-log').innerHTML,/等待.*不能确认/);
  assert.doesNotMatch(b.get('chat-log').innerHTML,/<script>/);
});

test('原生会话实时答复与待回应问题可见，问题已解决后不再出现，所有文本转义',()=>{
  const b=browser();
  b.run(`mergeJob({id:'native',status:'running',phase:'waiting_user',events:[{eventId:1,type:'native_delta',text:'正在读取<file>'},{eventId:2,type:'native_request',promptId:'p',kind:'clarify',text:'目录<x>',choices:[]}]})`);
  assert.match(b.get('chat-log').innerHTML,/Hermes 实时答复/);assert.match(b.get('chat-log').innerHTML,/发送回答/);assert.match(b.get('chat-log').innerHTML,/目录&lt;x&gt;/);
  b.run(`receiveEvent('native',{eventId:3,type:'native_settled',promptId:'p'})`);
  assert.doesNotMatch(b.get('chat-log').innerHTML,/发送回答/);
  b.run(`renderModelSettings({nativeHermes:true,model:'native-model'})`);
  assert.equal(b.get('settings-form').hidden,true);assert.match(b.get('model-options').innerHTML,/沿用 Hermes/);
});

test('工作区选择成功显示完整目录；取消选择保留目录，选择期间禁止发送任务',async()=>{
  const b=browser();b.run('recovering=false');
  b.respond(url=>({selectedPath:'D:\\中文项目',recent:['D:\\中文项目'],cancelled:url.endsWith('/pick')}));
  await b.run(`changeChatWorkspace('D:\\\\中文项目')`);
  assert.match(b.get('chat-workspace-current').textContent,/中文项目/);
  await b.run(`changeChatWorkspace(null,{pick:true})`);
  assert.match(b.get('chat-workspace-current').textContent,/中文项目/);
  b.run(`chatWorkspaceLoading=true;syncBusy()`);assert.equal(b.get('send-btn').disabled,true);
  const before=b.calls.length;await b.run(`submitWork('不应提交')`);assert.equal(b.calls.length,before);
});

test('运行中澄清可直接从主输入框回答，暂停接单也不阻止当前回应，不新建工作',async()=>{
  const b=browser();b.run(`recovering=false;control.paused=true;mergeJob({id:'question',status:'running',phase:'waiting_user',events:[{eventId:1,type:'native_request',promptId:'p1',kind:'clarify',text:'选哪个目录',choices:[]}]})`);
  assert.equal(b.get('chat-input').disabled,false);assert.equal(b.get('send-btn').disabled,false);
  assert.match(b.get('composer-hint').textContent,/回答/);
  b.get('chat-input').value='使用中文目录';await b.run('send()');
  const posts=b.calls.filter(c=>c.options.method==='POST');assert.equal(posts.length,1);
  assert.equal(posts[0].url,'/api/jobs/question/respond');assert.deepEqual(JSON.parse(posts[0].options.body),{promptId:'p1',answer:'使用中文目录'});
  assert.equal(b.get('chat-input').value,'');
});

test('运行中普通输入保留草稿，回答失败不清空，权限请求不把自由文本当授权',async()=>{
  const b=browser();b.run(`recovering=false;mergeJob({id:'question',status:'running',events:[]})`);
  b.get('chat-input').value='这是下一步的草稿';await b.run('send()');assert.equal(b.calls.length,0);assert.equal(b.get('chat-input').value,'这是下一步的草稿');
  assert.match(b.get('action-notice').textContent,/草稿/);
  b.run(`receiveEvent('question',{eventId:1,type:'native_request',promptId:'p1',kind:'clarify',text:'问题'})`);
  b.respond(()=>{throw new Error('连接中断');});await b.run('send()');assert.equal(b.get('chat-input').value,'这是下一步的草稿');assert.equal(b.get('send-btn').disabled,false);
  b.run(`receiveEvent('question',{eventId:2,type:'native_settled',promptId:'p1'});receiveEvent('question',{eventId:3,type:'native_request',promptId:'permit',kind:'approval',text:'权限',choices:['once','deny']})`);
  const count=b.calls.filter(c=>c.options.method==='POST').length;await b.run('send()');assert.equal(b.calls.filter(c=>c.options.method==='POST').length,count);assert.match(b.get('action-notice').textContent,/权限/);
});

test('刷新恢复历史和活动工作，续读事件并对轮询补帧去重', async()=>{
  const b=browser();
  b.respond(url=>url==='/api/conversation'?{legacy:[{role:'user',content:'旧问题'}],jobs:[{id:'a',message:'当前目标',status:'running',events:[{eventId:1,type:'reply',text:'已收到'}]}]}:[]);
  await b.run('loadConversation()');
  assert.match(b.get('chat-log').innerHTML,/旧问题/);
  assert.match(b.get('chat-log').innerHTML,/当前目标/);
  assert.equal(b.get('send-btn').disabled,true);
  assert.match(b.sources[0].url,/\/api\/jobs\/a\/events\?after=1$/);
  b.run(`mergeJob({id:'a',message:'当前目标',status:'succeeded',events:[{eventId:1,type:'reply',text:'已收到'},{eventId:2,type:'reply',text:'补帧答复'},{eventId:3,type:'job_end',status:'succeeded'}]})`);
  assert.equal((b.get('chat-log').innerHTML.match(/已收到/g)||[]).length,1);
  assert.match(b.get('chat-log').innerHTML,/补帧答复/);
  assert.equal(b.get('send-btn').disabled,false);
  assert.equal(b.sources[0].closed,true);
});

test('error 和 job_end 都结束忙碌；中断运行不能显示成功',()=>{
  const b=browser();
  b.run(`recovering=false;mergeJob({id:'a',message:'目标',status:'running',phase:'planning',events:[]})`);
  assert.equal(b.get('send-btn').disabled,true);
  b.run(`receiveEvent('a',{eventId:1,type:'error',text:'余额不足'})`);
  assert.equal(b.get('send-btn').disabled,false);
  assert.match(b.get('chat-log').innerHTML,/余额不足/);
  b.run(`receiveEvent('a',{eventId:2,type:'job_end',status:'failed'})`);
  assert.equal(b.get('stop-btn').hidden,true);
  assert.equal(b.run(`runStatus({status:'interrupted',finishedAt:'2026-11-09'}).label`),'已中断');
});

test('原生回合、派发、执行、验收和采用以结构化调用链分别展示',()=>{
  const b=browser();
  b.run(`mergeJob({
    id:'job-1',message:'执行已批准的任务',status:'succeeded',phase:'succeeded',deadline:null,nativeMode:true,
    events:[{eventId:1,type:'native_session',sessionId:'hermes-session-1',model:'hermes-model',cwd:'D:\\\\work'}],
    callChain:{
      version:1,controllerWorkId:'job-1',sequence:9,
      round:{mode:'native_chat',status:'succeeded',phase:'succeeded',terminal:true,budget:{kind:'external_unknown',outerDeadline:'none',cost:{status:'unknown'}},native:{sessionId:'hermes-session-1',model:'hermes-model',cwd:'D:\\\\work'},evidence:{jobRecord:'/api/jobs/job-1'}},
      dispatch:{recorded:true,lookupStatus:'recorded',status:'succeeded',reason:null,batches:[{
        batchId:'batch-1',status:'succeeded',verificationStatus:'not_verified',
        tasks:[{id:'task-1',role:'execute',adapterId:'codex',status:'succeeded',result:{status:'ok',summary:'执行完成',commands:['npm test'],changedFiles:['src/app.mjs']},invocation:{id:'invocation-1',adapterId:'codex',nativeSessionId:'codex-session-1',pid:4242,processExited:true,treeExitConfirmed:true},resultRef:{kind:'dispatch_state_result',sha256:'a'.repeat(64),byteLength:321}}],
        evidenceRefs:[{kind:'dispatch_state_contract',batchId:'batch-1',sha256:'b'.repeat(64),byteLength:100}]
      }]},
      verification:{status:'not_verified',reason:'等待独立验收'},
      adoption:{status:'not_recorded',reason:'尚未采用'},
      stages:[
        {id:'native_round',status:'succeeded',source:'job'},
        {id:'dispatch',status:'succeeded',source:'dispatch'},
        {id:'agent_execution',status:'succeeded',source:'dispatch.task'},
        {id:'verification',status:'not_verified',source:'dispatch.verificationStatus'},
        {id:'adoption',status:'not_recorded',source:'dispatch.adoption'},
      ],
      limitations:['原生回合完成状态不等同于独立验收。','费用未知。']
    }
  })`);
  const html=b.get('chat-log').innerHTML;
  assert.match(html,/Hermes 回合完成/);
  assert.doesNotMatch(html,/badge good">独立验收通过/);
  assert.match(html,/data-chain-stage="verification"[\s\S]*?待独立验收/);
  assert.match(html,/data-chain-stage="adoption"[\s\S]*?未记录/);
  assert.match(html,/hermes-session-1/);
  assert.match(html,/batch-1/);
  assert.match(html,/task-1/);
  assert.match(html,/invocation-1/);
  assert.match(html,/codex-session-1/);
  assert.match(html,/外层无总时限/);
  assert.match(html,/费用未知/);
  assert.match(html,/href="\/api\/call-chain\/job-1"/);
  assert.match(html,/<details[^>]*class="call-chain-evidence"/);
  assert.match(html,/npm test/);
});

test('调用链旧响应不能覆盖更高 sequence，普通聊天不伪造派发批次',()=>{
  const chain=sequence=>`({version:1,controllerWorkId:'job-2',sequence:${sequence},round:{mode:'native_chat',status:'succeeded',native:{sessionId:'session-${sequence}',model:'model'},budget:{kind:'external_unknown',outerDeadline:'none',cost:{status:'unknown'}},evidence:{}},dispatch:{recorded:false,lookupStatus:'not_recorded',status:'not_recorded',reason:'native_tool_dispatch_not_recorded',batches:[]},verification:{status:'not_recorded',reason:'没有验收记录'},adoption:{status:'not_recorded',reason:'尚未采用'},stages:[{id:'native_round',status:'succeeded'},{id:'dispatch',status:'not_recorded'},{id:'agent_execution',status:'not_recorded'},{id:'verification',status:'not_recorded'},{id:'adoption',status:'not_recorded'}],limitations:[]})`;
  const b=browser();
  b.run(`mergeJob({id:'job-2',status:'succeeded',deadline:null,events:[],callChain:${chain(10)}})`);
  b.run(`mergeJob({id:'job-2',status:'succeeded',deadline:null,events:[],callChain:${chain(9)}})`);
  let html=b.get('chat-log').innerHTML;
  assert.match(html,/session-10/);
  assert.doesNotMatch(html,/session-9/);
  assert.match(html,/未记录 AGIS 派发/);
  assert.doesNotMatch(html,/batch-fake/);
  b.run(`mergeJob({id:'job-2',status:'succeeded',deadline:null,events:[],callChain:${chain(11)}})`);
  html=b.get('chat-log').innerHTML;
  assert.match(html,/session-11/);
  assert.doesNotMatch(html,/session-10/);
});

test('调用链容量截断在界面明确显示，不静默隐藏后续批次',()=>{
  const b=browser();
  b.run(`mergeJob({id:'truncated',status:'succeeded',deadline:null,events:[],callChain:{
    version:1,controllerWorkId:'truncated',sequence:101,
    round:{mode:'native_chat',status:'succeeded',native:{},budget:{kind:'external_unknown',cost:{status:'unknown'}},evidence:{}},
    dispatch:{recorded:true,lookupStatus:'recorded',status:'succeeded',batchCount:101,batchesOmitted:1,batchesTruncated:true,batches:Array.from({length:100},(_,index)=>({batchId:'batch-'+(index+1),status:'succeeded',verificationStatus:'not_verified',tasks:[]}))},
    verification:{status:'not_verified'},adoption:{status:'not_recorded'},stages:[],limitations:[]
  }})`);
  assert.match(b.get('chat-log').innerHTML,/最近 100 批.*共 101 批.*省略 1 批/);
});

test('100 个合成事件的脚本渲染微基准 P95 不超过 1 秒',t=>{
  const b=browser();
  b.run(`recovering=false;mergeJob({id:'latency',message:'测量事件渲染',status:'running',phase:'executing',startedAt:new Date().toISOString(),events:[]})`);
  const p95=b.run(`
    (()=>{
      const samples=[];
      for(let index=1;index<=100;index++){
        const started=performance.now();
        receiveEvent('latency',{eventId:index,type:'native_delta',text:'事件 '+index+' '});
        samples.push(performance.now()-started);
      }
      samples.sort((left,right)=>left-right);
      return samples[Math.ceil(samples.length*0.95)-1];
    })()
  `);
  t.diagnostic(`100-event script render microbenchmark P95: ${p95.toFixed(3)} ms`);
  assert.ok(p95<=1000,`P95 ${p95.toFixed(3)} ms exceeds 1000 ms`);
});

test('调用链外部字段全部转义，能力面板展示模式限制和只读边界',()=>{
  const b=browser();
  b.run(`mergeJob({id:'safe-job',status:'succeeded',deadline:null,events:[],callChain:{
    version:1,controllerWorkId:'safe-job',sequence:2,
    round:{mode:'native_chat',status:'succeeded',native:{sessionId:'<img src=x onerror=boom()>',model:'<script>bad</script>'},budget:{kind:'external_unknown',outerDeadline:'none',cost:{status:'unknown'}},evidence:{}},
    dispatch:{recorded:true,status:'succeeded',batches:[{batchId:'<b>batch</b>',status:'succeeded',verificationStatus:'not_verified',tasks:[{id:'<svg onload=x>',adapterId:'codex',status:'succeeded',result:{summary:'<img/src=x>'}}]}]},
    verification:{status:'not_verified',reason:'<script>verify</script>'},adoption:{status:'not_recorded',reason:'<iframe>'},
    stages:[],limitations:['<script>limit</script>']
  }})`);
  const chat=b.get('chat-log').innerHTML;
  assert.doesNotMatch(chat,/<img|<script|<iframe|<svg onload|<b>batch/);
  assert.match(chat,/&lt;img/);
  const capabilities=workspaceCapabilities({nativeHermes:true,dispatchEnabled:true,projectAvailable:true});
  b.run(`renderCapabilities(${JSON.stringify(capabilities)})`);
  const rendered=b.get('workspace-capabilities').innerHTML;
  assert.match(rendered,/原生 Hermes 对话/);
  assert.match(rendered,/通过原生 AGIS 工具派发 Agent 任务/);
  assert.match(rendered,/项目与目标/);
  assert.match(rendered,/自动派发.*关闭/);
  assert.match(rendered,/候选经验.*不等同.*已验证/);
  assert.match(rendered,/Hermes 回合/);
  assert.match(rendered,/成果采用/);
});

test('调用链与能力说明提供键盘可达结构和窄屏、低高度布局',()=>{
  assert.match(PAGE,/id="workspace-capabilities"[^>]*aria-live="polite"[^>]*tabindex="-1"/);
  assert.match(PAGE,/原生回合完成、Agent 执行完成、独立验收和成果采用分别记录/);
  assert.match(STYLES,/\.call-chain-evidence>summary\{cursor:pointer;min-height:30px/);
  assert.match(STYLES,/@media\(max-width:760px\)\{[\s\S]*?\.call-chain-track\{grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(STYLES,/@media\(max-height:680px\)\{[\s\S]*?\.agents-dialog\{max-height:calc\(100dvh - 16px\)/);
  assert.match(STYLES,/\.call-chain-json,.capability-mode summary,.capability-layers summary\{min-height:44px/);
});

test('服务器构建或启动实例变化后旧页面停止提交并要求刷新',async()=>{
  const b=browser();
  b.run("recovering=false;identityFingerprint='source-old|startup-old';identityCompatible=true");
  b.respond(url=>({
    app:'agis',version:1,protocolVersion:1,appVersion:'0.1.0',
    buildId:'source-new',startupInstance:'startup-new',workbenchRoot:'D:\\work',
  }));
  const compatible=await b.run('checkServerIdentity()');
  assert.equal(compatible,false);
  assert.equal(b.get('connection-notice').hidden,false);
  assert.match(b.get('connection-notice').querySelector('span').textContent,/已更新或重启.*刷新页面/);
  assert.equal(b.get('send-btn').disabled,true);
  assert.match(b.get('composer-hint').textContent,/不兼容.*刷新/);
  const before=b.calls.length;
  b.get('chat-input').value='不能提交';
  await b.run('send()');
  assert.equal(b.calls.length,before);
});

test('身份核验完成前页面保持不可提交',async()=>{
  const b=browser({identityReady:false});
  assert.equal(b.run('identityCompatible'),false);
  b.run('recovering=false;control.paused=false;syncBusy()');
  assert.equal(b.get('send-btn').disabled,true);
  assert.match(b.get('composer-hint').textContent,/正在核验服务身份/);
  const before=b.calls.length;
  b.get('chat-input').value='身份未知时不能提交';
  await b.run('send()');
  assert.equal(b.calls.length,before);
});

test('提交响应丢失后复用 requestId，活动工作禁止重复提交，停止等待后台完成',async()=>{
  const b=browser(); b.run('recovering=false'); b.get('chat-input').value='写一份报告';
  let attempts=0;
  b.respond((url,options)=>{if(url==='/api/jobs'&&options.method==='POST'){if(++attempts===1)throw Error('连接断开');return {id:'a',message:'写一份报告',status:'running',events:[]};}if(url.endsWith('/stop'))return {id:'a',message:'写一份报告',status:'cancelled',events:[{eventId:1,type:'job_end',status:'cancelled'}]};return [];});
  await b.run('send()'); await b.run('send()');
  const posts=b.calls.filter(c=>c.url==='/api/jobs'&&c.options.method==='POST');
  assert.equal(posts.length,2); assert.equal(JSON.parse(posts[0].options.body).requestId,JSON.parse(posts[1].options.body).requestId);
  b.get('chat-input').value='第二个目标'; await b.run('send()'); assert.equal(b.calls.filter(c=>c.options.method==='POST').length,2);
  await b.run('stopWork()');
  assert.equal(b.get('send-btn').disabled,false); assert.equal(b.get('stop-btn').hidden,true);
});

test('继续任务必须先预览并确认原契约，经验只读且外部文本转义',async()=>{
  const b=browser(); b.run('recovering=false');
  b.respond(url=>url.endsWith('/retry-preview')?{goal:'原目标',tasks:[{title:'补做',goal:'具体目标',acceptance:['必须有证据'],allowedPaths:['src/only'],adapterId:'hermes'}]}:url.endsWith('/learning')?{files:[{path:'memories/example.md',content:'<img src=x onerror=alert(1)>'}]}:{id:'continued',status:'running',events:[]});
  await b.run(`previewRetry('old')`);
  assert.equal(b.calls.filter(c=>c.options.method==='POST').length,0);
  assert.match(b.get('retry-content').innerHTML,/原目标/); assert.match(b.get('retry-content').innerHTML,/src\/only/); assert.match(b.get('retry-content').innerHTML,/必须有证据/);
  assert.equal(b.get('retry-dialog').open,true);
  await b.run(`previewLearning('old')`);
  assert.match(b.get('learning-content').innerHTML,/&lt;img/); assert.doesNotMatch(b.get('learning-content').innerHTML,/<img/);
  await b.run('confirmRetry()'); assert.equal(b.calls.at(-1).url,'/api/run/old/retry');
});

test('设置保留未填写密钥，只有明确点击测试才调用付费接口',async()=>{
  const b=browser(); b.run('recovering=false');
  b.respond(url=>url==='/api/settings'?{baseUrl:'https://example.com/v1',model:'demo',hasApiKey:true}:{connection:{status:'untested'},actualCall:{status:'untested'}});
  await b.run('openSettings()');
  assert.equal(b.get('settings-key').value,''); assert.equal(b.calls.some(c=>c.url==='/api/health/check'),false);
  b.get('settings-model').value='next'; await b.run('saveSettings()');
  const patch=b.calls.find(c=>c.options.method==='PATCH');
  assert.equal(JSON.parse(patch.options.body).model,'next'); assert.equal(Object.hasOwn(JSON.parse(patch.options.body),'apiKey'),false);
  await b.run('checkHealth()'); assert.equal(b.calls.filter(c=>c.url==='/api/health/check' && c.options.method==='POST').length,1);
});

test('设置展示积分优先接力策略并允许停用',async()=>{
  const b=browser();
  const routing={
    config:{enabled:true,maxHopsPerRole:1,minimumCredits:0,minimumCashBalance:0,allowUnverifiedIdentity:false},
    fundingOrder:['credits','subscription','free','cash_balance','metered','unknown'],
    roleOrder:{main:[],execute:[],verify:[],reflect:[]},
  };
  b.respond((url,options)=>{
    if(url==='/api/routing')return options.method==='PATCH'?{...routing,config:{...routing.config,...JSON.parse(options.body)}}:routing;
    if(url==='/api/model-inventory')return {
      gatewayReachable:true,
      warnings:[],
      candidates:[{
        candidateId:'writer-b',adapterId:'magpie',providerId:'writer-provider',
        modelId:'auto/writer-b',health:'ready',funding:'credits',remaining:null,unit:'credits',
        roleCapabilities:['main','reflect'],identityVerified:true,
      }],
    };
    if(url==='/api/settings')return {baseUrl:'https://example.com/v1',model:'demo',hasApiKey:true};
    return {connection:{status:'untested'},actualCall:{status:'untested'}};
  });
  await b.run('openSettings()');
  assert.equal(b.get('relay-enabled').checked,true);
  assert.match(b.get('relay-inventory').innerHTML,/积分优先/);
  assert.match(b.get('relay-inventory').innerHTML,/auto\/writer-b/);
  assert.match(b.get('relay-inventory').innerHTML,/现金余额/);
  assert.match(b.get('relay-inventory').innerHTML,/身份已验证/);
  assert.match(b.get('relay-inventory').innerHTML,/余额未知/);
  b.get('relay-enabled').checked=false;
  await b.run('toggleAgentRelay()');
  const patch=b.calls.find(c=>c.url==='/api/routing'&&c.options.method==='PATCH');
  assert.deepEqual(JSON.parse(patch.options.body),{enabled:false});
  assert.equal(b.get('relay-enabled').checked,false);
  assert.match(b.get('relay-status').textContent,/已停用/);
});

test('运行详情按顺序渲染执行接力链并区分额度与身份',async()=>{
  const b=browser(); b.run("recovering=false;currentId='run-relay'");
  b.respond(url=>url==='/api/run/run-relay'?{
    meta:{runId:'run-relay',goal:'完成接力工作',adapter:'writer-a',startedAt:'2026-11-10T01:00:00.000Z',finishedAt:'2026-11-10T01:02:00.000Z',status:'succeeded'},
    tasks:[{
      id:'t1-relay1',title:'执行任务（接力）',status:'ok',adapterId:'writer-b',relayOf:'t1',
      relayRole:'execute',originalAdapterId:'writer-a',summary:'已完成',
      allowedPaths:['out.txt'],acceptance:['结果可验收'],changedFiles:['out.txt'],
      verify:{verdict:'pass',reason:'验收通过'},
    }],
    routing:{
      initial:{config:{enabled:true,fundingOrder:['credits','cash_balance']}},
      relays:[{
        sequence:1,role:'execute',decision:'selected',reason:'account_balance_exhausted',
        fromAdapterId:'writer-a',toAdapterId:'writer-b',fromFunding:'cash_balance',
        toFunding:'credits',status:'completed',
        excluded:[{candidateId:'writer-c',reason:'余额未知且身份未验证'}],
      }],
    },
  }:{});
  await b.run('loadDetail("run-relay")');
  const html=b.get('detail').innerHTML;
  assert.match(html,/积分优先/);
  assert.match(html,/writer-a/);
  assert.match(html,/writer-b/);
  assert.match(html,/现金余额 → 积分/);
  assert.match(html,/余额未知且身份未验证/);
});
