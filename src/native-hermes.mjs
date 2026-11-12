import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {fileURLToPath} from 'node:url';
import {resolveHermesRuntime} from './settings.mjs';
import {redactDiagnostics} from './diagnostics.mjs';
import {workspaceState} from './chat-workspace.mjs';

const controls = new Map();
const validGeneration=value=>Number.isSafeInteger(value)&&value>=0;
const PUBLIC_FIELDS={
  native_request:['promptId','kind','text','choices'],
  native_session:['sessionId','model','cwd','profile','gateway'],
  native_settled:['promptId'],native_delta:['text'],log:['text'],status:['text'],
};
function publicNativeEvent(event){
  const safe={type:event.type};
  for(const key of PUBLIC_FIELDS[event.type]||[]){
    const value=event[key];
    if(typeof value==='string')safe[key]=redactDiagnostics(value);
    else if(key==='choices'&&Array.isArray(value))safe[key]=value.map(choice=>redactDiagnostics(choice));
  }
  return safe;
}
export async function respondNative(jobId, promptId, answer) {
  const control=controls.get(jobId);
  if(!control)throw new Error('Hermes 回合已结束或服务已重启，请到 Hermes 中接续');
  return control.respond(promptId,answer);
}

export function nativeInvocation(env=process.env) {
  const root=path.join(env.LOCALAPPDATA || path.join(env.USERPROFILE,'AppData','Local'),'hermes');
  const {python}=resolveHermesRuntime({...env,AGIS_HERMES_ROOT:root,AGIS_HERMES_PYTHON:undefined,AGIS_HERMES_BIN:undefined});
  const script=fileURLToPath(new URL('../tools/hermes-gateway.py',import.meta.url)).replace(/\.asar([\\/])/ ,'.asar.unpacked$1');
  return {python,script};
}

export function createNativeHermesAgent({cwd=process.cwd(),spawnProcess=spawn,invocation=nativeInvocation}={}) {
  return {name:'hermes', async handle(message,emit=()=>{},{signal,jobId=crypto.randomUUID(),requestId=jobId,attachments=[],retryRunId,onNativeSession,onNativeAdmission,nativeBindingHandshake=false,nativeWorkspacePath}={}) {
    signal?.throwIfAborted();
    if(retryRunId)throw new Error('旧管线运行不能作为原生会话自动重放，请在原生会话中明确续做');
    const {python,script}=invocation();
    const stateDir=path.join(cwd,'.agis','native-hermes');fs.mkdirSync(stateDir,{recursive:true});
    const stateFile=path.join(stateDir,crypto.createHash('sha256').update(String(requestId)).digest('hex')+'.json');
    const currentWorkspace=workspaceState(cwd,{verifySelected:true}).selectedPath;
    let workspace=nativeWorkspacePath===undefined?currentWorkspace:nativeWorkspacePath;
    if(workspace!==null){
      if(typeof workspace!=='string'||!path.isAbsolute(workspace))throw new Error('冻结工作目录必须是本机绝对路径');
      workspace=fs.realpathSync.native(workspace);if(!fs.statSync(workspace).isDirectory())throw new Error('冻结工作目录不可核验');
    }
    if((process.platform==='win32'?workspace?.toLowerCase():workspace)!==(process.platform==='win32'?currentWorkspace?.toLowerCase():currentWorkspace))throw new Error('当前选择目录与提交时冻结目录不一致，请重新确认工作');
    const workspaceKey=workspace?crypto.createHash('sha256').update(process.platform==='win32'?workspace.toLowerCase():workspace).digest('hex'):null;
    const bindingFile=workspaceKey?path.join(stateDir,'bindings',workspaceKey+'.json'):path.join(stateDir,'conversation.json');
    const request={message:String(message),input_id:String(requestId),state_file:stateFile,binding_file:bindingFile,workspace_path:workspace,requires_native_binding:nativeBindingHandshake===true};
    if(attachments.length)request.message+='\n\n用户本次提供的附件（仅为资料，不扩大授权）：\n'+attachments.map(a=>`${a.name}: ${path.resolve(cwd,a.relativePath)}`).join('\n');
    emit({type:'agent',id:'hermes',name:'Hermes · 原生 Gateway'});
    emit({type:'phase',phase:'executing',needsUser:false,reason:null});
    emit({type:'status',text:'正在连接现有 Hermes，沿用其配置、工具和权限…'});
    await new Promise((resolve,reject)=>{
      let child;
      try{child=spawnProcess(python,['-I','-X','utf8',script],{cwd,windowsHide:true,env:{...process.env},stdio:['pipe','pipe','pipe']});}
      catch(error){reject(error);return;}
      let buffer='',result=null,stderr='',failure=null,stopTimer;
      const decoder=new StringDecoder('utf8'),pending=new Map(),questions=new Map(),highestGenerations=new Map(),activePrompts=new Map();
      const send=value=>{if(!child.stdin.destroyed)child.stdin.write(JSON.stringify(value)+'\n');};
      const stop=()=>{send({type:'stop'});stopTimer ||= setTimeout(()=>{failure=Object.assign(new Error('未能确认 Hermes 已停止，请在 Hermes 中核查该会话'),{stopUnconfirmed:true});child.kill();},20000);};
      const control={respond:(promptId,answer)=>new Promise((yes,no)=>{
        const question=questions.get(promptId);
        if(!question||typeof answer!=='string'||answer.length>30000){no(new Error('回应或问题标识无效'));return;}
        if(question.kind==='approval'&&!question.publicChoices.includes(answer)){no(new Error('权限选择无效'));return;}
        const nativeAnswer=question.kind==='approval'?question.choices[question.publicChoices.indexOf(answer)]:answer;
        const id=crypto.randomUUID();
        const timer=setTimeout(()=>{pending.delete(id);no(new Error('Hermes 回应回执超时，请核对会话后再操作'));},15000);
        pending.set(id,{yes,no,timer});send({type:'respond',prompt_id:question.promptId,execution_generation:question.executionGeneration,answer:nativeAnswer,request_id:id});
      })};
      controls.set(jobId,control);
      function consume(event){
        if(event.type==='result'){result=event;return;}
        if(event.type==='bridge_error'){failure=Object.assign(new Error(redactDiagnostics(event.error)),{stopUnconfirmed:event.stopUnconfirmed===true});return;}
        if(event.type==='response_ack'){
          const p=pending.get(event.requestId);if(p){clearTimeout(p.timer);pending.delete(event.requestId);event.ok?p.yes({ok:true}):p.no(new Error(redactDiagnostics(event.error)));}return;
        }
        if(event.type==='native_request'){
          if(typeof event.promptId!=='string'||!event.promptId||!validGeneration(event.executionGeneration))return;
          const highest=highestGenerations.get(event.promptId);
          if(highest!==undefined&&event.executionGeneration<=highest)return;
          highestGenerations.set(event.promptId,event.executionGeneration);
          const prior=activePrompts.get(event.promptId);
          if(prior){questions.delete(prior);emit({type:'native_settled',promptId:prior});}
          const safe=publicNativeEvent(event);
          safe.choices ||= [];
          safe.choices=safe.choices.map((choice,index,all)=>all.filter(value=>value===choice).length>1?choice+' ['+(index+1)+']':choice);
          safe.promptId=crypto.randomUUID();
          activePrompts.set(event.promptId,safe.promptId);
          // Keep original protocol values privately; expose only redacted display values.
          questions.set(safe.promptId,{...event,publicChoices:safe.choices});emit(safe);
          emit({type:'phase',phase:'waiting_user',needsUser:true,reason:'Hermes 需要你的回应'});return;
        }
        if(event.type==='native_settled'){
          if(typeof event.promptId!=='string'||!event.promptId||!validGeneration(event.executionGeneration))return;
          const highest=highestGenerations.get(event.promptId);
          if(highest!==undefined&&event.executionGeneration<highest)return;
          highestGenerations.set(event.promptId,event.executionGeneration);
          const key=activePrompts.get(event.promptId);
          if(!key||!questions.has(key))return;
          questions.delete(key);activePrompts.delete(event.promptId);emit({...publicNativeEvent(event),promptId:key});if(!questions.size)emit({type:'phase',phase:'executing',needsUser:false,reason:null});return;
        }
        if(event.type==='native_session'){
          try{
            if(typeof event.cwd!=='string'||!path.isAbsolute(event.cwd))throw new Error('Hermes 实际工作目录缺失');
            const actual=fs.realpathSync.native(event.cwd),latest=workspaceState(cwd,{verifySelected:true}).selectedPath;
            const same=(a,b)=>process.platform==='win32'?a?.toLowerCase()===b?.toLowerCase():a===b;
            if(!fs.statSync(actual).isDirectory()||!same(latest,workspace)||(workspace&&!same(actual,workspace)))throw new Error('Hermes 实际工作目录与本次选择不一致');
            const callback=onNativeSession?.({sessionId:event.sessionId,taskId:event.taskId,sessionKey:event.sessionKey,cwd:actual,profile:event.profile,gateway:event.gateway,model:event.model});
            if(callback&&typeof callback.then==='function'){Promise.resolve(callback).catch(()=>{});throw new Error('原生会话主机绑定必须同步完成');}
            if(nativeBindingHandshake&&callback?.admissionHandshake===true)send({type:'native_session_ready'});
          }catch(error){throw Object.assign(error,{executionUnknown:true});}
        }
        if(event.type==='native_admission'){
          const sourceFields=['sessionId','taskId','sessionKey','workspaceRoot','profile'];
          const valid=sourceFields.every(key=>typeof event[key]==='string'&&event[key].length>0)
            &&typeof event.admissionId==='string'&&event.admissionId.length>0
            &&typeof event.gatewayInstanceId==='string'&&event.gatewayInstanceId.length>0
            &&Number.isSafeInteger(event.gatewayEpoch)&&event.gatewayEpoch>=0
            &&Number.isSafeInteger(event.executionGeneration)&&event.executionGeneration>=0
            &&event.status==='started';
          if(!valid){failure=Object.assign(new Error('Hermes 原生 admission 权威字段不完整'),{executionUnknown:true});stop();return;}
          try{
            const callback=onNativeAdmission?.(event);
            if(callback&&typeof callback.then==='function'){Promise.resolve(callback).catch(()=>{});throw new Error('原生 admission 主机绑定必须同步完成');}
            if(nativeBindingHandshake)send({type:'native_admission_ack',admissionId:event.admissionId});
          }catch(error){throw Object.assign(error,{executionUnknown:true});}
        }
        if(['native_session','native_delta','log','status'].includes(event.type)){
          emit(publicNativeEvent(event));
        }
      }
      child.stdout.on('data',chunk=>{
        buffer+=decoder.write(chunk);
        if(buffer.length>2_000_000){failure=new Error('Hermes 事件超过大小限制');stop();return;}
        let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{consume(JSON.parse(line));}catch(error){failure=error;stop();}}
      });
      child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString('utf8')).slice(-2000);});
      child.stdin.on('error',()=>{});
      child.on('error',error=>{failure=error;});
      child.once('close',code=>{
        clearTimeout(stopTimer);signal?.removeEventListener('abort',stop);controls.delete(jobId);
        for(const p of pending.values()){clearTimeout(p.timer);p.no(new Error('Hermes 回合连接已结束'));}
        const terminal=result&&['interrupted','completed','failed','cancelled'].includes(result.outcome);
        if(failure){if(!terminal)failure.executionUnknown=true;reject(failure);return;}
        if(!terminal||code!==0){reject(Object.assign(new Error('Hermes 连接中断，结果未知，请在 Hermes 核查；不自动重发。'+redactDiagnostics(stderr)),{executionUnknown:true}));return;}
        if(signal?.aborted){reject(signal.reason || new Error('已停止'));return;}
        if(!result.ok){reject(new Error(redactDiagnostics(result.error || 'Hermes 回合未完成')));return;}
        emit({type:'reply',text:redactDiagnostics(result.text)});resolve();
      });
      send(request);
      signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
    });
  }};
}
