import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {writeJson} from '../store.mjs';
import {connectionError,validateConnection,validateConnectionInput} from './connection-contract.mjs';

export function createConnectionStore({cwd=process.cwd(),now=()=>new Date()}={}) {
  const directory=path.join(path.resolve(cwd),'.agis','agent-connections');
  const file=path.join(directory,'connections.json'),lock=path.join(directory,'connections.lock');
  function read() {
    let content;
    try {content=fs.readFileSync(file,'utf8');}
    catch(error) {if(error.code==='ENOENT')return {schemaVersion:1,connections:[]};throw error;}
    try {
      const record=JSON.parse(content);
      if(record.schemaVersion!==1||!Array.isArray(record.connections)||Object.keys(record).some(key=>!['schemaVersion','connections'].includes(key))) throw new Error('Invalid store schema');
      const ids=new Set();
      for(const entry of record.connections){
        validateConnection(entry);
        if(!entry.id||!entry.revision||!entry.createdAt||!entry.updatedAt||ids.has(entry.id))throw new Error('Invalid persisted identity');
        ids.add(entry.id);
      }
      return record;
    } catch {throw connectionError('connection_store_corrupt','Connection store is corrupt or unsupported; original retained');}
  }
  function transact(change) {
    fs.mkdirSync(directory,{recursive:true});
    let fd;
    try {fd=fs.openSync(lock,'wx',0o600);}
    catch(error){if(error.code==='EEXIST')throw connectionError('connection_store_busy','Another connection update is in progress');throw error;}
    try {const record=read(),result=change(record);writeJson(file,record);return structuredClone(result);}
    finally {fs.closeSync(fd);fs.unlinkSync(lock);}
  }
  function find(record,id) {
    const entry=record.connections.find(item=>item.id===id);
    if(!entry)throw connectionError('connection_not_found','Unknown connection');
    return entry;
  }
  function edit(id,expectedRevision,change) {
    return transact(record=>{
      const entry=find(record,id);
      if(entry.deletedAt)throw connectionError('connection_deleted','Connection was deleted');
      if(entry.revision!==expectedRevision)throw connectionError('revision_conflict','Connection revision changed');
      const next=change(entry);
      next.revision=entry.revision+1;next.updatedAt=now().toISOString();
      validateConnection(next);
      record.connections[record.connections.indexOf(entry)]=next;
      return next;
    });
  }
  function checkedProbeEvidence(value) {
    if(!value||typeof value!=='object'||Array.isArray(value))
      throw connectionError('invalid_probe','Probe evidence must be an object');
    return structuredClone(value);
  }
  function userFields(entry) {
    const {id,revision,capabilities,probeEvidence:previous,createdAt,updatedAt,deletedAt,...fields}=entry;
    return fields;
  }
  function mergeLaunch(current,next) {
    if(!current||!next||typeof next!=='object'||Array.isArray(next)) return next;
    if(!Object.hasOwn(next,'envRefs')) return {...next,envRefs:structuredClone(current.envRefs??{})};
    return next;
  }
  return {
    createConnection(input) {
      const checked=validateConnectionInput(input);
      return transact(record=>{
        const timestamp=now().toISOString();
        const entry={...checked,id:randomUUID(),revision:1,capabilities:{},probeEvidence:null,createdAt:timestamp,updatedAt:timestamp,deletedAt:null};
        record.connections.push(entry);return entry;
      });
    },
    createConnectionWithProbe(input,evidence) {
      const checked=validateConnectionInput(input),probe=checkedProbeEvidence(evidence);
      return transact(record=>{
        const timestamp=now().toISOString();
        const entry={...checked,id:randomUUID(),revision:1,capabilities:{},probeEvidence:probe,
          createdAt:timestamp,updatedAt:timestamp,deletedAt:null};
        record.connections.push(entry);return entry;
      });
    },
    updateConnection(id,expectedRevision,patch) {
      if(!patch||typeof patch!=='object'||Array.isArray(patch))throw connectionError('invalid_connection','Patch must be an object');
      for(const key of Object.keys(patch))if(['id','revision','capabilities','probeEvidence','createdAt','updatedAt','deletedAt'].includes(key))
        throw connectionError('invalid_connection',`Host-owned field: ${key}`);
      return edit(id,expectedRevision,entry=>{
        const {id:storedId,revision,capabilities,probeEvidence,createdAt,updatedAt,deletedAt,...userFields}=entry;
        const merged={...userFields,...patch};
        if(Object.hasOwn(patch,'launch')) merged.launch=mergeLaunch(userFields.launch,patch.launch);
        // JSON clients express deletion with null, since undefined cannot cross JSON.
        for(const key of ['launch','endpoint','profileRef','credentialRef','driverVersion'])
          if(merged[key]===null)delete merged[key];
        const checked=validateConnectionInput(merged);
        return {...checked,id:storedId,revision,capabilities:{},probeEvidence:null,createdAt,updatedAt,deletedAt};
      });
    },
    updateConnectionWithProbe(id,expectedRevision,patch,evidence) {
      if(!patch||typeof patch!=='object'||Array.isArray(patch))
        throw connectionError('invalid_connection','Patch must be an object');
      for(const key of Object.keys(patch))if(['id','revision','capabilities','probeEvidence','createdAt','updatedAt','deletedAt'].includes(key))
        throw connectionError('invalid_connection',`Host-owned field: ${key}`);
      const probe=checkedProbeEvidence(evidence);
      return edit(id,expectedRevision,entry=>{
        const fields=userFields(entry);
        const merged={...fields,...patch};
        if(Object.hasOwn(patch,'launch')) merged.launch=mergeLaunch(fields.launch,patch.launch);
        for(const key of ['launch','endpoint','profileRef','credentialRef','driverVersion'])
          if(merged[key]===null)delete merged[key];
        const checked=validateConnectionInput(merged);
        return {...checked,id:entry.id,revision:entry.revision,capabilities:{},probeEvidence:probe,
          createdAt:entry.createdAt,updatedAt:entry.updatedAt,deletedAt:entry.deletedAt};
      });
    },
    disableConnection(id,revision) {return edit(id,revision,entry=>({...entry,enabled:false}));},
    removeConnection(id,revision) {return edit(id,revision,entry=>({...entry,enabled:false,deletedAt:now().toISOString()}));},
    attachProbeEvidence(id,expectedRevision,evidence) {
      const probe=checkedProbeEvidence(evidence);
      return edit(id,expectedRevision,entry=>{
        const {id:storedId,revision,capabilities,probeEvidence:previous,createdAt,updatedAt,deletedAt,...userFields}=entry;
        const checked=validateConnectionInput(userFields);
        return {...checked,id:storedId,revision,capabilities:{},probeEvidence:probe,createdAt,updatedAt,deletedAt};
      });
    },
    getConnection(id) {return structuredClone(find(read(),id));},
    listConnections({includeDeleted=false}={}) {return structuredClone(read().connections.filter(entry=>includeDeleted||!entry.deletedAt));},
  };
}
