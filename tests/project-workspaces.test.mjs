import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

// Dynamic loading keeps the first RED an explicit missing-behaviour assertion.
let api = {};
try { api = await import('../src/project-workspaces.mjs'); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }
const { createWorkspace, inspectWorkspace, adoptWorkspace, validateProjectRoot } = api;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agis-projects-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const source = path.join(temp, 'source'); fs.mkdirSync(source);
  git(source, 'init', '-q');
  git(source, 'config', 'user.email', 'test@localhost'); git(source, 'config', 'user.name', 'Test'); git(source, 'config', 'core.autocrlf', 'false');
  const put = (name, value) => { const p = path.join(source, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, value); };
  put('.gitignore', 'ignored/\n'); put('main.txt', 'committed'); put('delete.txt', 'delete me');
  // Even tracked credentials/dependencies must never be materialized.
  put('.env.local', 'SECRET=not-for-workspace'); put('private.pem', 'PRIVATE KEY');
  put('node_modules/pkg/index.js', 'dependency'); put('.agis/state.json', 'internal'); put('runs/evidence', 'internal');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'initial');
  put('main.txt', 'dirty baseline'); fs.unlinkSync(path.join(source, 'delete.txt'));
  put('untracked.txt', 'local draft'); put('ignored/cache', 'ignore me');
  return { temp, source, put, directory: path.join(temp, 'workspace') };
}

test('workspace API exists with synchronous frozen entry points', () => {
  for (const name of ['createWorkspace', 'inspectWorkspace', 'adoptWorkspace', 'validateProjectRoot']) assert.equal(typeof api[name], 'function', name);
});

test('two Git dirty baselines stay isolated, serializable, and exclude secrets and state', t => {
  const a = fixture(t), b = fixture(t);
  const head = git(a.source, 'rev-parse', 'HEAD'); const status = git(a.source, 'status', '--porcelain');
  const w = createWorkspace({ sourceRoot: a.source, directory: a.directory });
  const other = createWorkspace({ sourceRoot: b.source, directory: b.directory });
  assert.equal(fs.readFileSync(path.join(w.root, 'main.txt'), 'utf8'), 'dirty baseline');
  assert.equal(fs.readFileSync(path.join(w.root, 'untracked.txt'), 'utf8'), 'local draft');
  for (const name of ['delete.txt', '.env.local', 'private.pem', 'node_modules', '.agis', 'runs', 'ignored']) assert.equal(fs.existsSync(path.join(w.root, name)), false, name);
  assert.deepEqual(inspectWorkspace(JSON.parse(JSON.stringify(w))).changes, []);
  fs.writeFileSync(path.join(w.root, 'main.txt'), 'delivery');
  const inspected = inspectWorkspace(w);
  assert.deepEqual(inspected.changes.map(c => [c.path, c.kind]), [['main.txt', 'modified']]);
  assert.match(inspected.changes[0].beforeHash, /^[a-f0-9]{64}$/);
  assert.notEqual(inspected.changes[0].beforeHash, inspected.changes[0].afterHash);
  assert.deepEqual(inspectWorkspace(other).changes, []);
  assert.equal(fs.readFileSync(path.join(a.source, 'main.txt'), 'utf8'), 'dirty baseline');
  assert.equal(git(a.source, 'rev-parse', 'HEAD'), head); assert.equal(git(a.source, 'status', '--porcelain'), status);
});

test('adoption applies only delta, preserves unrelated source edits and replays without overwriting later edits', t => {
  const f = fixture(t), w = createWorkspace({ sourceRoot: f.source, directory: f.directory });
  fs.writeFileSync(path.join(w.root, 'main.txt'), 'delivery');
  fs.unlinkSync(path.join(w.root, 'untracked.txt'));
  fs.mkdirSync(path.join(w.root, 'new')); fs.writeFileSync(path.join(w.root, 'new/result.txt'), 'new result');
  f.put('unrelated.txt', 'user change');
  const inspection = inspectWorkspace(w), args = { workspace: w, expectedHash: inspection.hash, requestId: 'adopt-1' };
  assert.deepEqual(inspection.conflicts, []);
  const adopted = adoptWorkspace(args);
  assert.equal(adopted.status, 'adopted'); assert.equal(adopted.changes.length, 3);
  assert.equal(fs.readFileSync(path.join(f.source, 'main.txt'), 'utf8'), 'delivery');
  assert.equal(fs.readFileSync(path.join(f.source, 'new/result.txt'), 'utf8'), 'new result');
  assert.equal(fs.existsSync(path.join(f.source, 'untracked.txt')), false);
  f.put('main.txt', 'later user edit');
  assert.deepEqual(adoptWorkspace(args), adopted);
  assert.equal(fs.readFileSync(path.join(f.source, 'main.txt'), 'utf8'), 'later user edit');
  assert.equal(fs.readFileSync(path.join(f.source, 'unrelated.txt'), 'utf8'), 'user change');
  assert.throws(() => adoptWorkspace({ ...args, expectedHash: '0'.repeat(64) }), /request|hash|幂等/i);
});

test('source conflicts and post-inspection workspace drift refuse all writes', t => {
  const f = fixture(t), w = createWorkspace({ sourceRoot: f.source, directory: f.directory });
  fs.writeFileSync(path.join(w.root, 'main.txt'), 'delivery'); fs.writeFileSync(path.join(w.root, 'new.txt'), 'new');
  const inspected = inspectWorkspace(w); fs.writeFileSync(path.join(w.root, 'new.txt'), 'drift');
  assert.throws(() => adoptWorkspace({ workspace: w, expectedHash: inspected.hash, requestId: 'stale' }), /hash|漂移/i);
  f.put('main.txt', 'concurrent edit');
  assert.equal(inspectWorkspace(w).conflicts[0].path, 'main.txt');
  assert.throws(() => adoptWorkspace({ workspace: w, expectedHash: inspectWorkspace(w).hash, requestId: 'conflict' }), /conflict|冲突/i);
  assert.equal(fs.existsSync(path.join(f.source, 'new.txt')), false);
  assert.equal(fs.readFileSync(path.join(f.source, 'main.txt'), 'utf8'), 'concurrent edit');
});

test('non Git and unborn Git roots fail explicitly; aliases, hard links, and ADS cannot grant access', t => {
  const f = fixture(t);
  assert.equal(validateProjectRoot(f.source), fs.realpathSync(f.source));
  assert.throws(() => validateProjectRoot(f.temp), /Git/i);
  const unborn = path.join(f.temp, 'unborn'); fs.mkdirSync(unborn); git(unborn, 'init', '-q');
  assert.throws(() => createWorkspace({ sourceRoot: unborn, directory: f.directory }), /HEAD|snapshot|快照/i);
  const alias = path.join(f.temp, 'alias'); fs.symlinkSync(f.source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => validateProjectRoot(alias), /link|链接|alias/i);
  assert.throws(() => createWorkspace({ sourceRoot: f.source, directory: path.join(alias, 'nested') }), /link|链接|overlap|重叠/i);
  assert.throws(() => validateProjectRoot(f.source + ':stream'), /path|路径|ADS/i);
  fs.linkSync(path.join(f.source, 'main.txt'), path.join(f.source, 'hardlink.txt'));
  assert.throws(() => createWorkspace({ sourceRoot: f.source, directory: f.directory }), /link|链接/i);
});

test('workspace links and forbidden delivery paths cannot be adopted; forged baseline is rejected', t => {
  const f = fixture(t), w = createWorkspace({ sourceRoot: f.source, directory: f.directory });
  const alias = path.join(w.root, 'escape'); fs.symlinkSync(f.source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => inspectWorkspace(w), /link|链接/i); fs.unlinkSync(alias);
  fs.writeFileSync(path.join(w.root, '.env'), 'LEAK=1');
  assert.deepEqual(inspectWorkspace(w).changes, []);
  assert.throws(() => inspectWorkspace({ ...w, baseline: {} }), /baseline|基线|descriptor/i);
});

test('interrupted adoption resumes a written file but refuses a later edit at that same path', t => {
  // Kill the real adopter after its first durable source write, before journal completion.
  for (const laterEdit of [false, true]) {
    const f = fixture(t), w = createWorkspace({ sourceRoot: f.source, directory: f.directory });
    fs.writeFileSync(path.join(w.root, 'main.txt'), 'delivery'); fs.writeFileSync(path.join(w.root, 'z.txt'), 'last');
    const args = { workspace: w, expectedHash: inspectWorkspace(w).hash, requestId: 'interrupt' };
    const script = `import fs from 'node:fs'; import {adoptWorkspace} from ${JSON.stringify(new URL('../src/project-workspaces.mjs', import.meta.url).href)};
      const target=${JSON.stringify(path.join(f.source, 'main.txt'))};
      const original=fs.renameSync; fs.renameSync=function(a,b,...rest){const r=original.call(this,a,b,...rest);if(b===target)process.exit(77);return r;};
      adoptWorkspace(${JSON.stringify(args)});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { windowsHide: true, encoding: 'utf8' });
    assert.equal(result.status, 77, result.stderr);
    assert.equal(fs.readFileSync(path.join(f.source, 'main.txt'), 'utf8'), 'delivery');
    if (laterEdit) {
      f.put('main.txt', 'later edit');
      assert.throws(() => adoptWorkspace(args), /conflict|冲突/i);
      assert.equal(fs.readFileSync(path.join(f.source, 'main.txt'), 'utf8'), 'later edit');
      assert.equal(fs.existsSync(path.join(f.source, 'z.txt')), false);
    } else {
      assert.equal(adoptWorkspace(args).status, 'adopted');
      assert.equal(fs.readFileSync(path.join(f.source, 'z.txt'), 'utf8'), 'last');
    }
  }
});

test('delivery hash depends only on business content, never source drift, identity, state or preview logs', t => {
  const f = fixture(t), w = createWorkspace({ sourceRoot: f.source, directory: f.directory });
  const second = createWorkspace({ sourceRoot: f.source, directory: path.join(f.temp, 'second') });
  const original = inspectWorkspace(w).hash;
  assert.equal(inspectWorkspace(second).hash, original);
  for (const name of ['.agis/preview.log', 'runs/preview.log', 'node_modules/cache', '.env.local']) {
    const p = path.join(w.root, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'runtime state');
  }
  assert.equal(inspectWorkspace(w).hash, original);
  fs.writeFileSync(path.join(w.root, 'main.txt'), 'delivery');
  const delivery = inspectWorkspace(w).hash;
  f.put('main.txt', 'source changed');
  assert.equal(inspectWorkspace(w).hash, delivery); assert.equal(inspectWorkspace(w).conflicts.length, 1);
});

test('failed materialization cleans the complete target and worktree registration', t => {
  const f=fixture(t);
  const script=`import fs from 'node:fs';import {createWorkspace} from ${JSON.stringify(new URL('../src/project-workspaces.mjs', import.meta.url).href)};
    const write=fs.writeFileSync; fs.writeFileSync=function(file,...rest){if(typeof file==='string' && file.startsWith(${JSON.stringify(f.directory)}))throw new Error('disk failure');return write.call(this,file,...rest);};
    try{createWorkspace(${JSON.stringify({sourceRoot:f.source,directory:f.directory})});process.exitCode=1;}catch(e){if(!/disk failure/.test(e.message))throw e;}`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr); assert.equal(fs.existsSync(f.directory),false);
  assert.equal(git(f.source,'worktree','list','--porcelain').includes(f.directory.replaceAll('\\','/')),false);
});

for (const kind of ['file', 'total', 'count']) {
  test(`snapshot hard limit refuses excessive ${kind}`, t => {
    const f = fixture(t);
    if (kind === 'count') {
      const dir=path.join(f.source,'many');fs.mkdirSync(dir);
      for(let i=0;i<10001;i++)fs.writeFileSync(path.join(dir,String(i)), '');
    } else {
      for(let i=0;i<(kind==='file'?1:5);i++) {
        const name=path.join(f.source,`large-${i}`);fs.writeFileSync(name,'');fs.truncateSync(name,32*1024*1024+(kind==='file'?1:0));
      }
    }
    assert.throws(()=>createWorkspace({sourceRoot:f.source,directory:f.directory}),/limit|限额|大小|数量/i);
    assert.equal(fs.existsSync(f.directory),false);
  });
}

test('failed Git cleanup still removes only the owned incomplete target', t => {
  const f=fixture(t);
  const script=`import fs from 'node:fs';import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
    import {createWorkspace} from ${JSON.stringify(new URL('../src/project-workspaces.mjs', import.meta.url).href)};
    const write=fs.writeFileSync;fs.writeFileSync=function(file,...rest){if(typeof file==='string' && file.startsWith(${JSON.stringify(f.directory)}))throw new Error('disk failure');return write.call(this,file,...rest);};
    const exec=cp.execFileSync;cp.execFileSync=function(cmd,args,...rest){if(args.includes('remove'))throw new Error('Git cleanup failed');return exec.call(this,cmd,args,...rest);};syncBuiltinESMExports();
    try{createWorkspace(${JSON.stringify({sourceRoot:f.source,directory:f.directory})});process.exitCode=1;}catch(e){if(!/disk failure/.test(e.message))throw e;}`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);assert.equal(fs.existsSync(f.directory),false);
  assert.equal(git(f.source,'worktree','list','--porcelain').includes(f.directory.replaceAll('\\','/')),false);
});

test('source changed back to baseline after interrupted write is still a conflict', t => {
  const f=fixture(t),w=createWorkspace({sourceRoot:f.source,directory:f.directory});
  fs.writeFileSync(path.join(w.root,'main.txt'),'delivery');
  const args={workspace:w,expectedHash:inspectWorkspace(w).hash,requestId:'back-to-baseline'};
  const script=`import fs from 'node:fs';import {adoptWorkspace} from ${JSON.stringify(new URL('../src/project-workspaces.mjs',import.meta.url).href)};
    const rename=fs.renameSync;fs.renameSync=function(a,b,...r){const result=rename.call(this,a,b,...r);if(b===${JSON.stringify(path.join(f.source,'main.txt'))})process.exit(77);return result;};adoptWorkspace(${JSON.stringify(args)});`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',windowsHide:true});assert.equal(result.status,77,result.stderr);
  f.put('main.txt','dirty baseline');
  assert.throws(()=>adoptWorkspace(args),/conflict|冲突/i);
  assert.equal(fs.readFileSync(path.join(f.source,'main.txt'),'utf8'),'dirty baseline');
});

test('adoption serializes writers even if the same request reenters during a source write', t => {
  const f=fixture(t),w=createWorkspace({sourceRoot:f.source,directory:f.directory});
  fs.writeFileSync(path.join(w.root,'main.txt'),'delivery');
  const args={workspace:w,expectedHash:inspectWorkspace(w).hash,requestId:'concurrent'};
  const rename=fs.renameSync;let checked=false;
  fs.renameSync=function(a,b,...rest) {
    if(b===path.join(f.source,'main.txt') && !checked) { checked=true;assert.throws(()=>adoptWorkspace(args),/lock|busy|串行|占用/i); }
    return rename.call(this,a,b,...rest);
  };
  try { assert.equal(adoptWorkspace(args).status,'adopted'); } finally { fs.renameSync=rename; }
  assert.equal(checked,true);
});

test('file/directory replacements adopt incrementally; unrelated source descendants conflict before writes', t => {
  for(const direction of ['file-to-dir','dir-to-file','obstructed']) {
    const f=fixture(t);
    if(direction!=='file-to-dir') { fs.mkdirSync(path.join(f.source,'tree'));f.put('tree/child.txt','baseline child'); }
    const w=createWorkspace({sourceRoot:f.source,directory:f.directory});
    if(direction==='file-to-dir') {
      fs.unlinkSync(path.join(w.root,'main.txt'));fs.mkdirSync(path.join(w.root,'main.txt'));fs.writeFileSync(path.join(w.root,'main.txt/child'),'delivery');
    } else {
      fs.rmSync(path.join(w.root,'tree'),{recursive:true});fs.writeFileSync(path.join(w.root,'tree'),'replacement');
      fs.writeFileSync(path.join(w.root,'main.txt'),'delivery');
    }
    if(direction==='obstructed')f.put('tree/later.txt','keep me');
    const inspection=inspectWorkspace(w),args={workspace:w,expectedHash:inspection.hash,requestId:'replace'};
    if(direction==='obstructed') {
      assert.ok(inspection.conflicts.some(c=>c.path==='tree'));
      assert.throws(()=>adoptWorkspace(args),/conflict|冲突/i);
      assert.equal(fs.readFileSync(path.join(f.source,'main.txt'),'utf8'),'dirty baseline');
      assert.equal(fs.readFileSync(path.join(f.source,'tree/later.txt'),'utf8'),'keep me');
    } else {
      assert.equal(adoptWorkspace(args).status,'adopted');
      assert.equal(fs.readFileSync(path.join(f.source,direction==='file-to-dir'?'main.txt/child':'tree'),'utf8'),direction==='file-to-dir'?'delivery':'replacement');
    }
  }
});

test('a user deletion after interrupted creation cannot be silently recreated on recovery', t => {
  const f=fixture(t),w=createWorkspace({sourceRoot:f.source,directory:f.directory});
  fs.writeFileSync(path.join(w.root,'new.txt'),'delivery');
  const args={workspace:w,expectedHash:inspectWorkspace(w).hash,requestId:'new-then-deleted'};
  const script=`import fs from 'node:fs';import {adoptWorkspace} from ${JSON.stringify(new URL('../src/project-workspaces.mjs',import.meta.url).href)};
    const rename=fs.renameSync;fs.renameSync=function(a,b,...r){const result=rename.call(this,a,b,...r);if(b===${JSON.stringify(path.join(f.source,'new.txt'))})process.exit(77);return result;};adoptWorkspace(${JSON.stringify(args)});`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',windowsHide:true});assert.equal(result.status,77,result.stderr);
  fs.unlinkSync(path.join(f.source,'new.txt'));
  assert.throws(()=>adoptWorkspace(args),/conflict|冲突/i);
  assert.equal(fs.existsSync(path.join(f.source,'new.txt')),false);
});

test('an interrupted creation before its rename can safely resume from its durable staged file', t => {
  const f=fixture(t),w=createWorkspace({sourceRoot:f.source,directory:f.directory});fs.writeFileSync(path.join(w.root,'new.txt'),'delivery');
  const args={workspace:w,expectedHash:inspectWorkspace(w).hash,requestId:'before-rename'};
  const script=`import fs from 'node:fs';import {adoptWorkspace} from ${JSON.stringify(new URL('../src/project-workspaces.mjs',import.meta.url).href)};
    const rename=fs.renameSync;fs.renameSync=function(a,b,...r){if(b===${JSON.stringify(path.join(f.source,'new.txt'))})process.exit(77);return rename.call(this,a,b,...r);};adoptWorkspace(${JSON.stringify(args)});`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',windowsHide:true});assert.equal(result.status,77,result.stderr);
  assert.equal(fs.existsSync(path.join(f.source,'new.txt')),false);assert.equal(adoptWorkspace(args).status,'adopted');
  assert.equal(fs.readFileSync(path.join(f.source,'new.txt'),'utf8'),'delivery');
  assert.equal(fs.readdirSync(f.source).some(name=>/^\.agis-adopt-.*\.tmp$/.test(name)),false);
});
