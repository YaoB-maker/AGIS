import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.dirname(here);
const require=createRequire(import.meta.url);
const asar=require('@electron/asar');
const archive=path.join(root,'dist-desktop/win-unpacked/resources/app.asar');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
function walk(dir) {
  return fs.readdirSync(path.join(root,dir),{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(dir+'/'+entry.name):[dir+'/'+entry.name]);
}
const files=[...walk('src'),...walk('config'),'tools/hermes-main.py',...fs.readdirSync(here).filter(name=>name.endsWith('.mjs')).map(name=>'desktop/'+name)];
const manifest={generatedAt:new Date().toISOString(),files:{}};
for(const file of files) {
  const source=fs.readFileSync(path.join(root,file));
  const packed=asar.extractFile(archive,path.normalize(file));
  if(hash(source)!==hash(packed))throw Error(`Packaged source mismatch: ${file}`);
  manifest.files[file]=hash(source);
}
const unpacked=path.join(archive+'.unpacked','tools/hermes-main.py');
if(!fs.existsSync(unpacked)||hash(fs.readFileSync(unpacked))!==manifest.files['tools/hermes-main.py'])throw Error('Unpacked Python bridge missing/mismatched');
const entries=asar.listPackage(archive);
if(entries.some(name=>/(^|[\\/])\.env(?:\.|$)|[\\/]runs[\\/]|[\\/]\.agis[\\/]|[\\/]node_modules[\\/]/.test(name)))throw Error('Unexpected private/runtime data in archive');
const metadata=JSON.parse(asar.extractFile(archive,path.normalize('package.json')));
if(metadata.main!=='desktop/main.mjs')throw Error('Wrong packaged entry point');
const exe=path.join(root,'dist-desktop/AGIS-0.1.0-win-x64-portable.exe');
manifest.exe={bytes:fs.statSync(exe).size,sha256:hash(fs.readFileSync(exe))};
if(manifest.exe.bytes<10_000_000)throw Error('Portable executable unexpectedly small');
fs.writeFileSync(path.join(root,'dist-desktop/source-manifest.json'),JSON.stringify(manifest,null,2));
console.log(`Verified ${files.length} packaged source files, unpacked bridge, private-data exclusions; portable ${manifest.exe.bytes} bytes SHA256 ${manifest.exe.sha256}`);
