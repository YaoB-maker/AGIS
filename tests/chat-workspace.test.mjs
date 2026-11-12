import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function browser(storage=new Map()) {
  class Element {
    constructor(){Object.assign(this,{innerHTML:'',textContent:'',value:'',hidden:false,disabled:false,dataset:{},style:{},scrollTop:0,scrollHeight:0,clientHeight:600});this.classList={toggle(){},contains(){return false;}};}
    querySelector(){return this.child ||= new Element();} querySelectorAll(){return [];}
    setAttribute(){} removeAttribute(){} addEventListener(){} focus(){} showModal(){this.open=true;} close(){this.open=false;}
  }
  const elements=new Map(),calls=[];
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  let respond=()=>({});
  const context=vm.createContext({document:{getElementById:get,querySelectorAll:()=>[],addEventListener(){},body:new Element()},window:{addEventListener(){},matchMedia:()=>({matches:false,addEventListener(){}})},sessionStorage:{getItem:()=>null},localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},Intl,Date,Map,Set,console,AbortSignal,setTimeout:()=>1,clearTimeout(){},fetch:async(url,options={})=>{calls.push({url,options});const data=await respond(url,options);return {ok:!data.httpError,status:data.httpError||200,json:async()=>data};}});
  vm.runInContext(fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8'),context);
  vm.runInContext('identityCompatible=true',context);
  return {get,calls,storage,run:code=>vm.runInContext(code,context),respond:fn=>respond=fn};
}
const seed=`state.needsAttention=[{runId:'r1',items:[{title:'旧结果',reason:'需要查看'}]}];renderAttention()`;

test('提醒默认折叠，关闭后轮询和刷新仍隐藏；新结果显示，重开可找回历史',()=>{
  const b=browser();b.run(seed);
  assert.equal(b.get('attention').hidden,false);
  assert.equal(b.get('attention-list').hidden,true);
  b.run('dismissAttention();renderAttention()');
  assert.equal(b.get('attention').hidden,true);
  const refreshed=browser(b.storage);refreshed.run(seed);
  assert.equal(refreshed.get('attention').hidden,true);
  refreshed.run(`state.needsAttention.push({runId:'r2',items:[{title:'新结果',reason:'查看详情'}]});renderAttention()`);
  assert.equal(refreshed.get('attention').hidden,false);
  assert.match(refreshed.get('attention-list').innerHTML,/新结果/);
  assert.doesNotMatch(refreshed.get('attention-list').innerHTML,/旧结果/);
  refreshed.run('reopenAttention()');
  assert.match(refreshed.get('attention-list').innerHTML,/旧结果/);
  assert.equal(refreshed.get('attention-list').hidden,false);
  refreshed.run('renderAttention()');
  assert.equal(refreshed.get('attention-list').hidden,false);
  assert.equal(b.calls.length,0);
});

test('快捷模型只显式选择，失败保留旧模型；忙碌不发切换请求',async()=>{
  const b=browser();b.run('recovering=false');
  b.respond(url=>url==='/api/settings'?{model:'old',baseUrl:'https://old.invalid/v1',profiles:[{id:'p1',model:'old',baseUrl:'https://old.invalid/v1'},{id:'p2',model:'next',baseUrl:'https://next.invalid/v1'}]}:url==='/api/settings/select'?{model:'next',baseUrl:'https://next.invalid/v1',profiles:[]}:{ });
  await b.run('loadModelSettings()');
  assert.equal(b.get('model-current').textContent,'old');
  assert.equal(b.calls.some(c=>c.options.method==='POST'),false);
  await b.run(`selectModel('p2')`);
  assert.equal(b.get('model-current').textContent,'next');
  const posts=b.calls.filter(c=>c.options.method==='POST');
  assert.equal(posts.length,1);assert.equal(posts[0].url,'/api/settings/select');
  assert.deepEqual(JSON.parse(posts[0].options.body),{id:'p2'});
  b.respond(()=>({httpError:409,error:'暂时不能切换'}));
  await b.run(`selectModel('p1')`);
  assert.equal(b.get('model-current').textContent,'next');
  const count=b.calls.length;
  b.run('sending=true');await b.run(`selectModel('p1')`);
  assert.equal(b.calls.length,count);
  assert.equal(b.calls.some(c=>c.url==='/api/health/check'),false);
});

test('结果标题与模型名称作为文本处理，提醒去重只合并同一次运行',()=>{
  const b=browser();
  b.run(`state.needsAttention=[{runId:'r1',items:[{title:'<img>',reason:'<script>'},{title:'<img>',reason:'<script>'}]},{runId:'r2',items:[{title:'<img>',reason:'<script>'}]}];renderAttention()`);
  assert.equal((b.get('attention-list').innerHTML.match(/data-run=/g)||[]).length,2);
  assert.doesNotMatch(b.get('attention-list').innerHTML,/<img>|<script>/);
  b.run(`renderModelSettings({model:'<img>',baseUrl:'https://example.invalid',profiles:[{id:'p',model:'<img>',baseUrl:'https://example.invalid'}]})`);
  assert.equal(b.get('model-current').textContent,'<img>');
  assert.doesNotMatch(b.get('model-options').innerHTML,/<img>/);
});

test('延迟的模型读取不能覆盖已经切换的模型；切换中不额外读取',async()=>{
  const b=browser();b.run('recovering=false');
  let finishRead,finishSelect;
  b.respond(url=>url==='/api/settings'?new Promise(resolve=>finishRead=resolve):url==='/api/settings/select'?new Promise(resolve=>finishSelect=resolve):{});
  const reading=b.run('loadModelSettings()');
  const selecting=b.run(`selectModel('next-id')`);
  b.run('loadModelSettings()');
  assert.equal(b.calls.filter(c=>c.url==='/api/settings').length,1);
  finishSelect({model:'next',baseUrl:'https://next.invalid/v1',profiles:[]});await selecting;
  finishRead({model:'old',baseUrl:'https://old.invalid/v1',profiles:[]});await reading;
  assert.equal(b.get('model-current').textContent,'next');
});

test('模型切换期间补充确认禁用，入口也拒绝提交',async()=>{
  const b=browser();
  b.run(`recovering=false;mergeJob({id:'old',message:'旧工作',status:'succeeded',events:[]});openAmend('old')`);
  b.get('amend-message').value='补充要求';
  b.run('modelChanging=true;syncBusy()');
  assert.equal(b.get('amend-confirm').disabled,true);
  await b.run('confirmAmend()');
  assert.equal(b.calls.some(c=>c.options.method==='POST'),false);
});

test('同一运行新增任务即使标题和原因相同也重新提示',()=>{
  const b=browser();
  b.run(`state.needsAttention=[{runId:'r1',items:[{taskId:'t1',title:'检查',reason:'需处理'}]}];renderAttention();dismissAttention();state.needsAttention[0].items.push({taskId:'t2',title:'检查',reason:'需处理'});renderAttention()`);
  assert.equal(b.get('attention').hidden,false);
  assert.equal((b.get('attention-list').innerHTML.match(/data-run=/g)||[]).length,1);
});

test('切换未完成时打开管理模型不读取旧配置或覆盖切换结果',async()=>{
  const b=browser();b.run('recovering=false');
  let finish;
  b.respond(url=>url==='/api/settings/select'?new Promise(resolve=>finish=resolve):{model:'old',baseUrl:'https://old.invalid/v1',profiles:[]});
  const switching=b.run(`selectModel('next-id')`);
  await b.run('openSettings()');
  assert.equal(b.calls.some(c=>c.url==='/api/settings'),false);
  assert.notEqual(b.get('settings-dialog').open,true);
  finish({model:'next',baseUrl:'https://next.invalid/v1',profiles:[]});await switching;
  assert.equal(b.get('model-current').textContent,'next');
});

test('连接测试超时保留具体原因，不伪称后台核对或自动重试',async()=>{
  const b=browser();
  b.respond(url=>url==='/api/health/check'?{ok:false,error:'模型连接测试超时',durationMs:15013}:{});
  await b.run('checkHealth()');
  assert.match(b.get('settings-status').textContent,/超时/);
  assert.doesNotMatch(b.get('settings-status').textContent,/正在核对|相同请求/);
  assert.equal(b.calls.filter(c=>c.url==='/api/health/check').length,1);
  assert.equal(b.run(`describeError('模型连接测试超时')`),'模型连接测试超时');
});

test('重新打开设置回到内容顶部，连接失败不改写已保存配置',async()=>{
  const b=browser();b.run('recovering=false');b.get('settings-content').scrollTop=400;
  b.respond(url=>url==='/api/settings'?{model:'agnes-3.0-flash',baseUrl:'https://example.invalid/v1',hasApiKey:true,profiles:[]}:{});
  await b.run('openSettings()');
  assert.equal(b.get('settings-content').scrollTop,0);
  assert.equal(b.get('settings-key').value,'');
  assert.equal(b.calls.some(c=>c.options.method==='POST'||c.options.method==='PATCH'),false);
});

test('当前配置实际调用成功与快速测试超时分别展示，换配置后不沿用成功状态',()=>{
  const b=browser();
  b.run(`renderHealth({actualCall:{ok:true,checkedAt:'2026-11-10T07:45:59Z'},connection:{ok:false,error:'模型连接测试超时',checkedAt:'2026-11-10T07:44:18Z'}})`);
  assert.equal(b.get('model-connection-summary').textContent,'实际对话已成功');
  assert.match(b.get('settings-connection-summary').innerHTML,/实际对话已成功/);
  assert.match(b.get('settings-connection-summary').innerHTML,/模型连接测试超时/);
  b.run(`renderHealth({actualCall:{ok:null,status:'untested'},connection:{ok:null,status:'untested'}})`);
  assert.equal(b.get('model-connection-summary').textContent,'实际对话尚未验证');
  assert.doesNotMatch(b.get('settings-connection-summary').innerHTML,/实际对话已成功/);
});

test('已交付任务的复盘独立显示，失败不锁住输入也不改交付成功',()=>{
  const b=browser();b.run(`recovering=false;mergeJob({id:'delivered',message:'目标',status:'succeeded',learning:{status:'running',saved:false},events:[{eventId:1,type:'done',text:'独立验收通过',success:true},{eventId:2,type:'job_end',status:'succeeded'}]})`);
  assert.equal(b.get('send-btn').disabled,false);
  assert.match(b.get('chat-log').innerHTML,/后台复盘中/);
  assert.match(b.get('chat-log').innerHTML,/data-stop-learning/);
  b.run(`mergeJob({id:'delivered',status:'succeeded',learning:{status:'failed',saved:false,error:'复盘超时'},events:[]})`);
  assert.equal(b.get('send-btn').disabled,false);
  assert.match(b.get('chat-log').innerHTML,/复盘失败/);
  assert.match(b.get('chat-log').innerHTML,/独立验收通过/);
});

test('规划进度显示实际阶段和等待时间，历史进度不作为交付结果',()=>{
  const b=browser();b.run(`recovering=false;mergeJob({id:'p',message:'目标',status:'running',phase:'planning',progress:{stage:'waiting_model',elapsedMs:12500,promptChars:3000},events:[]})`);
  assert.match(b.get('chat-log').innerHTML,/等待主控模型/);
  assert.match(b.get('chat-log').innerHTML,/12 秒/);
  assert.equal(b.get('send-btn').disabled,true);
});
