import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {unlinked,saveRecord} from './project-store.mjs';

const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const migration='hermes-dispatch-recovery-v1';
const directories=['jobs','dispatch','execution-leases','native-hermes','projects'];
function relative(value){return typeof value==='string'&&!path.isAbsolute(value)&&!/[\\:\x00-\x1f]/.test(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');}
function selectedMetadata(rel,isDirectory){
  const parts=rel.split('/'),[root,,kind]=parts;
  if(root==='projects')return parts.length===2?(isDirectory||parts[1]==='registry.json'):parts.length===3?isDirectory&&['goals','versions'].includes(kind):parts.length===4&&!isDirectory&&['goals','versions'].includes(kind);
  if(root==='native-hermes')return parts.length===2?(isDirectory?['bindings','contexts'].includes(parts[1]):['workspace.json','conversation.json'].includes(parts[1])||/^[a-f0-9]{64}\.json$/.test(parts[1])):parts.length===3&&!isDirectory&&['bindings','contexts'].includes(parts[1]);
  if(['dispatch','execution-leases'].includes(root))return parts.length===2&&!isDirectory&&parts[1]==='state.json';
  return root==='jobs'&&parts.length===2&&!isDirectory;
}

// Called under the shared host-store owner lock, before recovery mutates old records.
// Backups are private metadata, never rule snapshots, and are never auto-restored.
export function ensureRecoveryBackup(cwd,{copyFile=fs.copyFileSync}={}){
  const root=unlinked(path.join(cwd,'.agis')),home=unlinked(path.join(root,'migrations',migration)),manifest=path.join(home,'manifest.json');
  if(fs.existsSync(manifest)){
    const saved=JSON.parse(fs.readFileSync(unlinked(manifest),'utf8'));
    if(saved?.version!==1||saved.status!=='complete'||!relative(saved.directory)||!saved.directory.startsWith('migrations/'+migration+'/attempt-')||!Array.isArray(saved.files))throw Error('Recovery backup manifest is invalid; original preserved');
    for(const file of saved.files){
      if(!relative(file.path)||typeof file.sha256!=='string')throw Error('Recovery backup entry is invalid');
      const bytes=fs.readFileSync(unlinked(path.join(root,saved.directory,file.path)));
      if(hash(bytes)!==file.sha256||bytes.length!==file.bytes)throw Error('Recovery backup evidence changed; original preserved');
    }
    return saved;
  }
  const selected=[];
  function collect(directory){
    const full=unlinked(path.join(root,directory));if(!fs.existsSync(full))return;
    for(const entry of fs.readdirSync(full,{withFileTypes:true})){
      const rel=directory+'/'+entry.name;if(!selectedMetadata(rel,entry.isDirectory()))continue;unlinked(path.join(root,rel));
      if(entry.isDirectory())collect(rel);
      else if(entry.isFile()&&entry.name.endsWith('.json'))selected.push(rel);
    }
  }
  for(const directory of directories)collect(directory);
  if(fs.existsSync(unlinked(path.join(root,'control.json'))))selected.push('control.json');
  const runs=unlinked(path.join(cwd,'runs'));
  if(fs.existsSync(runs))for(const entry of fs.readdirSync(runs,{withFileTypes:true}))if(entry.isDirectory()){
    for(const name of ['meta.json','learning.json']){const meta=unlinked(path.join(runs,entry.name,name));if(fs.existsSync(meta))selected.push('runs/'+entry.name+'/'+name);}
  }
  const directory='migrations/'+migration+'/attempt-'+crypto.randomUUID(),files=[];
  fs.mkdirSync(unlinked(path.join(root,directory)),{recursive:true});
  for(const rel of selected.sort()){
    const source=unlinked(path.join(rel.startsWith('runs/')?cwd:root,rel)),destination=unlinked(path.join(root,directory,rel)),bytes=fs.readFileSync(source);
    fs.mkdirSync(path.dirname(destination),{recursive:true});copyFile(source,destination,fs.constants.COPYFILE_EXCL);
    const copied=fs.readFileSync(destination);
    if(hash(copied)!==hash(bytes))throw Error('Metadata changed during backup; recovery was not started');
    files.push({path:rel,sha256:hash(bytes),bytes:bytes.length});
  }
  const record={version:1,status:'complete',createdAt:new Date().toISOString(),directory,files,restore:'manual_review_only_no_automatic_overwrite'};
  saveRecord(manifest,record);return record;
}
