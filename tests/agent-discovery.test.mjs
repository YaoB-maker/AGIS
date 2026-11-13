import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {discoverCandidates} from '../src/agents/discovery.mjs';

test('静态发现保留同品牌的不同安装位置，不执行候选程序',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agis-discover-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const marker=path.join(root,'executed');
  const roots=['版本 A','版本 B'].map(name=>{const dir=path.join(root,name);fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'future-agent.exe'),`require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`);return dir;});
  const result=discoverCandidates({roots,pathEntries:[],catalog:[{id:'future',displayName:'未来 Agent',command:'future-agent',driverId:'acp-stdio',args:['--acp']}]});
  assert.equal(result.length,2);
  assert.notEqual(result[0].candidateId,result[1].candidateId);
  assert.equal(result[0].evidenceLevel,'discovered');
  assert.equal(fs.existsSync(marker),false);
});

test('重复目录不重复发现，缺失目录和目录伪装程序不成为候选',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agis-discover-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'agent.exe'),'metadata only');fs.mkdirSync(path.join(root,'directory.exe'));
  const result=discoverCandidates({roots:[root,root,path.join(root,'missing')],pathEntries:[],catalog:[{command:'agent'},{command:'directory'}]});
  assert.equal(result.length,1);
  assert.equal(result[0].launch.executable,path.join(root,'agent.exe'));
});

test('目录配置是声明式启动元数据，拒绝带路径穿越的命令名与代码字段',()=>{
  assert.throws(()=>discoverCandidates({roots:[],pathEntries:[],catalog:[{command:'../agent'}]}),/command/);
  assert.throws(()=>discoverCandidates({roots:[],pathEntries:[],catalog:[{command:'agent',script:'execute()'}]}),/field/);
});

test('目录元数据拒绝畸形ID、名称和驱动类型',()=>{
  for(const entry of [
    {id:42,command:'agent'},
    {id:'',command:'agent'},
    {displayName:{text:'agent'},command:'agent'},
    {driverId:42,command:'agent'},
    {driverId:'',command:'agent'},
  ]) assert.throws(()=>discoverCandidates({roots:[],pathEntries:[],catalog:[entry]}),/catalog/i);
});
