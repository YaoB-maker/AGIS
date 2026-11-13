import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {connectionError} from './connection-contract.mjs';

/** Read-only candidate discovery. A result is not executable/handshake evidence. */
export function discoverCandidates({roots=[],pathEntries=(process.env.PATH??'').split(path.delimiter),catalog=[]}={}) {
  if(!Array.isArray(roots)||!Array.isArray(pathEntries)||!Array.isArray(catalog)||catalog.length>200)
    throw connectionError('invalid_catalog','Invalid discovery inputs');
  const fields=new Set(['id','displayName','command','args','driverId']);
  for(const entry of catalog) {
    if(!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).some(key=>!fields.has(key)))
      throw connectionError('invalid_catalog','Unknown catalog field');
    for(const [key,max] of [['id',100],['displayName',200],['driverId',64]]) {
      if(entry[key]!==undefined&&(typeof entry[key]!=='string'||!entry[key].trim()||entry[key].length>max||entry[key].includes('\0')))
        throw connectionError('invalid_catalog',`Catalog ${key} must be a bounded string`);
    }
    if(entry.id!==undefined&&!/^[a-z0-9][a-z0-9._-]*$/i.test(entry.id))
      throw connectionError('invalid_catalog','Catalog id has invalid characters');
    if(entry.driverId!==undefined&&!/^[a-z0-9][a-z0-9._-]*$/i.test(entry.driverId))
      throw connectionError('invalid_catalog','Catalog driverId has invalid characters');
    if(typeof entry.command!=='string'||!entry.command||entry.command.length>200||/[\\/\0]/.test(entry.command)||entry.command==='..')
      throw connectionError('invalid_catalog','Catalog command must be a file name');
    if(entry.args!==undefined&&(!Array.isArray(entry.args)||entry.args.length>64||entry.args.some(arg=>typeof arg!=='string'||arg.length>8192||arg.includes('\0'))))
      throw connectionError('invalid_catalog','Invalid catalog arguments');
  }
  const directories=[...new Set([...roots,...pathEntries].filter(value=>typeof value==='string'&&value.trim()).map(value=>path.resolve(value)))].slice(0,256);
  const seen=new Set(),result=[];
  for(const directory of directories)for(const entry of catalog) {
    // Catalogs may name the complete executable or a platform-independent stem.
    const names=path.extname(entry.command)?[entry.command]:[entry.command,`${entry.command}.exe`,`${entry.command}.cmd`,`${entry.command}.bat`];
    for(const name of names) {
      const file=path.join(directory,name);
      let canonical;
      try {if(!fs.statSync(file).isFile())continue;canonical=fs.realpathSync(file);}catch{continue;}
      const key=JSON.stringify([process.platform==='win32'?canonical.toLowerCase():canonical,entry.args??[]]);
      if(seen.has(key))continue;
      seen.add(key);
      result.push({candidateId:createHash('sha256').update(key).digest('hex'),displayName:entry.displayName??entry.id??entry.command,
        driverId:entry.driverId??'auto',transport:'stdio',launch:{executable:canonical,args:[...(entry.args??[])],envRefs:{}},
        evidenceLevel:'discovered',source:'local_filesystem'});
    }
  }
  return result;
}
