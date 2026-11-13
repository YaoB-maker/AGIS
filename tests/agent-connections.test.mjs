import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {validateConnection, exportConnection} from '../src/agents/connection-contract.mjs';
import {createConnectionStore} from '../src/agents/connection-store.mjs';

const input = (patch={}) => ({schemaVersion:1,displayName:'本地 Agent',kind:'agent',
  driverId:'acp-stdio',transport:'stdio',launch:{executable:process.execPath,args:['agent.mjs'],envRefs:{}},...patch});
function workspace(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-连接 空格-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  return cwd;
}
const code = expected => error => error.code === expected;

test('连接默认无授权；能力声明不能自动授予执行或验收角色',()=>{
  const descriptor=validateConnection(input());
  assert.deepEqual(descriptor.allowedRoles,[]);
  assert.throws(()=>validateConnection(input({allowedRoles:['admin']})),code('invalid_connection'));
  assert.throws(()=>validateConnection(input({kind:'model_provider',allowedRoles:['execute']})),code('invalid_connection'));
});

test('导入拒绝未知schema和可执行代码字段；未知驱动描述仍可保存待识别',()=>{
  assert.throws(()=>validateConnection(input({schemaVersion:2})),code('unsupported_schema'));
  assert.throws(()=>validateConnection(input({script:'process.exit()'})),code('invalid_connection'));
  assert.throws(()=>validateConnection(input({launch:{executable:'node',args:[],env:{TOKEN:'secret'}}})),code('invalid_connection'));
  assert.equal(validateConnection(input({driverId:'future-protocol'})).driverId,'future-protocol');
});

test('连接描述拒绝内嵌凭证和危险URL；只接受显式凭证引用',()=>{
  for(const args of [['--api-key','private-value'],['--token=private-value'],['Authorization: Bearer private-value']])
    assert.throws(()=>validateConnection(input({launch:{executable:'agent',args}})),code('inline_credential'));
  for(const endpoint of ['https://user:password@example.com/agent','https://example.com/agent?api_key=private','file:///C:/secret'])
    assert.throws(()=>validateConnection(input({transport:'http',launch:undefined,endpoint})),code('invalid_connection'));
  assert.throws(()=>validateConnection(input({launch:{executable:'agent',args:[],envRefs:{TOKEN:'private-value'}}})),code('invalid_connection'));
  assert.equal(validateConnection(input({launch:{executable:'agent',args:[],envRefs:{TOKEN:'env:AGENT_TOKEN'}}})).launch.envRefs.TOKEN,'env:AGENT_TOKEN');
});

test('保存和导出拒绝常见认证头及内联凭证环境赋值',()=>{
  for(const args of [['-H','Authorization: Basic synthetic-value'],['--header','x-api-key: synthetic-value'],['AGENT_API_KEY=synthetic-value']]) {
    const descriptor=input({launch:{executable:'agent',args}});
    assert.throws(()=>validateConnection(descriptor),code('inline_credential'));
    assert.throws(()=>exportConnection(descriptor),code('inline_credential'));
  }
});

test('连接的所有自述文本字段都拒绝内联凭证，显式引用仍允许',()=>{
  for(const patch of [
    {displayName:'sk-'+'synthetic'.repeat(4)},
    {driverVersion:'Bearer synthetic-token'},
    {profileRef:'api_key=synthetic-private-value'},
    {launch:{executable:'Authorization: Bearer synthetic-private-value',args:[]}},
  ]) assert.throws(()=>validateConnection(input(patch)),code('inline_credential'));
  assert.throws(()=>validateConnection(input({transport:'http',launch:undefined,
    endpoint:'http://127.0.0.1:1/sk-'+'synthetic'.repeat(4)})),code('inline_credential'));
  assert.equal(validateConnection(input({profileRef:'credential:agent-profile'})).profileRef,
    'credential:agent-profile');
});

test('客户端保存同名及新品牌连接只新增数据，重建store后仍可读取且互不串改',t=>{
  const cwd=workspace(t), store=createConnectionStore({cwd});
  const first=store.createConnection(input({displayName:'相同名称'}));
  const second=store.createConnection(input({displayName:'相同名称',driverId:'future-protocol'}));
  assert.notEqual(first.id,second.id);
  assert.equal(first.revision,1);
  const reopened=createConnectionStore({cwd});
  assert.equal(reopened.listConnections().length,2);
  first.launch.args.push('tampered');
  assert.deepEqual(reopened.getConnection(first.id).launch.args,['agent.mjs']);
  assert.deepEqual(fs.readdirSync(cwd),['.agis']);
});

test('多个store实例的乐观并发保护保留新修订，授权修改递增revision',t=>{
  const cwd=workspace(t), a=createConnectionStore({cwd}), b=createConnectionStore({cwd});
  const created=a.createConnection(input());
  const next=a.updateConnection(created.id,1,{allowedRoles:['execute']});
  assert.equal(next.revision,2);
  assert.throws(()=>b.updateConnection(created.id,1,{displayName:'stale'}),code('revision_conflict'));
  assert.deepEqual(b.getConnection(created.id).allowedRoles,['execute']);
  assert.throws(()=>a.updateConnection(created.id,2,{id:'other'}),code('invalid_connection'));
});

test('JSON编辑可以显式移除另一传输字段并双向切换连接',t=>{
  const store=createConnectionStore({cwd:workspace(t)}),created=store.createConnection(input());
  const web=store.updateConnection(created.id,1,JSON.parse(JSON.stringify({transport:'http',launch:null,endpoint:'https://example.com/agent'})));
  assert.equal(web.launch,undefined);
  assert.equal(web.endpoint,'https://example.com/agent');
  const local=store.updateConnection(created.id,2,{transport:'stdio',endpoint:null,launch:{executable:process.execPath,args:[]}});
  assert.equal(local.endpoint,undefined);
  assert.equal(local.launch.executable,process.execPath);
});

test('禁用与删除保留墓碑及旧快照，不能覆盖已删除连接',t=>{
  const store=createConnectionStore({cwd:workspace(t)}), original=store.createConnection(input({allowedRoles:['verify']}));
  const snapshot=structuredClone(original);
  const disabled=store.disableConnection(original.id,1);
  assert.equal(disabled.enabled,false);
  const deleted=store.removeConnection(original.id,disabled.revision);
  assert.ok(deleted.deletedAt);
  assert.equal(store.listConnections().length,0);
  assert.equal(store.listConnections({includeDeleted:true}).length,1);
  assert.deepEqual(snapshot.allowedRoles,['verify']);
  assert.equal(snapshot.deletedAt,null);
  assert.throws(()=>store.updateConnection(original.id,deleted.revision,{enabled:true}),code('connection_deleted'));
});

test('客户端不能伪造主机能力证据、ID或修订；导出移除主机字段及所有凭证引用',t=>{
  const store=createConnectionStore({cwd:workspace(t)});
  for(const patch of [{id:'chosen'},{revision:50},{probeEvidence:{status:'handshake_ok'}},{capabilities:{verify:'supported'}}])
    assert.throws(()=>store.createConnection(input(patch)),code('invalid_connection'));
  const created=store.createConnection(input({launch:{executable:'agent',args:[],envRefs:{TOKEN:'credential:agent-login'}},credentialRef:'credential:agent-http'}));
  const exported=exportConnection(created);
  assert.equal(exported.id,undefined);
  assert.equal(exported.probeEvidence,undefined);
  assert.equal(exported.credentialRef,undefined);
  assert.deepEqual(exported.launch.envRefs,{});
  assert.doesNotMatch(JSON.stringify(exported),/agent-login|agent-http/);
});

test('元数据原子替换失败保留旧版本并清理本次暂存和事务锁',t=>{
  const cwd=workspace(t),store=createConnectionStore({cwd}),created=store.createConnection(input());
  const file=path.join(cwd,'.agis','agent-connections','connections.json'),old=fs.readFileSync(file,'utf8');
  t.mock.method(fs,'renameSync',()=>{throw Object.assign(new Error('file busy'),{code:'EACCES'});});
  assert.throws(()=>store.updateConnection(created.id,1,{displayName:'new'}),/file busy/);
  assert.equal(fs.readFileSync(file,'utf8'),old);
  assert.deepEqual(fs.readdirSync(path.dirname(file)),['connections.json']);
});

test('损坏或未知存储schema保留原件并拒绝写入，不以空列表覆盖历史',t=>{
  const cwd=workspace(t),directory=path.join(cwd,'.agis','agent-connections');fs.mkdirSync(directory,{recursive:true});
  const file=path.join(directory,'connections.json');
  for(const text of ['{invalid',JSON.stringify({schemaVersion:9,connections:[]})]){
    fs.writeFileSync(file,text);
    const store=createConnectionStore({cwd});
    assert.throws(()=>store.createConnection(input()),code('connection_store_corrupt'));
    assert.equal(fs.readFileSync(file,'utf8'),text);
  }
});
