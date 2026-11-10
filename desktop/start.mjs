import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const here=path.dirname(fileURLToPath(import.meta.url));
const env={...process.env,NODE_USE_ENV_PROXY:process.env.NODE_USE_ENV_PROXY || '1',ELECTRON_CACHE:path.join(here,'.cache/electron')};
const local=path.join(here,'.cache/electron-dist/electron.exe');
const executable=fs.existsSync(local)?local:createRequire(import.meta.url)('electron');
const child=spawn(executable,[here,...process.argv.slice(2)],{env,stdio:'inherit',windowsHide:false});
child.on('error',error=>{console.error(error.message);process.exitCode=1;});
child.on('exit',code=>{process.exitCode=code ?? 1;});
