import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {fileURLToPath} from 'node:url';
import {resolveHermesRuntime} from './settings.mjs';
import {redactDiagnostics} from './diagnostics.mjs';
import {workspaceState,assertWorkspaceBinding} from './chat-workspace.mjs';

const controls = new Map();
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
  return {name:'hermes', async handle(message,emit=()=>{},{signal,jobId=crypto.randomUUID(),requestId=jobId,attachments=[],retryRunId,onNativeSession,onNativeAdmission,nativeBindingHandshake=false,workspaceBinding}={}) {
    signal?.throwIfAborted();
    if(retryRunId)throw new Error('旧管线运行不能作为原生会话自动重放，请在原生会话中明确续做');
    const {python,script}=invocation();
    const stateDir=path.join(cwd,'.agis','native-hermes');fs.mkdirSync(stateDir,{recursive:true});
    const stateFile=path.join(stateDir,crypto.createHash('sha256').update(String(requestId)).digest('hex')+'.json');
    const workspace=workspaceBinding?assertWorkspaceBinding(cwd,workspaceBinding):workspaceState(cwd).selectedPath;
    const workspaceKey=workspace?crypto.createHash('sha256').update(process.platform==='win32'?workspace.toLowerCase():workspace).digest('hex'):null;
    const bindingFile=workspaceKey?path.join(stateDir,'bindings',workspaceKey+'.json'):path.join(stateDir,'conversation.json');
    const request={message:String(message),input_id:String(requestId),state_file:stateFile,binding_file:bindingFile,workspace_path:workspace};
    if(nativeBindingHandshake)request.requires_native_binding=true;
    if(attachments.length)request.message+='\n\n用户本次提供的附件（仅为资料，不扩大授权）：\n'+attachments.map(a=>`${a.name}: ${path.resolve(cwd,a.relativePath)}`).join('\n');
    emit({type:'agent',id:'hermes',name:'Hermes · 原生 Gateway'});
    emit({type:'phase',phase:'executing',needsUser:false,reason:null});
    emit({type:'status',text:'正在连接现有 Hermes，沿用其配置、工具和权限…'});
    await new Promise((resolve,reject)=>{
      let child;
      try{child=spawnProcess(python,['-I','-X','utf8',script],{cwd,windowsHide:true,env:{...process.env},stdio:['pipe','pipe','pipe']});}
      catch(error){reject(error);return;}
      let buffer='',result=null,stderr='',failure=null,stopTimer;
      const decoder=new StringDecoder('utf8'),pending=new Map(),questions=new Map();let gapPending=false;
      const send=value=>{if(!child.stdin.destroyed)child.stdin.write(JSON.stringify(value)+'\n');};
      const stop=()=>{send({type:'stop'});stopTimer ||= setTimeout(()=>{failure=Object.assign(new Error('未能确认 Hermes 已停止，请在 Hermes 中核查该会话'),{stopUnconfirmed:true});child.kill();},20000);};
      const control={respond:(promptId,answer)=>new Promise((yes,no)=>{
        const question=questions.get(promptId);
        if(gapPending){no(new Error('Hermes 事件缺口尚未核实，请刷新原会话'));return;}
        if(!question||typeof answer!=='string'||answer.length>30000){no(new Error('回应或问题标识无效'));return;}
        if(question.kind==='approval'&&!question.choices.includes(answer)){no(new Error('权限选择无效'));return;}
        const id=crypto.randomUUID();
        const timer=setTimeout(()=>{pending.delete(id);no(new Error('Hermes 回应回执超时，请核对会话后再操作'));},15000);
        pending.set(id,{yes,no,timer});send({type:'respond',prompt_id:promptId,answer,request_id:id,admission_id:question.admissionId,execution_generation:question.executionGeneration});
      })};
      controls.set(jobId,control);
      function consume(event){
        if(event.type==='native_session' && onNativeSession){
          if(typeof event.cwd!=='string'||!path.isAbsolute(event.cwd))throw new Error('Native workspace is missing');
          const actual=fs.realpathSync(event.cwd);
          if(workspace && (process.platform==='win32'?actual.toLowerCase()!==workspace.toLowerCase():actual!==workspace))throw new Error('Native workspace changed');
          const result=onNativeSession({...event,cwd:actual});
          if(result?.then)throw new Error('Native binding callback must be synchronous');
          if(nativeBindingHandshake && result?.admissionHandshake===true)send({type:'native_session_ready'});
        }
        if(event.type==='native_admission'){
          const result=onNativeAdmission?.(event);
          if(result?.then)throw new Error('Native admission callback must be synchronous');
          if(nativeBindingHandshake)send({type:'native_admission_ack',admissionId:event.admissionId});
          return;
        }
        if(event.type==='result'){result=event;return;}
        if(event.type==='bridge_error'){failure=Object.assign(new Error(redactDiagnostics(event.error)),{stopUnconfirmed:event.stopUnconfirmed===true});return;}
        if(event.type==='response_ack'){
          const p=pending.get(event.requestId);if(p){clearTimeout(p.timer);pending.delete(event.requestId);event.ok?p.yes({ok:true}):p.no(new Error(event.error));}return;
        }
        if(event.type==='native_gap'){gapPending=true;emit(event);return;}
        if(event.type==='native_gap_reconciled'){gapPending=false;emit(event);return;}
        if(event.type==='native_request'){
          const prior=questions.get(event.promptId);
          if(Number.isSafeInteger(prior?.executionGeneration)&&(!Number.isSafeInteger(event.executionGeneration)||event.executionGeneration<prior.executionGeneration)){emit({type:'native_prompt_evidence',accepted:false,event});return;}
          questions.set(event.promptId,event);emit(event);emit({type:'phase',phase:'waiting_user',needsUser:true,reason:'Hermes 需要你的回应'});return;
        }
        if(event.type==='native_settled'){
          const prior=questions.get(event.promptId);
          if(Number.isSafeInteger(prior?.executionGeneration)&&(!Number.isSafeInteger(event.executionGeneration)||event.executionGeneration<prior.executionGeneration)||(prior?.admissionId&&event.admissionId&&prior.admissionId!==event.admissionId)){emit({type:'native_prompt_evidence',accepted:false,event});return;}
          questions.delete(event.promptId);emit(event);if(!questions.size)emit({type:'phase',phase:'executing',needsUser:false,reason:null});return;
        }
        if(['native_session','native_delta','log','status'].includes(event.type)){
          if(typeof event.text==='string')event.text=redactDiagnostics(event.text);
          emit(event);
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
        if(failure){reject(failure);return;}
        if(!result||code!==0){reject(Object.assign(new Error('Hermes 连接中断，结果未知，请在 Hermes 核查；不自动重发。'+redactDiagnostics(stderr)),{executionUnknown:true,code:'native_execution_unknown'}));return;}
        if(signal?.aborted){if(result.outcome!=='interrupted'&&result.outcome!=='completed'){reject(Object.assign(new Error('Hermes 未确认停止'),{stopUnconfirmed:true,code:'native_stop_unconfirmed'}));return;}reject(signal.reason || new Error('已停止'));return;}
        if(!result.ok){reject(new Error(redactDiagnostics(result.error || 'Hermes 回合未完成')));return;}
        emit({type:'reply',text:redactDiagnostics(result.text)});resolve();
      });
      send(request);
      signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
    });
  }};
}
