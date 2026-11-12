import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { PAGE } from '../src/web/ui.mjs';
import { STYLES } from '../src/web/styles.mjs';

// Upload UI contract 2026-11-10; AGENTS.md SHA256:
// 8947209F4C861D03042CC2B57AD683DD9DF7EF592E4D85AA7BDC2C08FC99C7A5
// Scope: app.js, ui.mjs, styles.mjs, uploads-ui.test.mjs only. No backend or paid calls.
// Acceptance: raw uploads, limits, click/drop/paste, persistent draft, request-scoped
// IDs, failure retention, busy guard, inert metadata/text preview, preserve layout.
function browser(storage = new Map()) {
  class Element {
    constructor() { Object.assign(this,{innerHTML:'',textContent:'',value:'',hidden:false,disabled:false,dataset:{},style:{},listeners:{},scrollHeight:0,scrollTop:0,clientHeight:600}); this.classList={toggle(){},contains(){return false;}}; }
    querySelector() { return this.span ||= new Element(); }
    querySelectorAll() { return []; }
    setAttribute() {} removeAttribute() {} focus() {} click() { this.clicked=true; }
    addEventListener(name,fn) { this.listeners[name]=fn; }
    showModal() { this.open=true; } close() { this.open=false; }
  }
  const elements=new Map(), calls=[], documentListeners={}, windowListeners={};
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  let respond=()=>[];
  const context=vm.createContext({document:{getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[],addEventListener:(k,v)=>documentListeners[k]=v,body:new Element()},window:{addEventListener:(k,v)=>windowListeners[k]=v,matchMedia:()=>({matches:false,addEventListener(){}})},AbortSignal,Intl,Date,Map,Set,console,crypto:{randomUUID:()=>`request-${calls.length}`},sessionStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},setTimeout:()=>1,clearTimeout(){},fetch:async(url,options={})=>{calls.push({url,options});const data=await respond(url,options);return {ok:!data?.httpError,status:data?.httpError||200,json:async()=>data};}});
  vm.runInContext(fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8'),context);
  vm.runInContext('identityCompatible=true',context);
  return {get,calls,storage,documentListeners,windowListeners,run:code=>vm.runInContext(code,context),respond:fn=>respond=fn};
}
const attachment={id:'u1',name:'资料.md',size:12,type:'text',relativePath:'.agis/uploads/u1/original.md',textAvailable:true,extractionStatus:'text_ready'};
const seed=b=>{b.run('recovering=false');b.get('chat-input').value='请阅读附件';};
const file=(name='资料.md',size=12,type='text/markdown')=>({name,size,type});

test('页面提供多选、草稿列表、保存附件和只读预览，保留布局脚本',()=>{
  for(const id of ['upload-input','upload-add','upload-selected','upload-library','upload-dialog','upload-preview']) assert.ok(PAGE.includes(`id="${id}"`),id);
  assert.match(PAGE,/type="file"[^>]*multiple/);
  assert.match(PAGE,/20\s?MB/); assert.match(PAGE,/8/); assert.match(PAGE,/执行器读取/);
  assert.match(PAGE,/src="\/layout.js"/);
  assert.match(STYLES,/\.upload-selected\{max-height:80px;overflow:auto/);
  assert.match(STYLES,/\.composer-wrap\{max-height:55d?vh;overflow:auto/);
});

test('原始文件上传，上传中禁止发送；完成后提交ID，清空本次选择',async()=>{
  const b=browser();seed(b);
  let finish;
  b.respond((url,options)=>url.startsWith('/api/uploads?')?new Promise(resolve=>finish=resolve):url==='/api/jobs'&&options.method==='POST'?{id:'job',message:'请阅读附件',status:'succeeded',attachments:[attachment],events:[]}:[]);
  const f=file();
  const upload=b.run('addUploadFiles')([f]);
  assert.equal(b.get('send-btn').disabled,true);
  await b.run('send()'); assert.equal(b.calls.some(c=>c.url==='/api/jobs'),false);
  assert.equal(b.calls[0].url,'/api/uploads?name='+encodeURIComponent(f.name));
  assert.equal(b.calls[0].options.headers['Content-Type'],'application/octet-stream');
  assert.equal(b.calls[0].options.body,f);
  finish(attachment);await upload;
  assert.equal(b.get('send-btn').disabled,false);
  await b.run('send()');
  assert.deepEqual(JSON.parse(b.calls.find(c=>c.url==='/api/jobs').options.body).attachments,['u1']);
  assert.equal(b.run('selectedUploads.length'),0);
  assert.match(b.get('chat-log').innerHTML,/data-upload-preview="u1"/);
});

test('尺寸、扩展名、批量上限在请求前拦截，20MB边界允许',async()=>{
  const b=browser();seed(b);b.respond(()=>attachment);
  const add=b.run('addUploadFiles');
  await add(Array.from({length:9},()=>file()));
  await add([file('too.md',20*1024*1024+1)]);
  await add([file('bad.exe')]);
  assert.equal(b.calls.length,0);
  await add([file('edge.md',20*1024*1024)]);assert.equal(b.calls.length,1);
});

test('失败保留附件与文字草稿，刷新恢复，重试复用ID；移除不删除文件',async()=>{
  const b=browser();seed(b);
  b.respond((url,options)=>url.startsWith('/api/uploads?')?attachment: url==='/api/jobs'&&options.method==='POST'?Promise.reject(Error('network')):[]);
  await b.run('addUploadFiles')([file()]); await b.run('send()');
  const request=JSON.parse(b.calls.find(c=>c.url==='/api/jobs').options.body);
  const refreshed=browser(b.storage);refreshed.run('restoreUploadDraft();recovering=false');
  assert.equal(refreshed.get('chat-input').value,'请阅读附件');
  assert.equal(refreshed.run('selectedUploads[0].attachment.id'),'u1');
  refreshed.respond(()=>({id:'done',requestId:request.requestId,status:'succeeded',events:[]}));
  await refreshed.run('send()');
  assert.equal(JSON.parse(refreshed.calls[0].options.body).requestId,request.requestId);
  assert.equal(refreshed.run('selectedUploads.length'),0);
  b.run('removeSelectedUpload(selectedUploads[0].key)');
  assert.equal(b.calls.some(c=>c.options.method==='DELETE'),false);
});

test('上传失败及刷新中断可见并阻止发送；移除期间上传完成不重新选中',async()=>{
  const b=browser();seed(b); b.respond(()=>Promise.reject(Error('offline')));
  await b.run('addUploadFiles')([file()]);
  assert.match(b.get('upload-selected').innerHTML,/失败/); assert.equal(b.get('send-btn').disabled,true);
  b.run('removeSelectedUpload(selectedUploads[0].key)');
  let finish;b.respond(()=>new Promise(resolve=>finish=resolve));
  const task=b.run('addUploadFiles')([file()]);
  const refreshed=browser(b.storage);refreshed.run('restoreUploadDraft()');
  assert.match(refreshed.get('upload-selected').innerHTML,/重新选择/);
  b.run('removeSelectedUpload(selectedUploads[0].key)');finish(attachment);await task;
  assert.equal(b.run('selectedUploads.length'),0);
});

test('预览只渲染转义元数据和文本；非文本说明执行器读取，列表可选',async()=>{
  const b=browser();seed(b);
  b.respond(url=>url==='/api/uploads'?[{...attachment,name:'<img>.md'}]:{...attachment,name:'<img>.md',textExcerpt:'<script>alert(1)</script>'});
  await b.run('openUploadLibrary()');assert.equal(b.get('upload-dialog').open,true);
  assert.match(b.get('upload-saved').innerHTML,/&lt;img&gt;/);
  b.run(`selectSavedUpload('u1')`);assert.equal(b.run('selectedUploads.length'),1);
  await b.run(`previewUpload('u1')`);
  assert.match(b.get('upload-preview').innerHTML,/&lt;script&gt;/);assert.doesNotMatch(b.get('upload-preview').innerHTML,/<script>/);
  b.respond(()=>({...attachment,textAvailable:false,textExcerpt:'<svg onload=alert(1)>',extractionStatus:'executor_required'}));
  await b.run(`previewUpload('u1')`);assert.match(b.get('upload-preview').innerHTML,/执行器读取/);
  assert.doesNotMatch(b.get('upload-preview').innerHTML,/<svg onload/);
});

test('点击多选、文件拖拽和粘贴图片接入上传；普通粘贴保留默认行为',async()=>{
  const b=browser();b.respond(url=>url.startsWith('/api/uploads?')?attachment:[]);
  b.windowListeners.DOMContentLoaded();
  b.get('upload-add').onclick(); assert.equal(b.get('upload-input').clicked,true);
  b.get('upload-input').files=[file()];await b.get('upload-input').listeners.change({target:b.get('upload-input')});
  let prevented=false;
  await b.get('composer').listeners.drop({preventDefault(){prevented=true;},dataTransfer:{files:[file('photo.png',10,'image/png')]}});
  assert.equal(prevented,true);
  prevented=false;
  await b.get('composer').listeners.paste({preventDefault(){prevented=true;},clipboardData:{items:[{kind:'file',type:'image/png',getAsFile:()=>file('paste.png',10,'image/png')}]}});
  assert.equal(prevented,true);
  prevented=false;b.get('composer').listeners.paste({preventDefault(){prevented=true;},clipboardData:{items:[{kind:'string',type:'text/plain'}]}});
  assert.equal(prevented,false);
  assert.equal(b.calls.filter(c=>c.url.startsWith('/api/uploads?')).length,3);
  assert.equal(b.calls.some(c=>c.url==='/api/health/check'),false);
});

test('选择器和前置校验严格对齐后端类型与文件名，SVG只作文本',()=>{
  const b=browser();
  const supported='.txt,.md,.csv,.json,.yaml,.yml,.xml,.html,.svg,.js,.mjs,.ts,.tsx,.jsx,.py,.css,.sql,.log,.png,.jpg,.jpeg,.webp,.gif,.pdf,.docx,.xlsx';
  assert.equal(PAGE.match(/id="upload-input"[^>]*accept="([^"]+)"/)[1],supported);
  const valid=b.run('validUploadFile');
  for (const ext of supported.split(',')) assert.equal(valid(file('资料'+ext)),true,ext);
  for (const name of ['md','.env','.hidden.md','foo.env','file.toml','file.vue','file.jsonl','bad?.md','con.md','nul.md','a/b.md','x.md.','x.md ']) assert.equal(valid(file(name)),false,name);
  assert.equal(valid(file('empty.md',0)),false);
  assert.equal(valid(file('upper.JPG')),true);
});

test('纯附件填入默认目标，提交失败保留，下一次请求不携带旧附件',async()=>{
  const b=browser();seed(b);b.get('chat-input').value='';
  b.respond((url,options)=>url.startsWith('/api/uploads?')?attachment:url==='/api/jobs'&&options.method==='POST'?{httpError:400,error:'附件不可用'}:[]);
  await b.run('addUploadFiles')([file()]);await b.run('send()');
  const body=JSON.parse(b.calls.find(c=>c.url==='/api/jobs').options.body);
  assert.equal(body.message,'请检查这些附件并说明内容与可完成的工作');
  assert.equal(b.run('selectedUploads.length'),1);
  assert.equal(b.get('chat-input').value,'');
  b.respond((url,options)=>url==='/api/jobs'&&options.method==='POST'?{id:'done',status:'succeeded',attachments:[attachment],events:[]}:[]);
  await b.run('send()');assert.equal(b.run('selectedUploads.length'),0);
  b.get('chat-input').value='下个请求';await b.run('send()');
  const posts=b.calls.filter(c=>c.url==='/api/jobs'&&c.options.method==='POST').map(c=>JSON.parse(c.options.body));
  assert.deepEqual(posts.at(-1).attachments,[]);
});

test('取消选择后刷新不恢复待确认请求中的附件；预览旧响应不覆盖新响应',async()=>{
  const b=browser();seed(b);
  b.respond((url,options)=>url.startsWith('/api/uploads?')?attachment:url==='/api/jobs'&&options.method==='POST'?Promise.reject(Error('network')):[]);
  await b.run('addUploadFiles')([file()]);await b.run('send()');
  b.run('removeSelectedUpload(selectedUploads[0].key)');
  const restored=browser(b.storage);restored.run('restoreUploadDraft()');
  assert.equal(restored.run('selectedUploads.length'),0);
  let finish;b.respond(url=>url.endsWith('/old')?new Promise(resolve=>finish=resolve):{...attachment,name:'new.md',textExcerpt:'new'});
  const old=b.run(`previewUpload('old')`);await b.run(`previewUpload('new')`);
  finish({...attachment,name:'old.md',textExcerpt:'old'});await old;
  assert.match(b.get('upload-preview').innerHTML,/new.md/);assert.doesNotMatch(b.get('upload-preview').innerHTML,/old.md/);
});
