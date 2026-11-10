import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createChat} from '../src/web/chat.mjs';

test('网页入口使用 Hermes 主控，且保留显式选择与错误检查',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-chat-'));t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const events=[];
  const chat=createChat({mainAgent:'hermes',cwd,buildContext:()=>({}),runMain:async()=>({ok:true,text:'{"action":"reply","text":"Hermes 测试答复"}'})});
  await chat.handle('你好',event=>events.push(event));
  assert.equal(chat.name,'hermes');
  assert.ok(events.some(event=>event.type==='reply'&&event.text==='Hermes 测试答复'));
  assert.throws(()=>createChat({mainAgent:'unknown'}),/未知主 Agent/);
  assert.equal(typeof createChat({mainAgent:'magpie'}).handle,'function');
});
