import { app, BrowserWindow, Menu, Tray, nativeImage, dialog, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectService, getJSON, resolveWorkspace, inside } from './runtime.mjs';
import { prepareExit } from './shutdown.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argument = name => {
  const prefix = `--${name}=`;
  return process.argv.find(value => value.startsWith(prefix))?.slice(prefix.length);
};
// Explicit override keeps automated verification data entirely inside the workspace.
if (argument('agis-user-data')) app.setPath('userData', path.resolve(argument('agis-user-data')));
const smokeDirectory = argument('agis-smoke-dir');
let window, tray, service, workspace, ownedJobs, exiting = false, exitPending = false;

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => showWindow());
  app.on('window-all-closed', () => {});
  app.on('activate', () => showWindow());
  app.on('before-quit', event => {
    if (!exiting) { event.preventDefault(); void requestExit(); }
  });
  app.whenReady().then(boot).catch(async error => {
    if (smokeDirectory) {
      fs.mkdirSync(smokeDirectory,{recursive:true});
      fs.writeFileSync(path.join(smokeDirectory,'error.json'),JSON.stringify({error:error.message}));
    }
    dialog.showErrorBox('AGIS 启动失败', error.message);
    exiting = true;
    if (service?.owned) service.server.close();
    app.quit();
  });
}

async function boot() {
  const settingsFile = path.join(app.getPath('userData'), 'desktop.json');
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(settingsFile,'utf8')); } catch { /* first launch */ }
  workspace = resolveWorkspace({packaged:app.isPackaged,userData:app.getPath('userData'),project,selected:argument('agis-workspace') || saved.workspace});
  if (app.isPackaged && inside(workspace, path.dirname(app.getAppPath()))) throw new Error('工作目录不能位于程序资源目录内，请使用 --agis-workspace=指定可写目录。');
  fs.mkdirSync(workspace,{recursive:true});
  process.chdir(workspace);
  const { loadEnv } = await import('../src/env.mjs');
  loadEnv(path.join(workspace,'.env.local'));
  const { startServer } = await import('../src/web/server.mjs');
  const { createJobs } = await import('../src/jobs.mjs');
  service = await connectService({workspace, start:options=>startServer({...options,createJobManager:jobOptions=>{
    ownedJobs=createJobs(jobOptions);
    return ownedJobs;
  }})});
  // Verify both reused and freshly started endpoints before loading any renderer.
  const identity = await getJSON(service.url+'/api/identity');
  const { matchesIdentity } = await import('./runtime.mjs');
  if (!matchesIdentity(identity,workspace)) throw new Error('AGIS 服务工作区身份核验失败。');
  // Native tray icon, generated from pixels rather than a remote asset.
  const pixels = Buffer.alloc(32*32*4);
  for (let y=0;y<32;y++) for (let x=0;x<32;x++) {
    const i=(y*32+x)*4;
    const letter=(x>=7&&x<=24&&y>=6&&y<=25)&&(y<=9||y>=15&&y<=18||x<=10||x>=21);
    pixels[i]=letter?255:160;pixels[i+1]=letter?255:94;pixels[i+2]=letter?255:38;pixels[i+3]=255;
  }
  tray = new Tray(nativeImage.createFromBitmap(pixels,{width:32,height:32}));
  tray.setToolTip('AGIS — 关闭窗口后工作继续运行');
  tray.on('double-click',showWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:'打开 AGIS',click:showWindow},
    {label:'打开工作目录',click:()=>shell.openPath(workspace)},
    {label:'退出 AGIS…',click:()=>void requestExit()}
  ]));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:'AGIS',submenu:[
      {label:'显示工作区路径',click:()=>dialog.showMessageBox({type:'info',message:workspace,detail:service.owned?'客户端管理的本地服务':'已核实工作区的共享服务'})},
      {label:'打开工作目录',click:()=>shell.openPath(workspace)},
      {label:'选择下次启动的工作目录…',click:async()=>{
        const result=await dialog.showOpenDialog({properties:['openDirectory','createDirectory'],defaultPath:workspace,title:'选择 AGIS 工作目录（下次启动生效）'});
        if(result.canceled)return;
        if(app.isPackaged&&inside(result.filePaths[0],path.dirname(app.getAppPath())))return dialog.showErrorBox('目录不可用','请选择程序资源目录以外的位置。');
        fs.mkdirSync(path.dirname(settingsFile),{recursive:true});
        fs.writeFileSync(settingsFile,JSON.stringify({workspace:result.filePaths[0]},null,2));
        await dialog.showMessageBox({message:'工作目录已保存，下次启动生效。当前工作继续运行。'});
      }},
      {type:'separator'}, {label:'退出 AGIS…',accelerator:'CommandOrControl+Q',click:()=>void requestExit()}
    ]},
    {label:'编辑',submenu:[{role:'undo'},{role:'redo'},{type:'separator'},{role:'cut'},{role:'copy'},{role:'paste'},{role:'selectAll'}]},
    {label:'视图',submenu:[{role:'reload'},{role:'resetZoom'},{role:'zoomIn'},{role:'zoomOut'}]}
  ]));
  createWindow();
  await window.loadURL(service.url);
  if(smokeDirectory) {
    fs.mkdirSync(smokeDirectory,{recursive:true});
    await new Promise(resolve=>setTimeout(resolve,1500));
    const visible = window.isVisible();
    const renderer = await window.webContents.executeJavaScript('({title:document.title,body:document.body.innerText.slice(0,300),node:typeof require,uploadAdd:!!document.getElementById("upload-add"),layoutReset:!!document.getElementById("layout-reset")})');
    fs.writeFileSync(path.join(smokeDirectory,'window.png'),(await window.webContents.capturePage()).toPNG());
    window.close();
    const hiddenOnClose=!window.isVisible();
    const aliveAfterClose=(await getJSON(service.url+'/api/identity')).workspace===identity.workspace;
    showWindow();
    const bridgeUnpacked=path.join(app.getAppPath()+'.unpacked','tools','hermes-main.py');
    fs.writeFileSync(path.join(smokeDirectory,'report.json'),JSON.stringify({packaged:app.isPackaged,appPath:app.getAppPath(),workspace,url:service.url,owned:service.owned,identity,visible,hiddenOnClose,aliveAfterClose,renderer,bridgeUnpacked,bridgeExists:fs.existsSync(bridgeUnpacked),webPreferences:window.webContents.getLastWebPreferences(),electron:process.versions.electron},null,2));
  }
}

function createWindow() {
  window = new BrowserWindow({width:1360,height:900,minWidth:900,minHeight:640,title:'AGIS',backgroundColor:'#f5f5f3',show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true,allowRunningInsecureContent:false}});
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  window.webContents.on('will-navigate',(event,url)=>{if(new URL(url).origin!==service.url)event.preventDefault();});
  window.webContents.on('will-redirect',(event,url)=>{if(new URL(url).origin!==service.url)event.preventDefault();});
  window.webContents.session.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  window.webContents.session.setPermissionCheckHandler(()=>false);
  window.once('ready-to-show',()=>window.show());
  window.on('close',event=>{if(!exiting){event.preventDefault();window.hide();}});
}

function showWindow(){if(!window)return;if(window.isMinimized())window.restore();window.show();window.focus();}

async function requestExit() {
  if(exitPending)return;
  exitPending=true;
  try {
    const ready=await prepareExit({service,jobs:ownedJobs,confirm:async()=>{
      const result=await dialog.showMessageBox({type:'warning',title:'工作仍在运行',message:'仍有活动工作。确认退出将请求停止工作，等待清理完成后退出。',buttons:['继续后台运行','停止工作并退出'],defaultId:0,cancelId:0,noLink:true});
      return result.response===1;
    }});
    if(!ready)return;
    exiting=true;
    if(service?.owned) {
      // jobs.close() runs from server close; do not touch reused/shared servers.
      service.server.close();
      service.server.closeAllConnections?.();
    }
    tray?.destroy();
    app.quit();
  } catch(error) {
    dialog.showErrorBox('AGIS 暂未退出',`工作清理未完成，请检查工作台。${error.message}`);
  } finally {exitPending=false;}
}
