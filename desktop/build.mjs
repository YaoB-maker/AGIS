import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.dirname(here);
const cache=path.join(here,'.cache');
fs.mkdirSync(cache,{recursive:true});
const env={...process.env,NODE_USE_ENV_PROXY:process.env.NODE_USE_ENV_PROXY || '1',ELECTRON_CACHE:path.join(cache,'electron'),ELECTRON_BUILDER_CACHE:path.join(cache,'builder'),CSC_IDENTITY_AUTO_DISCOVERY:'false',TEMP:path.join(cache,'tmp'),TMP:path.join(cache,'tmp')};
if(!env.AGIS_ELECTRON_DIST && fs.existsSync(path.join(cache,'electron-dist','electron.exe'))) env.AGIS_ELECTRON_DIST=path.join(cache,'electron-dist');
fs.mkdirSync(env.TEMP,{recursive:true});
const result=spawnSync(process.execPath,[path.join(here,'node_modules/electron-builder/out/cli/cli.js'),'--projectDir',root,'--config',path.join(here,'electron-builder.cjs'),'--win','--publish','never',...process.argv.slice(2)],{cwd:root,env,stdio:'inherit',windowsHide:true});
if(result.error)throw result.error;
process.exitCode=result.status ?? 1;
