import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {digest,unlinked,saveRecord} from './project-store.mjs';

export function createRehearsalProjects({controlRoot,requestId}){
 const home=unlinked(path.join(os.tmpdir(),'agis-rehearsal-'+digest([controlRoot,requestId]).slice(0,24)));fs.mkdirSync(home,{recursive:true});const gitConfig=path.join(home,'empty.gitconfig');if(!fs.existsSync(gitConfig))fs.writeFileSync(gitConfig,'');
 return ['tasks','reports'].map(kind=>{
  const root=path.join(home,kind);unlinked(root);
  if(!fs.existsSync(root)){
   fs.mkdirSync(root);fs.writeFileSync(path.join(root,'.gitignore'),'.agis/\nruns/\nnode_modules/\n.env*\n');
   fs.writeFileSync(path.join(root,'README.md'),`# AGIS ${kind} 演练\n独立的零依赖Node.js项目。只在此演练目录开发，不访问其他业务目录。\n入口app.mjs读取PORT和HOST。\n`);
   fs.writeFileSync(path.join(root,'app.mjs'),"import http from 'node:http';\nhttp.createServer((req,res)=>{res.setHeader('Content-Type','text/plain; charset=utf-8');res.end('AGIS rehearsal: pending implementation');}).listen(Number(process.env.PORT||0),process.env.HOST||'127.0.0.1');\n");
   const git=args=>execFileSync('git',args,{cwd:root,windowsHide:true,stdio:'pipe',env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k))),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:gitConfig}});
   git(['init','--quiet']);git(['add','--','README.md','.gitignore','app.mjs']);git(['-c','user.name=AGIS Rehearsal','-c','user.email=rehearsal@localhost','-c','core.hooksPath=','commit','--quiet','-m','Local rehearsal baseline']);
  }
  const goal=kind==='tasks'?'实现可本机运行的任务管理网页，支持添加、完成和筛选任务，并提供自动化验证':'实现可本机运行的数据统计和报告工具，校验数字输入并用网页展示统计结果，提供自动化验证';
  return {name:kind==='tasks'?'演练 · 任务管理网页':'演练 · 统计报告工具',root,rehearsal:{kind,goalSpec:{goal,acceptance:kind==='tasks'?['网页可打开并添加、完成、筛选任务','Node测试通过，运行入口读取PORT且只监听本机']:['有效数字输入统计正确，非法输入有明确错误','网页可展示统计报告，Node测试通过，入口读取PORT'],allowedPaths:['app.mjs','lib','tests'],adapters:['claude'],budget:{maxActiveMs:3600000,maxCalls:20}}}};
 });
}
