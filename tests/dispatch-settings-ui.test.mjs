import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { PAGE } from '../src/web/ui.mjs';

function browser() {
  class Element {
    constructor() {
      this.innerHTML = '';
      this.textContent = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.dataset = {};
      this.style = {};
      this.scrollTop = 0;
      this.classList = { toggle(){}, contains(){ return false; } };
    }
    querySelector() { return this.span ||= new Element(); }
    querySelectorAll() { return []; }
    removeAttribute() {}
    setAttribute() {}
    addEventListener() {}
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
  }
  const elements = new Map(), calls = [];
  const get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  let respond = () => ({});
  const context = vm.createContext({
    document: {
      getElementById: get,
      querySelectorAll(selector) {
        if (selector.startsWith('#dispatch-adapters input')) return this.dispatchInputs || [];
        return [];
      },
    },
    window: { addEventListener(){}, matchMedia:()=>({matches:false,addEventListener(){}}) },
    EventSource: class { constructor(){ this.listeners={}; } close(){} addEventListener(){} },
    AbortSignal, Intl, Date, Map, Set, console, crypto:{randomUUID:()=>`request-${calls.length}`}, performance,
    sessionStorage:{getItem:()=>null,setItem(){},removeItem(){}},
    setTimeout:()=>1, clearTimeout(){},
    fetch:async(url,options={}) => {
      calls.push({url,options});
      const result=respond(url,options);
      return {ok:result.ok!==false,status:result.status??200,json:async()=>result.body??result};
    },
  });
  vm.runInContext(fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8'),context);
  vm.runInContext('identityCompatible=true',context);
  vm.runInContext('document.body={classList:{toggle(){},contains(){return false;}}}',context);
  return { get, calls, run:code=>vm.runInContext(code,context), respond:fn=>{respond=fn;} };
}

test('工作台菜单提供可访问的派发设置入口，不影响模型设置',()=>{
  assert.match(PAGE,/id="dispatch-button"[^>]*>派发设置</);
  assert.match(PAGE,/id="dispatch-dialog"[^>]*aria-labelledby="dispatch-title"/);
  assert.match(PAGE,/id="settings-dialog"[^>]*aria-labelledby="settings-title"/);
});

test('派发设置读取当前工作区、Agent、路径、上限和版本',async()=>{
  const b=browser();
  b.run(`chatWorkspace={selectedPath:'D:\\\\项目甲'}`);
  b.respond(url=>url==='/api/dispatch-settings'?{body:{
    workspace:'D:\\项目甲',revision:3,availableAdapters:['claude','codex'],allowedAdapters:['codex'],
    allowedPaths:['src','docs/report.md'],maxCalls:2,maxCallsLimit:8,readOnly:false,
  }}:{body:{}});
  await b.run('openDispatch()');
  assert.equal(b.calls.at(-1).url,'/api/dispatch-settings');
  assert.equal(b.get('dispatch-workspace').textContent,'D:\\项目甲');
  assert.match(b.get('dispatch-revision').textContent,/第 3 版.*2\/8/);
  assert.match(b.get('dispatch-adapters').innerHTML,/value="claude"/);
  assert.match(b.get('dispatch-adapters').innerHTML,/value="codex"[^>]*checked/);
  assert.equal(b.get('dispatch-paths').value,'src\ndocs/report.md');
  assert.equal(b.get('dispatch-max-calls').value,2);
  assert.equal(b.get('dispatch-max-calls').max,8);
  assert.match(b.get('dispatch-status').textContent,/已读取第 3 版/);
});

test('保存时精确发送授权字段并显示保存状态',async()=>{
  const b=browser();
  b.respond(url=>url==='/api/dispatch-settings'?{body:{
    workspace:'D:\\项目甲',revision:3,availableAdapters:['codex'],allowedAdapters:['codex'],
    allowedPaths:['src'],maxCalls:2,maxCallsLimit:8,readOnly:false,
  }}:{body:{}});
  b.run(`chatWorkspace={selectedPath:'D:\\\\项目甲'}`);
  await b.run('openDispatch()');
  b.run(`document.dispatchInputs=[{value:'codex',checked:true}]`);
  await b.run('saveDispatch()');
  const save=b.calls.at(-1);
  assert.equal(save.url,'/api/dispatch-settings');
  assert.equal(save.options.method,'PUT');
  assert.deepEqual(JSON.parse(save.options.body),{
    workspace:'D:\\项目甲',revision:3,allowedAdapters:['codex'],allowedPaths:['src'],maxCalls:2,
  });
  assert.match(b.get('dispatch-status').textContent,/已保存第 3 版/);
});

test('未选择工作区时提示选择，只读策略禁用修改',async()=>{
  const b=browser();
  b.run('chatWorkspace={selectedPath:null}');
  await b.run('openDispatch()');
  assert.equal(b.calls.some(call=>call.url==='/api/dispatch-settings'),false);
  assert.match(b.get('dispatch-status').textContent,/请从工作区选择器选择/);
  b.run(`chatWorkspace={selectedPath:'D:\\\\项目甲'}`);
  b.respond(()=>({body:{workspace:'D:\\项目甲',revision:2,availableAdapters:['codex'],allowedAdapters:['codex'],allowedPaths:['src'],maxCalls:1,maxCallsLimit:8,readOnly:true}}));
  await b.run('openDispatch()');
  assert.equal(b.get('dispatch-paths').disabled,true);
  assert.equal(b.get('dispatch-max-calls').disabled,true);
  assert.equal(b.get('dispatch-save').disabled,true);
  assert.match(b.get('dispatch-status').textContent,/只读/);
});

test('派发设置读取和保存错误显示给用户',async()=>{
  const b=browser();
  b.run(`chatWorkspace={selectedPath:'D:\\\\项目甲'}`);
  b.respond(()=>({ok:false,status:409,body:{error:'派发设置已被其他页面更新，请刷新后重试。'}}));
  await b.run('openDispatch()');
  assert.match(b.get('dispatch-status').textContent,/已被其他页面更新/);
  b.respond(url=>url==='/api/dispatch-settings'?{body:{workspace:'D:\\项目甲',revision:1,availableAdapters:['codex'],allowedAdapters:['codex'],allowedPaths:['src'],maxCalls:1,maxCallsLimit:8,readOnly:false}}:{body:{}});
  await b.run('openDispatch()');
  b.respond(()=>({ok:false,status:409,body:{error:'派发设置已被其他页面更新，请刷新后重试。'}}));
  b.run(`document.dispatchInputs=[{value:'codex',checked:true}]`);
  await b.run('saveDispatch()');
  assert.match(b.get('dispatch-status').textContent,/已被其他页面更新/);
});
