import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

// Check every existing ancestor, including junctions on Windows. Never follow links.
function safePath(file) {
  const absolute = path.resolve(file), root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Unsafe symlink path'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return absolute;
}

function relativeFile(home, name) {
  if (typeof name !== 'string' || !/^(memories|skills)\//.test(name) || name.split('/').some(p => !p || p === '.' || p === '..' || /[ .]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p) || /[\\:\x00-\x1f]/.test(p))) throw new Error('Invalid learning path');
  return safePath(path.join(safePath(home), ...name.split('/')));
}

function redact(text, secrets = []) {
  for (const secret of secrets.filter(v => typeof v === 'string' && v.length > 0).sort((a,b)=>b.length-a.length)) text = text.split(secret).join('[REDACTED]');
  text=text.replace(/((?:api[_-]?key|access[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi,'$1"[REDACTED]"');
  return text.replace(/\b(?:sk|ghp|github_pat)-?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*["']?)([^\s"',;}]+)/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1[REDACTED]');
}

function state(file, secrets) {
  safePath(file);
  let stat; try { stat = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!stat.isFile()) throw new Error('Invalid learning file type');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let bytes; try { bytes = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
  // latin1 also catches credentials embedded in binary files without losing other bytes.
  const clean = redact(bytes.toString('latin1'), secrets);
  const redacted = clean !== bytes.toString('latin1');
  const content = redacted ? Buffer.from(clean,'latin1') : bytes;
  return {hash:hash(bytes),content:content.toString('base64'),encoding:'base64',redacted};
}

export function captureLearningSnapshot(home, {secrets = []} = {}) {
  home = safePath(home);
  const files = {};
  function walk(dir) {
    safePath(dir);
    let entries; try { entries=fs.readdirSync(dir,{withFileTypes:true}); } catch(e) { if(e.code==='ENOENT') return; throw e; }
    for (const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const file=path.join(dir,entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const name=path.relative(home,file).split(path.sep).join('/');
        relativeFile(home,name); files[name]=state(file,secrets);
      } else throw new Error('Invalid learning file type');
    }
  }
  for (const part of ['memories','skills']) {
    const dir=path.join(home,part);
    let stat; try { stat=fs.lstatSync(dir); } catch(e) { if(e.code==='ENOENT') continue; throw e; }
    if (stat.isSymbolicLink()) continue;
    if (!stat.isDirectory()) throw new Error('Invalid learning directory');
    walk(dir);
  }
  return files;
}

function store(cwd, create = false) {
  const dir=safePath(path.join(cwd,'.agis','learning-versions'));
  if(create) fs.mkdirSync(dir,{recursive:true,mode:0o700});
  return dir;
}

function changes(before,after) {
  return [...new Set([...Object.keys(before),...Object.keys(after)])].sort().filter(p=>before[p]?.hash!==after[p]?.hash).map(p=>({path:p,type:!before[p]?'added':!after[p]?'deleted':'modified',beforeHash:before[p]?.hash??null,afterHash:after[p]?.hash??null}));
}

function validateSnapshot(snapshot, home) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Invalid learning snapshot');
  for(const [name,item] of Object.entries(snapshot)) {
    // Validate syntax without examining the live file (listing must survive later symlinks).
    relativeFile(path.parse(path.resolve(home)).root,name);
    if(!item || !/^[a-f0-9]{64}$/.test(item.hash) || typeof item.content!=='string' || typeof item.redacted!=='boolean' || Buffer.from(item.content,'base64').toString('base64')!==item.content || (!item.redacted && hash(Buffer.from(item.content,'base64'))!==item.hash)) throw new Error('Invalid learning content/hash');
  }
}

export function recordLearningVersion(cwd, {home,before,purpose='decide',sessionId=null,runId=null,sourceRunId=runId,ok=null,secrets=[],restoresVersionId=null,after} = {}) {
  home=safePath(home);
  after ??= captureLearningSnapshot(home,{secrets});
  validateSnapshot(before,home); validateSnapshot(after,home);
  // Scrub caller snapshots again so passing an unsanitized snapshot cannot leak known keys.
  const scrub = snapshot => Object.fromEntries(Object.entries(snapshot).map(([name,item])=>{
    const raw=Buffer.from(item.content,'base64').toString('latin1'),clean=redact(raw,secrets);
    return [name,{...item,content:Buffer.from(clean,'latin1').toString('base64'),redacted:item.redacted||raw!==clean}];
  }));
  before=scrub(before); after=scrub(after);
  const version={id:crypto.randomUUID(),createdAt:new Date().toISOString(),home,before,after,purpose:redact(String(purpose),secrets),sessionId:sessionId==null?null:redact(String(sessionId),secrets),runId:sourceRunId==null?null:redact(String(sourceRunId),secrets),sourceRunId:sourceRunId==null?null:redact(String(sourceRunId),secrets),status:'candidate',validation:'candidate',verified:false,ok:typeof ok==='boolean'?ok:null,restoresVersionId,changes:changes(before,after)};
  const file=safePath(path.join(store(cwd,true),version.id+'.json'));
  // Exclusive creation: existing versions are never rewritten, even during restore.
  try { fs.writeFileSync(file,JSON.stringify(version,null,2)+'\n',{flag:'wx',mode:0o600}); }
  catch(e) { throw new Error('Unable to record learning version',{cause:e}); }
  return version;
}

function readVersion(cwd,id) {
  if(!validId(id)) throw new Error('Invalid learning version id');
  const version=JSON.parse(fs.readFileSync(safePath(path.join(store(cwd),id+'.json')),'utf8'));
  if(version.id!==id || typeof version.home!=='string') throw new Error('Invalid learning version');
  validateSnapshot(version.before,version.home); validateSnapshot(version.after,version.home);
  version.changes=changes(version.before,version.after);
  return version;
}

export function listLearningVersions(cwd) {
  const dir=store(cwd);
  if(!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n=>n.endsWith('.json')).map(n=>{
    const v=readVersion(cwd,n.slice(0,-5));
    const {id,createdAt,purpose,sessionId,runId,sourceRunId,ok,changes,restoresVersionId}=v;
    return {id,createdAt,purpose,sessionId,runId,sourceRunId,status:'candidate',validation:'candidate',verified:false,ok,changes,restoresVersionId,restorable:changes.every(c=>!v.before[c.path]?.redacted)};
  }).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||b.id.localeCompare(a.id));
}

export function restoreLearningVersion(cwd,id,{home} = {}) {
  const v=readVersion(cwd,id);
  home=safePath(home??v.home);
  if(home!==path.resolve(v.home)) throw new Error('Learning home mismatch');
  const dir=store(cwd,true),lock=safePath(path.join(dir,'.restore.lock'));
  const fd=fs.openSync(lock,'wx',0o600);
  try {
    const check=()=>{ for(const c of v.changes) {
      const current=state(relativeFile(home,c.path),[]);
      if((current?.hash??null)!==c.afterHash) throw new Error('Learning conflict: file changed since version');
      if(v.before[c.path]?.redacted) throw new Error('Redacted learning content cannot be restored');
    }};
    check();
    const current=captureLearningSnapshot(home);
    const restored={...current};
    for(const c of v.changes) {
      if(v.before[c.path]) restored[c.path]=v.before[c.path];
      else delete restored[c.path];
    }
    // The inverse version can itself undo this restore, guarded by the resulting hashes.
    const backup=recordLearningVersion(cwd,{home,before:current,after:restored,purpose:'restore-backup',restoresVersionId:id});
    check();
    for(const c of v.changes) {
      const file=relativeFile(home,c.path),old=v.before[c.path];
      if(!old) {
        if((state(relativeFile(home,c.path),[])?.hash??null)!==c.afterHash) throw new Error('Learning conflict: file changed during restore');
        fs.unlinkSync(file);
      }
      else {
        fs.mkdirSync(path.dirname(file),{recursive:true}); safePath(file);
        const temp=safePath(path.join(path.dirname(file),'.agis-restore-'+crypto.randomUUID()));
        try {
          fs.writeFileSync(temp,Buffer.from(old.content,'base64'),{flag:'wx',mode:0o600});
          // Recheck immediately before replacing a file; never follow a substituted link.
          if((state(relativeFile(home,c.path),[])?.hash??null)!==c.afterHash) throw new Error('Learning conflict: file changed during restore');
          fs.renameSync(temp,file);
        } finally { if(fs.existsSync(temp)) fs.unlinkSync(temp); }
      }
    }
    return {ok:true,id,restoredVersionId:id,backupVersionId:backup.id,restoredFiles:v.changes.map(c=>c.path),validation:'candidate'};
  } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}
