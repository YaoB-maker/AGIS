import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-learning-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const home = path.join(dir, 'home'), cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd); fs.mkdirSync(home);
  const write = (name, value) => { const file = path.join(home, name); fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file, value); };
  return { ...(await import('../src/learning.mjs')), home, cwd, write };
}

test('版本保留前后内容、删除、新增和失败回合来源，恢复先备份且不改旧版本', async t => {
  const f = await fixture(t);
  f.write('memories/a.md', 'before'); f.write('skills/deleted.bin', Buffer.from([0,255]));
  const before = f.captureLearningSnapshot(f.home);
  f.write('memories/a.md', 'after'); fs.unlinkSync(path.join(f.home,'skills/deleted.bin'));
  f.write('skills/.hidden/data.txt', 'new');
  const version = f.recordLearningVersion(f.cwd, {home:f.home,before,purpose:'reflect',sessionId:'s1',runId:'r1',ok:false});
  assert.equal(version.status, 'candidate'); assert.equal(version.verified, false);
  assert.equal(version.ok, false); assert.equal(version.sessionId,'s1'); assert.equal(version.runId,'r1');
  assert.equal(version.purpose,'reflect'); assert.equal(version.changes.length,3);
  assert.equal(Buffer.from(version.before['memories/a.md'].content,'base64').toString(),'before');
  assert.match(version.after['memories/a.md'].hash,/^[a-f0-9]{64}$/);
  const original = JSON.stringify(f.listLearningVersions(f.cwd));
  const restored = f.restoreLearningVersion(f.cwd,version.id,{home:f.home});
  assert.ok(restored.backupVersionId);
  assert.equal(fs.readFileSync(path.join(f.home,'memories/a.md'),'utf8'),'before');
  assert.deepEqual(fs.readFileSync(path.join(f.home,'skills/deleted.bin')),Buffer.from([0,255]));
  assert.equal(fs.existsSync(path.join(f.home,'skills/.hidden/data.txt')),false);
  assert.equal(JSON.stringify(f.listLearningVersions(f.cwd).filter(v=>v.id===version.id)),original);
  assert.equal(f.listLearningVersions(f.cwd).length,2);
  f.restoreLearningVersion(f.cwd,restored.backupVersionId,{home:f.home});
  assert.equal(fs.readFileSync(path.join(f.home,'memories/a.md'),'utf8'),'after');
  assert.equal(fs.existsSync(path.join(f.home,'skills/deleted.bin')),false);
  assert.equal(fs.readFileSync(path.join(f.home,'skills/.hidden/data.txt'),'utf8'),'new');
});

test('版本 payload 脱敏已知环境密钥与凭证赋值，原始 hash 保留但拒绝写回脱敏原文', async t => {
  const f=await fixture(t), secret='private-key-from-environment';
  f.write('memories/a',`token=unknown-sensitive-value\n${secret}\n{"password":"sensitive words with spaces"}`);
  const before=f.captureLearningSnapshot(f.home);
  f.write('memories/a','new');
  const v=f.recordLearningVersion(f.cwd,{home:f.home,before,secrets:[secret]});
  const payload=fs.readFileSync(path.join(f.cwd,'.agis/learning-versions',v.id+'.json'),'utf8');
  const saved=JSON.parse(payload);
  const content=Buffer.from(saved.before['memories/a'].content,'base64').toString();
  assert.ok(!content.includes(secret)); assert.ok(!content.includes('unknown-sensitive-value'));
  assert.ok(!content.includes('words with spaces'));
  assert.equal(f.listLearningVersions(f.cwd)[0].restorable,false);
  assert.throws(()=>f.restoreLearningVersion(f.cwd,v.id,{home:f.home}),/redacted/i);
  assert.equal(fs.readFileSync(path.join(f.home,'memories/a'),'utf8'),'new');
});

test('版本目录写入失败抛错且不产生成功版本', async t => {
  const f=await fixture(t); const before=f.captureLearningSnapshot(f.home);
  fs.mkdirSync(path.join(f.cwd,'.agis')); fs.writeFileSync(path.join(f.cwd,'.agis/learning-versions'),'blocked');
  assert.throws(()=>f.recordLearningVersion(f.cwd,{home:f.home,before}));
});

test('并发编辑必须在任何文件恢复和备份之前拒绝', async t => {
  const f = await fixture(t); f.write('memories/a','a');
  const before=f.captureLearningSnapshot(f.home); f.write('memories/a','b'); f.write('skills/new','n');
  const v=f.recordLearningVersion(f.cwd,{home:f.home,before,purpose:'decide'});
  f.write('skills/new','concurrent');
  assert.throws(()=>f.restoreLearningVersion(f.cwd,v.id,{home:f.home}),/changed|conflict/i);
  assert.equal(fs.readFileSync(path.join(f.home,'memories/a'),'utf8'),'b');
  assert.equal(f.listLearningVersions(f.cwd).length,1);
  assert.throws(()=>f.restoreLearningVersion(f.cwd,'../escape',{home:f.home}),/invalid/i);
});

test('快照和恢复不跟随 symlink，拒绝版本存储目录和 home 的链接', async t => {
  const f = await fixture(t); const outside=path.join(f.cwd,'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside,'secret'),'secret');
  fs.symlinkSync(outside,path.join(f.home,'skills'),'junction');
  assert.deepEqual(f.captureLearningSnapshot(f.home),{});
  fs.unlinkSync(path.join(f.home,'skills')); f.write('skills/a','old');
  const before=f.captureLearningSnapshot(f.home); f.write('skills/a','new');
  const v=f.recordLearningVersion(f.cwd,{home:f.home,before});
  fs.rmSync(path.join(f.home,'skills'),{recursive:true}); fs.symlinkSync(outside,path.join(f.home,'skills'),'junction');
  assert.throws(()=>f.restoreLearningVersion(f.cwd,v.id,{home:f.home}),/symlink/i);
  assert.equal(fs.readFileSync(path.join(outside,'secret'),'utf8'),'secret');
  const alias=path.join(f.cwd,'alias'); fs.symlinkSync(f.home,alias,'junction');
  assert.throws(()=>f.captureLearningSnapshot(alias),/symlink/i);
  fs.renameSync(path.join(f.cwd,'.agis'),path.join(f.cwd,'real-agis'));
  fs.symlinkSync(path.join(f.cwd,'real-agis'),path.join(f.cwd,'.agis'),'junction');
  assert.throws(()=>f.listLearningVersions(f.cwd),/symlink/i);
});

test('无改动回合也保存独立 candidate；拒绝不同 home 和篡改的内容', async t => {
  const f=await fixture(t); f.write('memories/a','a'); const before=f.captureLearningSnapshot(f.home);
  const v=f.recordLearningVersion(f.cwd,{home:f.home,before});
  assert.deepEqual(v.changes,[]); assert.equal(v.sessionId,null);
  assert.throws(()=>f.restoreLearningVersion(f.cwd,v.id,{home:f.cwd}),/home/i);
  const file=path.join(f.cwd,'.agis/learning-versions',v.id+'.json');
  const raw=JSON.parse(fs.readFileSync(file,'utf8')); raw.before['../escape']=raw.before['memories/a'];
  fs.writeFileSync(file,JSON.stringify(raw));
  assert.throws(()=>f.restoreLearningVersion(f.cwd,v.id,{home:f.home}),/invalid/i);
  for(const name of ['skills/../escape','skills/a\\escape','skills/a:stream','skills/a.','skills/CON']) {
    const snapshot={[name]:before['memories/a']};
    assert.throws(()=>f.recordLearningVersion(f.cwd,{home:f.home,before:snapshot}),/invalid/i);
  }
});

test('Hermes 失败回合实际文件变更也记录，版本保存失败不会返回成功 ID', async t => {
  const f=await fixture(t);
  const secret='test-private-model-credential';
  let blockStore=false;
  const mocked=t.mock.method(childProcess,'spawn',(_bin,_args,options)=>{
    const child=new EventEmitter(); child.stdout=new PassThrough(); child.stderr=new PassThrough(); child.stdin=new PassThrough();
    queueMicrotask(()=>{
      const dir=path.join(options.env.HERMES_HOME,'memories');
      fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'turn.txt'),`edited\napi_key=${secret}`);
      if(blockStore) fs.writeFileSync(path.join(f.cwd,'.agis/learning-versions'),'blocked');
      child.stdout.write(JSON.stringify({type:'result',session_id:'failed-session',exit_code:1,error:'budget',text:'partial'})+'\n');
      child.emit('close',1,null);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(()=>{ mocked.mock.restore(); syncBuiltinESMExports(); });
  const {runHermesMain}=await import('../src/adapters/hermes.mjs');
  const options={cwd:f.cwd,prompt:'local file test',env:{AGIS_HERMES_ROOT:path.join(f.home,'runtime'),AGIS_HERMES_PYTHON:'unused',AGIS_HERMES_API_KEY:secret},purpose:'reflect',sourceRunId:'source-run'};
  const result=await runHermesMain(options);
  assert.equal(result.ok,false); assert.ok(result.learningVersionId);
  assert.deepEqual(result.learningChanges,['memories/turn.txt']);
  const [version]=f.listLearningVersions(f.cwd);
  assert.equal(version.runId,'source-run'); assert.equal(version.sessionId,'failed-session'); assert.equal(version.ok,false);
  const payload=JSON.parse(fs.readFileSync(path.join(f.cwd,'.agis/learning-versions',version.id+'.json'),'utf8'));
  assert.ok(!Buffer.from(payload.after['memories/turn.txt'].content,'base64').toString().includes(secret));
  fs.rmSync(path.join(f.cwd,'.agis/learning-versions'),{recursive:true}); blockStore=true;
  const failed=await runHermesMain(options);
  assert.equal(failed.learningVersionId,null); assert.match(failed.learningVersionError,/无法保存/);
});
