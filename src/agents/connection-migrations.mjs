import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {writeJson} from '../store.mjs';
import {connectionError,validateConnection} from './connection-contract.mjs';

const sha=value=>createHash('sha256').update(typeof value==='string'||Buffer.isBuffer(value)?value:JSON.stringify(value)).digest('hex');
const serialized=record=>JSON.stringify(record,null,2);
const busy=()=>connectionError('connection_store_busy','Connection update owner is active or cannot be verified');
function readBytes(file) {
  try{return fs.readFileSync(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}
}
function parse(bytes) {
  try {
    const value=JSON.parse(bytes.toString('utf8'));
    const fields=value.schemaVersion===1?['schemaVersion','connections']:['schemaVersion','connections','quarantined'];
    if(![1,2].includes(value.schemaVersion)||!Array.isArray(value.connections)||
      Object.keys(value).some(key=>!fields.includes(key))||
      (value.schemaVersion===2&&value.quarantined!==undefined&&!Array.isArray(value.quarantined)))
      throw new Error('Invalid envelope');
    return value;
  } catch {throw connectionError('connection_store_corrupt','Connection store is corrupt or unsupported; original retained');}
}
function isolate(record) {
  const counts=new Map();
  for(const entry of record.connections)if(typeof entry?.id==='string') counts.set(entry.id,(counts.get(entry.id)??0)+1);
  const connections=[],quarantined=(record.quarantined??[]).map((item,index)=>{
    if(item&&typeof item==='object'&&!Array.isArray(item)&&
      Number.isSafeInteger(item.index)&&item.index>=0&&
      (item.id===null||typeof item.id==='string')&&typeof item.reasonCode==='string'&&
      item.reasonCode&&Object.hasOwn(item,'entry'))return structuredClone(item);
    return {index,id:null,reasonCode:'invalid_quarantine_record',entry:structuredClone(item)};
  });
  record.connections.forEach((entry,index)=>{
    try {
      validateConnection(entry);
      if(!entry.id||!Number.isSafeInteger(entry.revision)||entry.revision<1||!entry.createdAt||!entry.updatedAt)
        throw connectionError('invalid_persisted_identity','Invalid persisted identity');
      if(counts.get(entry.id)>1) throw connectionError('duplicate_connection_id','Duplicate connection identity');
      if(quarantined.some(item=>item.id===entry.id)) throw connectionError('quarantined_connection_id','Identity conflicts with a quarantined record');
      connections.push(entry);
    } catch(error) {
      quarantined.push({index,id:typeof entry?.id==='string'?entry.id:null,
        reasonCode:error.code??'invalid_connection',entry:structuredClone(entry)});
    }
  });
  return {...record,connections,...(record.schemaVersion===2||quarantined.length?{quarantined}:{})};
}
function ownerStatus(owner) {
  try {process.kill(owner.pid,0);return 'alive';}
  catch(error){return error.code==='ESRCH'?'dead':'unknown';}
}

/** Recovery is local metadata reconciliation; this module never launches an Agent. */
export function createConnectionPersistence({directory,now=()=>new Date(),recoveryFault=()=>{},lockOwnerStatus=ownerStatus}={}) {
  const file=path.join(directory,'connections.json'),lock=path.join(directory,'connections.lock');
  const migration=path.join(directory,'migration'),journalFile=path.join(migration,'v1-to-v2.json');
  const backupFile=path.join(migration,'connections.v1.backup.json');
  function journal() {
    const bytes=readBytes(journalFile);
    if(!bytes)return null;
    try {
      const value=JSON.parse(bytes.toString('utf8'));
      if(value.schemaVersion!==1||value.migrationId!=='connections-v1-to-v2'||
        !/^[a-f0-9]{64}$/.test(value.sourceHash)||!/^[a-f0-9]{64}$/.test(value.targetHash)||
        !Array.isArray(value.items)||!['prepared','applied','complete','rolling_back','rolled_back'].includes(value.state))throw new Error();
      return value;
    } catch {throw connectionError('connection_migration_corrupt','Migration journal is corrupt; original retained');}
  }
  function withLock(change) {
    fs.mkdirSync(directory,{recursive:true});
    let fd;
    const owner={schemaVersion:1,pid:process.pid,ownerToken:randomUUID(),
      processStartedAt:new Date(Date.now()-process.uptime()*1000).toISOString()};
    try {fd=fs.openSync(lock,'wx',0o600);}
    catch(error) {
      if(error.code!=='EEXIST')throw error;
      const bytes=readBytes(lock);
      let previous;
      try{previous=JSON.parse(bytes?.toString('utf8')??'');}catch{throw busy();}
      if(previous.schemaVersion!==1||!Number.isSafeInteger(previous.pid)||previous.pid<=0||
        typeof previous.ownerToken!=='string'||!previous.ownerToken||lockOwnerStatus(previous)!=='dead')throw busy();
      // Recheck owner bytes and file identity immediately before stale removal.
      const before=fs.statSync(lock);
      const latest=readBytes(lock),after=fs.statSync(lock);
      if(!latest?.equals(bytes)||before.ino!==after.ino||before.birthtimeMs!==after.birthtimeMs)throw busy();
      fs.unlinkSync(lock);
      try{fd=fs.openSync(lock,'wx',0o600);}catch(retry){if(retry.code==='EEXIST')throw busy();throw retry;}
    }
    try {
      fs.writeFileSync(fd,JSON.stringify(owner));
      return change();
    } finally {
      fs.closeSync(fd);
      try {
        const current=JSON.parse(fs.readFileSync(lock,'utf8'));
        if(current.ownerToken===owner.ownerToken)fs.unlinkSync(lock);
      } catch {}
    }
  }
  function finishRollback(log,bytes) {
    const backup=readBytes(backupFile);
    if(!backup||sha(backup)!==log.sourceHash)
      throw connectionError('connection_migration_corrupt','Migration backup changed; original retained');
    if(sha(bytes)!==log.sourceHash) {
      if(sha(bytes)!==log.targetHash)
        throw connectionError('connection_migration_conflict','Rollback metadata changed; original retained');
      const temporary=file+'.rollback-'+randomUUID();
      recoveryFault('before_rollback_replace');
      try{fs.writeFileSync(temporary,backup,{mode:0o600});fs.renameSync(temporary,file);}
      finally{try{fs.unlinkSync(temporary);}catch{}}
      recoveryFault('after_rollback_replace');
    }
    writeJson(journalFile,{...log,state:'rolled_back',rolledBackAt:now().toISOString()});
    return isolate(parse(backup));
  }
  function migrateLocked(bytes,record) {
    let log=journal();
    if(log?.state==='rolling_back')return finishRollback(log,bytes);
    if(log?.state==='rolled_back') {
      if(record.schemaVersion!==1||sha(bytes)!==log.sourceHash)
        throw connectionError('connection_migration_conflict','Rolled back metadata changed; explicit migration required');
      return isolate(record);
    }
    if(record.schemaVersion===2) {
      if(log&&log.state!=='complete') {
        // A successful replace can precede the final journal write. Never copy the
        // backup over a newer user revision while completing this journal.
        log={...log,state:'complete',completedAt:now().toISOString(),
          postMigrationChanges:sha(bytes)!==log.targetHash,
          items:log.items.map(item=>({...item,status:item.status==='quarantined'?'quarantined':'applied'}))};
        writeJson(journalFile,log);
      }
      return isolate(record);
    }
    if(log&&sha(bytes)!==log.sourceHash)
      throw connectionError('connection_migration_conflict','Migration source changed; original retained');
    const isolated=isolate(record);
    const next={schemaVersion:2,connections:isolated.connections,quarantined:isolated.quarantined??[]};
    fs.mkdirSync(migration,{recursive:true});
    const backup=readBytes(backupFile);
    if(backup&&!backup.equals(bytes))
      throw connectionError('connection_migration_conflict','Migration backup differs from source; original retained');
    if(!backup)fs.writeFileSync(backupFile,bytes,{flag:'wx',mode:0o600});
    recoveryFault('after_backup');
    if(!log) {
      log={schemaVersion:1,migrationId:'connections-v1-to-v2',sourceHash:sha(bytes),
        targetHash:sha(serialized(next)),backupFile:path.basename(backupFile),state:'prepared',
        startedAt:now().toISOString(),
        items:record.connections.map((entry,index)=>({index,id:entry?.id??null,
          beforeHash:sha(entry),afterHash:sha(entry),
          status:next.quarantined.some(item=>item.index===index)?'quarantined':'pending'}))};
      writeJson(journalFile,log);
    }
    recoveryFault('after_journal');
    writeJson(file,next);
    recoveryFault('after_replace');
    log={...log,state:'applied',items:log.items.map(item=>({...item,status:item.status==='quarantined'?'quarantined':'applied'}))};
    writeJson(journalFile,log);
    recoveryFault('before_complete');
    writeJson(journalFile,{...log,state:'complete',completedAt:now().toISOString()});
    return next;
  }
  function readLocked() {
    const bytes=readBytes(file);
    if(!bytes)return {schemaVersion:2,connections:[],quarantined:[]};
    return migrateLocked(bytes,parse(bytes));
  }
  function read() {
    const bytes=readBytes(file);
    if(!bytes)return {schemaVersion:2,connections:[],quarantined:[]};
    const record=parse(bytes);
    let log;
    try {log=journal();}
    catch(error) {if(record.schemaVersion===2&&error.code==='connection_migration_corrupt')return isolate(record);throw error;}
    if(record.schemaVersion===2&&(!log||log.state==='complete'))return isolate(record);
    if(record.schemaVersion===1&&log?.state==='rolled_back')return isolate(record);
    return withLock(()=>readLocked());
  }
  return {
    read,
    transact(change) {
      return withLock(()=>{
        const record=readLocked();
        if(journal()?.state==='rolled_back')throw connectionError('connection_store_rolled_back','Rolled back connections are read only');
        const result=change(record);
        writeJson(file,record);
        return structuredClone(result);
      });
    },
    diagnostics() {
      const record=read();
      let migration=null,migrationReasonCode=null;
      try {migration=journal();}catch(error){migrationReasonCode=error.code;}
      return {schemaVersion:record.schemaVersion,quarantined:(record.quarantined??[]).map(({entry,...item})=>item),
        migration,migrationReasonCode};
    },
    rollback({activeWork=null}={}) {
      if(activeWork!==false)return {status:'blocked',reasonCode:activeWork===true?
        'migration_rollback_active_work':'migration_rollback_reconciliation_required'};
      return withLock(()=>{
        const log=journal(),bytes=readBytes(file),backup=readBytes(backupFile);
        if(!log||!backup)return {status:'unavailable',reasonCode:'migration_backup_unavailable'};
        if(sha(backup)!==log.sourceHash)throw connectionError('connection_migration_corrupt','Migration backup changed; original retained');
        if(log.state==='rolled_back'&&bytes&&sha(bytes)===log.sourceHash)return {status:'rolled_back',reasonCode:null};
        if(!bytes||sha(bytes)!==log.targetHash)return {status:'conflict',reasonCode:'migration_rollback_conflict'};
        const intent={...log,state:'rolling_back'};
        writeJson(journalFile,intent);
        finishRollback(intent,bytes);
        return {status:'rolled_back',reasonCode:null};
      });
    },
  };
}
