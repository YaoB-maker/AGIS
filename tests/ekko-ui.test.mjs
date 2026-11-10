import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { PAGE } from '../src/web/ui.mjs';

// UI contract 2026-11-10. AGENTS.md SHA256:
// 8947209F4C861D03042CC2B57AD683DD9DF7EF592E4D85AA7BDC2C08FC99C7A5
// Scope: app.js, ui.mjs, styles.mjs, this test only; preserve existing work.
// Acceptance: inert previews, explicit amend confirmation, draft/idempotency,
// stop during cleanup, source links, read-only runtime/configuration; no paid calls.
function browser() {
  class Element {
    constructor(tag='div') { this.tagName=tag; this.innerHTML=''; this.textContent=''; this.value=''; this.hidden=false; this.disabled=false; this.dataset={}; this.style={}; this.children=[]; this.listeners={}; this.scrollTop=0; this.scrollHeight=0; this.clientHeight=600; this.classList={toggle(){},contains(){return false;}}; }
    querySelector() { return this.span ||= new Element(); }
    querySelectorAll() { return []; }
    replaceChildren(...nodes) { this.children=nodes; this.innerHTML=''; this.textContent=''; }
    appendChild(node) { this.children.push(node); return node; }
    setAttribute() {} removeAttribute() {} focus() {}
    addEventListener(name,fn) { this.listeners[name]=fn; }
    showModal() { this.open=true; } close() { this.open=false; }
  }
  const elements=new Map(), calls=[], storage=new Map();
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  let respond=()=>[];
  const context=vm.createContext({document:{getElementById:get,createElement:tag=>new Element(tag),querySelectorAll:()=>[],addEventListener(){},body:new Element(),hidden:false},window:{addEventListener(){},matchMedia:()=>({matches:false,addEventListener(){}})},AbortSignal,Intl,Date,Map,Set,console,crypto:{randomUUID:()=>`request-${calls.length}`},sessionStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},setTimeout:()=>1,clearTimeout(){},fetch:async(url,options={})=>{calls.push({url,options});return {ok:true,status:200,json:async()=>respond(url,options)};}});
  vm.runInContext(fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8'),context);
  return {get,calls,storage,run:code=>vm.runInContext(code,context),respond:fn=>{respond=fn;}};
}
const seed=b=>b.run(`recovering=false; mergeJob({id:'old',message:'原目标',status:'running',events:[]})`);

test('新增弹窗保持浅色、可读标签和明确的新授权说明',()=>{
  assert.match(PAGE,/color-scheme" content="light/);
  for(const id of ['artifact-dialog','amend-dialog','amend-message','amend-stop','runtime-compat']) assert.ok(PAGE.includes(`id="${id}"`),id);
  assert.match(PAGE,/maxlength="30000"/);
  assert.match(PAGE,/当前文件.*历史快照/);
  assert.match(PAGE,/不.*原生会话/);
});

test('HTML/SVG作为文本，图片地址只取受控API，空列表和错误可见',async()=>{
  const b=browser();
  b.respond(url=>url.endsWith('/artifacts')?[{path:'report.html',kind:'text'},{path:'chart.svg',kind:'text'},{path:'photo.png',kind:'image',url:'https://evil.invalid/x'}]:{kind:'text',mime:'text/html',content:'<script>bad()</script><svg onload="bad()">'});
  await b.run(`previewArtifacts('r/1')`);
  assert.equal(b.get('artifact-dialog').open,true);
  await b.run(`previewArtifact('report.html')`);
  assert.match(b.get('artifact-content').children[0].textContent,/<script>/);
  assert.equal(b.get('artifact-content').children[0].tagName,'pre');
  await b.run(`previewArtifact('photo.png')`);
  assert.equal(b.get('artifact-content').children[0].src,'/api/run/r%2F1/artifact?path=photo.png');
  assert.equal(b.get('artifact-content').children[0].tagName,'img');
  await b.run(`previewArtifact('https://evil.invalid/x')`);
  assert.match(b.get('artifact-content').textContent,/列表/);
  b.respond(()=>[]); await b.run(`previewArtifacts('empty')`);
  assert.match(b.get('artifact-list').textContent,/没有/);
  b.respond(()=>{throw Error('读取失败');}); await b.run(`previewArtifacts('bad')`);
  assert.match(b.get('artifact-list').textContent,/读取失败/);
});

test('补充可用于仅对话job，确认前不提交，失败草稿保留并复用requestId',async()=>{
  const b=browser(); seed(b);
  b.run(`openAmend('old')`); b.get('amend-message').value='补充示例'; b.run('saveAmendDraft()');
  assert.equal(b.calls.length,0); assert.equal(b.get('amend-confirm').disabled,false);
  assert.equal(b.get('stop-btn').disabled,false);
  let fail=true;
  b.respond((url)=>{if(url.endsWith('/amend')){if(fail)throw Error('network');return {id:'new',sourceJobId:'old',status:'running',message:'新工作',events:[]};}return [];});
  await b.run('confirmAmend()'); assert.equal(b.get('amend-message').value,'补充示例');
  fail=false; await b.run('confirmAmend()');
  const posts=b.calls.filter(c=>c.options.method==='POST');
  assert.equal(posts.length,2); assert.ok(posts.every(c=>c.url==='/api/jobs/old/amend'));
  assert.equal(JSON.parse(posts[0].options.body).requestId,JSON.parse(posts[1].options.body).requestId);
  assert.equal(JSON.parse(posts[1].options.body).message,'补充示例');
  assert.match(b.get('chat-log').innerHTML,/来源工作.*old/);
  assert.equal(b.get('amend-dialog').open,false);
});

test('暂停、空白、超长阻止补充；等待清理时仍可停止和编辑后续草稿',async()=>{
  const b=browser(); seed(b); b.run(`openAmend('old')`);
  b.get('amend-message').value=' '; await b.run('confirmAmend()');
  b.get('amend-message').value='x'.repeat(30001); await b.run('confirmAmend()');
  b.get('amend-message').value='补充'; b.run('control.paused=true'); await b.run('confirmAmend()');
  assert.equal(b.calls.length,0);
  b.run('control.paused=false');
  let release; const gate=new Promise(resolve=>{release=resolve;});
  b.respond(async(url)=>{if(url.endsWith('/amend')){await gate;throw Error('纠正已取消');}return {id:'old',status:'cancelled',events:[]};});
  const waiting=b.run('confirmAmend()');
  assert.equal(b.get('amend-stop').disabled,false);
  assert.equal(b.get('amend-message').disabled,false);
  b.get('amend-message').value='后续草稿'; b.run('saveAmendDraft()');
  await b.run('stopWork()'); release(); await waiting;
  assert.ok(b.calls.some(c=>c.url==='/api/jobs/old/stop'));
  assert.equal(b.get('amend-message').value,'后续草稿');
  assert.equal(b.calls.filter(c=>c.url==='/api/jobs'&&c.options.method==='POST').length,0);
});

test('切换预览后丢弃旧文本响应，SVG即使误标为图片也只显示文本',async()=>{
  const b=browser(); let resolve;
  const late=new Promise(r=>{resolve=r;});
  b.respond(url=>url.endsWith('/artifacts')?[{path:'late.html',kind:'text'},{path:'x.svg',kind:'image'}]:url.includes('late.html')?late:{kind:'text',content:'<svg onload="bad()"/>'});
  await b.run(`previewArtifacts('a')`);
  const reading=b.run(`previewArtifact('late.html')`);
  await b.run(`previewArtifact('x.svg')`);
  resolve({kind:'text',content:'old'}); await reading;
  assert.equal(b.get('artifact-content').children[0].tagName,'pre');
  assert.match(b.get('artifact-content').children[0].textContent,/<svg/);
});

test('取消等待中的纠正后，重新确认使用新授权requestId；草稿关闭后仍可恢复',async()=>{
  const b=browser(); seed(b); b.run(`openAmend('old')`);
  b.get('amend-message').value='补充'; b.run('saveAmendDraft();closeAmend();openAmend("old")');
  assert.equal(b.get('amend-message').value,'补充');
  let release; const gate=new Promise(r=>{release=r;}); let count=0;
  b.respond(async url=>{if(url.endsWith('/amend')) {if(++count===1){await gate;throw Error('纠正已取消');}return {id:'new',sourceJobId:'old',status:'running',events:[]};}if(url.endsWith('/stop'))return {id:'old',status:'cancelled',events:[]};return [];});
  const waiting=b.run('confirmAmend()'); await b.run('stopWork()'); release(); await waiting;
  await b.run('confirmAmend()');
  const posts=b.calls.filter(c=>c.url.endsWith('/amend'));
  assert.notEqual(JSON.parse(posts[0].options.body).requestId,JSON.parse(posts[1].options.body).requestId);
});

test('runtimecompat只读，适配器配置转义，不调用health/check',async()=>{
  const b=browser();
  b.respond(url=>url==='/api/runtime-compat'?{expected:'1.0',detected:'0.9',status:'mismatch',reason:'<b>版本不符</b>'}:url==='/api/settings'?{model:'demo'}:{});
  await b.run('openSettings()');
  assert.match(b.get('runtime-compat').textContent,/mismatch/);
  assert.match(b.get('runtime-compat').textContent,/<b>/);
  b.run(`state.adapters=[{id:'h',configuration:{source:'<img>',model:'m',endpoint:'https://example.test',capabilities:['text','image']}}];renderAdapters()`);
  assert.match(b.get('adapters').innerHTML,/&lt;img&gt;/);
  assert.match(b.get('adapters').innerHTML,/https:\/\/example.test/);
  assert.equal(b.calls.some(c=>c.url==='/api/health/check'||(c.url==='/api/runtime-compat'&&c.options.method)),false);
});
