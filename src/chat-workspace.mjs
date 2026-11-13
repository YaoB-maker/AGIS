import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {writeJson} from './store.mjs';
import {redactDiagnostics} from './diagnostics.mjs';

export function workspaceState(cwd) {
  const file=path.join(cwd,'.agis','native-hermes','workspace.json');
  let value={selectedPath:null,recent:[]};
  if(fs.existsSync(file)){
    const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    if((saved.selectedPath!==null&&typeof saved.selectedPath!=='string')||!Array.isArray(saved.recent))throw new Error('工作区记录损坏，未覆盖原记录');
    value=saved;
  }
  return {...value,pickerAvailable:process.platform==='win32'};
}

export function selectWorkspace(cwd,selectedPath) {
  const previous=workspaceState(cwd);
  if(selectedPath!==null){
    if(typeof selectedPath!=='string'||!path.isAbsolute(selectedPath)||/[\0\r\n]/.test(selectedPath))throw new Error('请选择一个完整的本机文件夹路径');
    const full=fs.realpathSync.native(selectedPath);
    if(!fs.statSync(full).isDirectory())throw new Error('工作区必须是文件夹');
    selectedPath=full;
  }
  const recent=selectedPath?[selectedPath,...previous.recent.filter(p=>p!==selectedPath)].slice(0,8):previous.recent;
  writeJson(path.join(cwd,'.agis','native-hermes','workspace.json'),{selectedPath,recent});
  return workspaceState(cwd);
}

let picking=false;
export async function pickWorkspace(initialPath,{spawnProcess=spawn}={}) {
  if(process.platform!=='win32')throw new Error('此系统请粘贴工作区路径');
  if(picking)throw new Error('文件夹选择窗口已经打开');
  picking=true;
  try{return await new Promise((resolve,reject)=>{
    const script=fileURLToPath(new URL('../tools/select-folder.ps1',import.meta.url));
    const child=spawnProcess('powershell.exe',['-NoLogo','-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',script],{windowsHide:true,env:{...process.env,AGIS_FOLDER_INITIAL:initialPath||''},stdio:['ignore','pipe','pipe']});
    let output='',error='';child.stdout.on('data',x=>{output+=x.toString('utf8');});
    child.stderr.on('data',x=>{error=(error+x.toString('utf8')).slice(-1500);});
    child.once('error',reject);child.once('close',code=>{
      if(code!==0){reject(new Error('无法打开文件夹选择器：'+redactDiagnostics(error)));return;}
      try{const result=JSON.parse(output.replace(/^\uFEFF/,'').trim());if(result.cancelled){resolve(null);return;}if(typeof result.path!=='string')throw new Error();resolve(result.path);}
      catch{reject(new Error('文件夹选择器未返回有效路径'));}
    });
  });}finally{picking=false;}
}

/** Validate a host-frozen selection before a native bridge can submit anything. */
export function assertWorkspaceBinding(cwd,binding) {
  const current=workspaceState(cwd).selectedPath;
  const expected=binding?.selectedPath;
  const same=(a,b)=>process.platform==='win32'&&typeof a==='string'&&typeof b==='string'?a.toLowerCase()===b.toLowerCase():a===b;
  if(!(expected===null||typeof expected==='string')||!same(current,expected))throw new Error('Native workspace selection changed');
  if(expected!==null){
    if(!path.isAbsolute(expected)||!same(fs.realpathSync.native(expected),expected)||!fs.statSync(expected).isDirectory())throw new Error('Native workspace identity changed');
  }
  return expected;
}
