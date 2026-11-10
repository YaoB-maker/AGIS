import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Execute the actual browser script; isolate only the browser/network boundary.
function browser() {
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
  const context=vm.createContext({document:{getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[],addEventListener(){},body:new Element(),hidden:false},window:{addEventListener(){},matchMedia:()=>({matches:false,addEventListener(){}})},EventSource:Source,AbortSignal,Intl,Date,Map,Set,console,crypto:{randomUUID:()=>`request-${calls.length}`},sessionStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},setTimeout:()=>1,clearTimeout(){},fetch:async(url,options={})=>{calls.push({url,options});const data=await respond(url,options);return {ok:true,status:200,json:async()=>data};}});
  vm.runInContext(fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8'),context);
  return {get,calls,sources,storage,run:code=>vm.runInContext(code,context),respond:fn=>{respond=fn;}};
}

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
  const b=browser();
  b.respond(url=>url==='/api/settings'?{baseUrl:'https://example.com/v1',model:'demo',hasApiKey:true}:{connection:{status:'untested'},actualCall:{status:'untested'}});
  await b.run('openSettings()');
  assert.equal(b.get('settings-key').value,''); assert.equal(b.calls.some(c=>c.url==='/api/health/check'),false);
  b.get('settings-model').value='next'; await b.run('saveSettings()');
  const patch=b.calls.find(c=>c.options.method==='PATCH');
  assert.equal(JSON.parse(patch.options.body).model,'next'); assert.equal(Object.hasOwn(JSON.parse(patch.options.body),'apiKey'),false);
  await b.run('checkHealth()'); assert.equal(b.calls.filter(c=>c.url==='/api/health/check' && c.options.method==='POST').length,1);
});
