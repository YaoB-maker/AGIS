import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const digest = value => createHash('sha256').update(value).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const inside = (root, target) => { const rel = path.relative(root, target); return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel); };
const exists = p => { try { return fs.lstatSync(p); } catch (e) { if (['ENOENT','ENOTDIR'].includes(e.code)) return null; throw e; } };
const limits = Object.freeze({ files: 10_000, fileBytes: 32 * 1024 * 1024, totalBytes: 128 * 1024 * 1024, entries: 50_000, depth: 64 });

function absolutePath(value) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f]/.test(value) || value.split(/[\\/]/).includes('..')) throw new Error('Invalid path 路径');
  const full = path.resolve(value);
  if (full.slice(path.parse(full).root.length).includes(':') || full.startsWith('\\\\')) throw new Error('Invalid path / ADS / network 路径');
  // Check the lexical path before realpath: an alias must never grant a second authority.
  let cursor = path.parse(full).root;
  for (const part of full.slice(cursor.length).split(path.sep).filter(Boolean)) {
    if (/[. ]$/.test(part)) throw new Error('Invalid path alias 路径');
    cursor = path.join(cursor, part);
    const st = exists(cursor);
    if (st?.isSymbolicLink()) throw new Error(`禁止 link 链接: ${cursor}`);
  }
  return full;
}

function relativePath(value) {
  if (typeof value !== 'string' || !value || path.isAbsolute(value) || /[\\:\x00-\x1f]/.test(value)) throw new Error('Invalid relative path / ADS 路径');
  if (value.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw new Error('Invalid path traversal / alias 路径');
  return value;
}

// Omit even tracked credentials, dependency trees and AGIS runtime state.
function excluded(name) {
  return name.split('/').some(p => /^\.agis-adopt-[a-f0-9-]+\.tmp$/i.test(p) || /^(?:\.git|\.agis|runs|node_modules|vendor|\.?venv|__pycache__|\.ssh|\.aws|\.azure)$/i.test(p)
    || /^\.env(?:\.|$)/i.test(p) || /^\.(?:npmrc|pypirc|netrc|git-credentials)$/i.test(p)
    || /^(?:credentials|secrets?|tokens?)(?:[._-]|$)/i.test(p) || /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i.test(p)
    || /\.(?:pem|key|p12|pfx|keystore)$/i.test(p));
}

function git(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  try {
    return execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.hooksPath=', '-C', root, ...args], {
      encoding: 'utf8', windowsHide: true, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
    });
  } catch (e) { throw new Error(`Git local snapshot 快照不可用: ${String(e.stderr || e.message).trim()}`); }
}

/** Only a canonical local Git project root is an authority; subdirectories/aliases are rejected. */
export function validateProjectRoot(root) {
  const full = absolutePath(root);
  if (!fs.statSync(full).isDirectory()) throw new Error('Project root 必须是目录');
  const canonical = fs.realpathSync.native(full);
  absolutePath(path.join(canonical, '.git'));
  const top = fs.realpathSync.native(git(canonical, ['rev-parse', '--show-toplevel']).trim());
  if (top !== canonical || git(canonical, ['rev-parse', '--is-bare-repository']).trim() !== 'false') throw new Error('必须使用 Git project root 根目录');
  return canonical;
}

function fileState(root, name) {
  relativePath(name);
  const full = absolutePath(path.join(root, name));
  if (!inside(root, full)) throw new Error('路径越界');
  const st = exists(full);
  if (!st || st.isDirectory()) return null;
  if (!st.isFile() || st.nlink !== 1) throw new Error(`禁止 link / special file 链接: ${name}`);
  const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== st.ino || opened.dev !== st.dev) throw new Error(`文件 link 或读取期间漂移: ${name}`);
    if (opened.size > limits.fileBytes) throw new Error('Snapshot file size limit 单文件大小限额 32 MiB');
    // A bounded read also caps a file which grows concurrently after stat.
    const bytes = Buffer.alloc(opened.size);
    let offset=0;
    while(offset<bytes.length) { const n=fs.readSync(fd,bytes,offset,bytes.length-offset,null);if(!n)throw new Error(`读取期间文件漂移: ${name}`);offset+=n; }
    const after=fs.fstatSync(fd);
    if(after.size!==opened.size || after.mtimeMs!==opened.mtimeMs || after.ctimeMs!==opened.ctimeMs)throw new Error(`读取期间文件漂移: ${name}`);
    return { hash: digest(bytes), mode: st.mode & 0o777, bytes, stamp: [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs] };
  } finally { fs.closeSync(fd); }
}

const entry = state => state ? { hash: state.hash, mode: state.mode } : null;

function scanLinks(root, sub = '', budget = { entries: 0 }, depth = 0) {
  if (depth > limits.depth) throw new Error('Snapshot depth limit 深度限额');
  for (const dirent of fs.readdirSync(path.join(root, sub), { withFileTypes: true })) {
    const name = sub ? `${sub}/${dirent.name}` : dirent.name;
    if (excluded(name)) continue;
    if (++budget.entries > limits.entries) throw new Error('Snapshot traversal entry limit 数量限额');
    relativePath(name);
    const st = fs.lstatSync(path.join(root, name));
    if (st.isSymbolicLink() || (st.isFile() && st.nlink !== 1)) throw new Error(`禁止 link 链接: ${name}`);
    if (st.isDirectory()) scanLinks(root, name, budget, depth + 1);
    else if (!st.isFile()) throw new Error(`禁止 special file: ${name}`);
  }
}

function snapshot(root, baseline = {}) {
  scanLinks(root);
  const names = new Set([...git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean), ...Object.keys(baseline)]);
  const files = Object.create(null), contents = new Map();
  const candidates = [...names].sort().filter(name => { relativePath(name); return !excluded(name); });
  if (candidates.length > limits.files) throw new Error('Snapshot file count limit 文件数量限额 10000');
  // Preflight the complete byte budget before allocating content buffers.
  let total=0;
  for(const name of candidates) {
    const stat=exists(absolutePath(path.join(root,name)));
    if(stat?.isFile()) {
      if(stat.size>limits.fileBytes)throw new Error('Snapshot file size limit 单文件大小限额 32 MiB');
      total+=stat.size;
      if(total>limits.totalBytes)throw new Error('Snapshot total size limit 总大小限额 128 MiB');
    }
  }
  for (const name of candidates) {
    relativePath(name);
    if (excluded(name)) continue;
    const state = fileState(root, name);
    if (state) { files[name] = entry(state); contents.set(name, state.bytes); }
  }
  if ([...contents.values()].reduce((sum,b) => sum+b.length,0) > limits.totalBytes) throw new Error('Snapshot total size limit 总大小限额');
  return { files, contents, hash: digest(JSON.stringify(files)) };
}

// Atomic, flushed records: a crash leaves either the previous record or the complete next one.
function atomicJson(filename, value) {
  const temp = `${filename}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(temp, filename); } finally { if (exists(temp)) fs.unlinkSync(temp); }
}

function admin(root) {
  const dir = absolutePath(git(root, ['rev-parse', '--absolute-git-dir']).trim());
  if (!fs.statSync(dir).isDirectory()) throw new Error('Invalid Git workspace metadata');
  return dir;
}

/** HEAD initializes worktree metadata only; no checkout, filters, commit, or HEAD content copy. */
export function createWorkspace({ sourceRoot, directory }) {
  const source = validateProjectRoot(sourceRoot), root = absolutePath(directory);
  if (root === source || inside(source, root) || inside(root, source)) throw new Error('Workspace overlap 工作区重叠');
  if (exists(root)) throw new Error('Workspace directory 必须不存在');
  const head = git(source, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const initial = snapshot(source);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const common = fs.realpathSync.native(path.resolve(source, git(source, ['rev-parse', '--git-common-dir']).trim()));
  let stateDir;
  // Claim the empty destination before Git; cleanup owns exactly this directory.
  fs.mkdirSync(root);
  try {
    git(source, ['worktree', 'add', '--detach', '--no-checkout', root, head]); stateDir = admin(root);
    for (const [name, bytes] of initial.contents) {
      const dest = absolutePath(path.join(root, name));
      fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, bytes, { flag: 'wx', mode: initial.files[name].mode });
    }
    if (snapshot(source).hash !== initial.hash) throw new Error('Source changed during snapshot 源快照漂移');
    const workspace = { version: 1, id: randomUUID(), root: fs.realpathSync.native(root), sourceRoot: source, head, baseline: initial.files, baselineHash: initial.hash };
    atomicJson(path.join(admin(root), 'agis-workspace.json'), workspace);
    return workspace;
  } catch (e) {
    try { git(source, ['worktree', 'remove', '--force', root]); } catch {
      // Never prune other worktrees. Remove only our recorded administrative directory.
      if (stateDir) {
        const allowed = path.join(common, 'worktrees');
        if (!inside(allowed, stateDir) || path.dirname(stateDir) !== allowed) throw new AggregateError([e], 'Unsafe workspace cleanup target');
        fs.rmSync(absolutePath(stateDir), { recursive: true, force: true });
      }
    }
    if (exists(root)) fs.rmSync(absolutePath(root), { recursive: true, force: true });
    throw e;
  }
}

function load(workspace) {
  if (!workspace || typeof workspace !== 'object') throw new Error('Invalid workspace descriptor');
  const root = validateProjectRoot(workspace.root), stateDir = admin(root);
  const stored = JSON.parse(fs.readFileSync(path.join(stateDir, 'agis-workspace.json'), 'utf8'));
  if (!same(stored, workspace) || stored.root !== root || stored.sourceRoot === root) throw new Error('Workspace baseline descriptor 基线不匹配');
  validateProjectRoot(stored.sourceRoot);
  const common = r => fs.realpathSync.native(path.resolve(r, git(r, ['rev-parse', '--git-common-dir']).trim()));
  if (common(root) !== common(stored.sourceRoot)) throw new Error('Workspace Git identity mismatch');
  return { ...stored, baseline: Object.assign(Object.create(null), stored.baseline), stateDir };
}

function delta(w, current) {
  const changes = [];
  for (const name of [...new Set([...Object.keys(w.baseline), ...Object.keys(current.files)])].sort()) {
    const before = w.baseline[name] || null, after = current.files[name] || null;
    if (!same(before, after)) changes.push({ path: name, kind: !before ? 'added' : !after ? 'deleted' : 'modified', beforeHash: before?.hash ?? null, afterHash: after?.hash ?? null });
  }
  // Delete descendants before replacing directories, then create parents before children.
  return changes.sort((a,b) => (a.kind!=='deleted')-(b.kind!=='deleted') || (a.kind==='deleted' ? b.path.split('/').length-a.path.split('/').length : a.path.split('/').length-b.path.split('/').length) || a.path.localeCompare(b.path,'en'));
}

function obstruction(w, change, changes) {
  if (change.kind === 'deleted') return false;
  const deleted = new Set(changes.filter(c=>c.kind==='deleted').map(c=>c.path));
  let parent=path.posix.dirname(change.path);
  while(parent!=='.') {
    const st=exists(absolutePath(path.join(w.sourceRoot,parent)));
    if(st && !st.isDirectory() && !deleted.has(parent))return true;
    parent=path.posix.dirname(parent);
  }
  const full=absolutePath(path.join(w.sourceRoot,change.path));
  if(!exists(full)?.isDirectory())return false;
  const walk=(dir,sub)=>fs.readdirSync(dir,{withFileTypes:true}).some(item=> {
    const name=`${sub}/${item.name}`,file=absolutePath(path.join(dir,item.name));
    return item.isDirectory()?walk(file,name):!deleted.has(name);
  });
  return walk(full,change.path);
}

function conflict(w, change, changes) {
  const expected = w.baseline[change.path] || null;
  const actual = entry(fileState(w.sourceRoot, change.path));
  return same(actual, expected) && !obstruction(w,change,changes) ? null : { path: change.path, expectedHash: expected?.hash ?? null, actualHash: actual?.hash ?? null };
}

/** Hash covers only the safe business tree (paths, bytes, file modes), never source state/identity. */
export function inspectWorkspace(workspace) {
  const w = load(workspace), current = snapshot(w.root, w.baseline), changes = delta(w, current);
  return { changes, hash: current.hash, conflicts: changes.map(c => conflict(w, c, changes)).filter(Boolean) };
}

function removeEmptyDirectories(directory) {
  for(const item of fs.readdirSync(directory,{withFileTypes:true})) {
    const full=absolutePath(path.join(directory,item.name));
    if(!item.isDirectory())throw new Error('Source conflict 目录出现后改文件');
    removeEmptyDirectories(full);
  }
  fs.rmdirSync(directory);
}

function stagedPath(w, change, step) {
  if(typeof step.temporary!=='string' || path.posix.dirname(step.temporary)!==path.posix.dirname(change.path) || !/^\.agis-adopt-[a-f0-9-]+\.tmp$/.test(path.posix.basename(step.temporary)))throw new Error('Invalid adoption staging path');
  relativePath(step.temporary);
  return absolutePath(path.join(w.sourceRoot,step.temporary));
}

function prepareStage(w,change,current,step) {
  const temp=stagedPath(w,change,step);
  fs.mkdirSync(path.dirname(temp),{recursive:true});
  if(exists(temp)) {
    if(same(entry(fileState(w.sourceRoot,step.temporary)),current.files[change.path]))return;
    fs.unlinkSync(temp);
  }
  const fd=fs.openSync(temp,'wx',current.files[change.path].mode);
  try { fs.writeFileSync(fd,current.contents.get(change.path));fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeSource(w, change, current, before, step) {
  const filename = absolutePath(path.join(w.sourceRoot, change.path));
  if (change.kind === 'deleted') {
    const latest=fileState(w.sourceRoot,change.path);
    if(!same(entry(latest),entry(before)) || !same(latest?.stamp,before?.stamp))throw new Error('Source conflict 删除前冲突');
    fs.unlinkSync(filename); return;
  }
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temp = stagedPath(w,change,step);
  const latest = fileState(w.sourceRoot, change.path);
  if (!same(entry(latest), entry(before)) || !same(latest?.stamp, before?.stamp)) throw new Error(`Source conflict 冲突: ${change.path}`);
  if(!same(entry(fileState(w.sourceRoot,step.temporary)),current.files[change.path]))throw new Error('Adoption staged file hash conflict');
  if(exists(filename)?.isDirectory())removeEmptyDirectories(filename);
  fs.renameSync(temp, filename);
}

/** Synchronous delta adoption. Replays return the durable result without touching later user edits. */
export function adoptWorkspace({ workspace, expectedHash, requestId }) {
  if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200) throw new Error('Invalid requestId');
  const w=load(workspace),release=lockSource(w);
  try { return adoptLocked(w,expectedHash,requestId); } finally { release(); }
}

function lockSource(w) {
  const common=absolutePath(path.resolve(w.sourceRoot,git(w.sourceRoot,['rev-parse','--git-common-dir']).trim()));
  const filename=absolutePath(path.join(common,`agis-adopt-${digest(w.sourceRoot).slice(0,24)}.lock`));
  const token=randomUUID();
  for(let attempt=0;attempt<2;attempt++) {
    let fd;
    try { fd=fs.openSync(filename,'wx',0o600); }
    catch(e) {
      if(e.code!=='EEXIST')throw e;
      const previous=JSON.parse(fs.readFileSync(absolutePath(filename),'utf8'));
      if(!Number.isSafeInteger(previous.pid) || previous.pid<=0)throw new Error('Source adoption lock busy 占用');
      try { process.kill(previous.pid,0);throw new Error('Source adoption lock busy 串行占用'); }
      catch(error) { if(error.code!=='ESRCH')throw error; }
      fs.unlinkSync(absolutePath(filename));continue;
    }
    try { fs.writeFileSync(fd,JSON.stringify({pid:process.pid,token}));fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return ()=> {
      const current=JSON.parse(fs.readFileSync(absolutePath(filename),'utf8'));
      if(current.token!==token)throw new Error('Adoption lock identity changed');
      fs.unlinkSync(filename);
    };
  }
  throw new Error('Source adoption lock busy 占用');
}

function adoptLocked(w,expectedHash,requestId) {
  const logPath = absolutePath(path.join(w.stateDir, 'agis-adoptions.json'));
  const log = exists(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : { requests: [] };
  let operation = log.requests.find(r => r.requestId === requestId);
  if (operation && operation.hash !== expectedHash) throw new Error('requestId hash 幂等冲突');
  if (operation?.status === 'adopted') return operation.result;
  if (log.requests.some(r => r !== operation && r.status === 'applying')) throw new Error('另一采用操作尚未完成 conflict');
  const current = snapshot(w.root, w.baseline), hash = current.hash;
  if (hash !== expectedHash) throw new Error('Delivery hash mismatch 工作区验收后漂移');
  const changes = delta(w, current);
  if (!operation) {
    const conflicts = changes.map(c => conflict(w, c, changes)).filter(Boolean);
    if (conflicts.length) throw new Error(`Source conflict 源冲突: ${conflicts.map(c => c.path).join(', ')}`);
    operation = { requestId, hash, status: 'applying', changes, steps: changes.map(c => ({ path: c.path, status: 'pending', beforeStamp: fileState(w.sourceRoot, c.path)?.stamp ?? null,
      temporary: c.kind==='deleted'?null:path.posix.join(path.posix.dirname(c.path),`.agis-adopt-${randomUUID()}.tmp`) })) };
    log.requests.push(operation); atomicJson(logPath, log);
  }
  // Preflight EVERY path, including previously applied ones, before resuming any write.
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i], step = operation.steps[i], state = fileState(w.sourceRoot, c.path);
    const before = w.baseline[c.path] || null, after = current.files[c.path] || null;
    const atBefore = same(entry(state), before) && same(state?.stamp ?? null, step.beforeStamp);
    const atAfter = same(entry(state), after);
    // Rename consumes the staged file. Missing staging + original absence is ambiguous:
    // it may mean a user deleted an already written addition. Fail closed instead of recreating it.
    const retryable=atBefore && (c.kind==='deleted' || step.status!=='applying' || Boolean(exists(stagedPath(w,c,step))));
    if ((step.status === 'applied' ? !atAfter : step.status === 'applying' ? !atAfter && !retryable : !atBefore) || obstruction(w,c,changes)) throw new Error(`Source conflict 中断后冲突: ${c.path}`);
  }
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i], step = operation.steps[i], before = fileState(w.sourceRoot, c.path);
    if (step.status === 'applied') continue;
    if (step.status === 'applying' && same(entry(before), current.files[c.path] || null)) {
      if(c.kind!=='deleted') { const temp=stagedPath(w,c,step);if(exists(temp)) { fileState(w.sourceRoot,step.temporary);fs.unlinkSync(temp); } }
      step.status = 'applied'; atomicJson(logPath, log); continue;
    }
    if (!same(entry(before), w.baseline[c.path] || null) || !same(before?.stamp ?? null, step.beforeStamp)) throw new Error(`Source conflict 冲突: ${c.path}`);
    if(c.kind!=='deleted')prepareStage(w,c,current,step);
    step.status = 'applying'; atomicJson(logPath, log);
    writeSource(w, c, current, before, step);
    step.status = 'applied'; atomicJson(logPath, log);
  }
  operation.status = 'adopted';
  operation.result = { status: 'adopted', changes, hash, requestId };
  atomicJson(logPath, log);
  return operation.result;
}
