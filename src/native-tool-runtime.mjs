import path from 'node:path';
import fs from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {writeJson} from './store.mjs';
import {inspectNativeExecution} from './native-recovery.mjs';
import {createConnectionStore} from './agents/connection-store.mjs';
import {createAgentRegistry} from './agents/registry.mjs';
import {createDispatcher} from './dispatch.mjs';
import {createNativeToolBindings} from './native-tool-bindings.mjs';
import {createNativeAuthorityVerifier} from './native-authority.mjs';
import {createNativeDispatchHost} from './native-dispatch-host.mjs';
import {workspaceState} from './chat-workspace.mjs';
import {createDispatchApi} from './web/dispatch-api.mjs';

const contextFile=(cwd,id)=>path.join(cwd,'.agis','native-hermes','contexts',createHash('sha256').update(id).digest('hex')+'.json');
function readContext(cwd,id) {
  const file=contextFile(cwd,id);
  if(fs.lstatSync(file).isSymbolicLink()||fs.statSync(file).size>2_000_000)throw new Error('Invalid native context');
  const value=JSON.parse(fs.readFileSync(file,'utf8'));
  if(value.schemaVersion!==1||value.jobId!==id||typeof value.requestId!=='string'||
    typeof value.workspaceRoot!=='string'||!path.isAbsolute(value.workspaceRoot)||
    !(value.selectedWorkspaceRoot===null||typeof value.selectedWorkspaceRoot==='string')||
    !Number.isSafeInteger(value.ownerPid)||value.ownerPid<1||!value.runtimeInstance||!value.authorization?.id)
    throw new Error('Invalid native context');
  return value;
}
function saveContext(cwd,value) {
  const file=contextFile(cwd,value.jobId);fs.mkdirSync(path.dirname(file),{recursive:true});
  if(fs.existsSync(file)){
    readContext(cwd,value.jobId);
    fs.copyFileSync(file,file.replace(/\.json$/,'.backup.'+randomUUID()+'.json'),fs.constants.COPYFILE_EXCL);
  }
  writeJson(file,value);
}
const same=(a,b)=>process.platform==='win32'&&typeof a==='string'&&typeof b==='string'?a.toLowerCase()===b.toLowerCase():a===b;
/** Inspect the frozen original admission only. This never recreates tools, sessions or prompts. */
export async function reconcileNativeWork({cwd,jobId,inspectNative=inspectNativeExecution}={}) {
  if(typeof jobId!=='string'||!jobId||jobId.length>200)throw new Error('Native job id is required');
  const unknown=reasonCode=>({jobId,status:'unknown',processReleased:false,reasonCode});
  let context;
  try{context=readContext(cwd,jobId);}catch{return unknown('native_context_unavailable');}
  const frozenContext=JSON.stringify(context);
  let result;
  try{
    const canonical=fs.realpathSync.native(context.workspaceRoot);
    if(!same(canonical,context.workspaceRoot)||!fs.statSync(canonical).isDirectory())throw new Error('Workspace drift');
    const frozen=context.admission;
    const fields=['sessionId','taskId','sessionKey','workspaceRoot','profile','admissionId','gatewayInstanceId','gatewayEpoch','executionGeneration'];
    if(!frozen||fields.some(key=>frozen[key]===undefined)||!Number.isSafeInteger(frozen.gatewayEpoch)||!Number.isSafeInteger(frozen.executionGeneration))throw new Error('Missing frozen admission');
    const proof=await inspectNative({cwd,job:{...context,id:jobId,deadline:null}});
    if(proof?.ok!==true||!['started','terminal'].includes(proof.status)||fields.some(key=>key==='workspaceRoot'?!same(proof[key],frozen[key]):proof[key]!==frozen[key])||
      (proof.status==='terminal'&&(typeof proof.outcome!=='string'||!proof.outcome)))throw new Error('Unconfirmed native authority');
    result={jobId,requestId:context.requestId,status:proof.status,processReleased:proof.status==='terminal',reasonCode:null,proof:structuredClone(proof)};
  }catch{result=unknown('native_recovery_unconfirmed');}
  try{if(JSON.stringify(readContext(cwd,jobId))!==frozenContext)return unknown('native_context_changed');}catch{return unknown('native_context_changed');}
  context.recovery={...result,inspectedAt:new Date().toISOString()};
  saveContext(cwd,context);
  return result;
}

export function createNativeToolRuntime({cwd,endpoint,getJob,leases,options={}}) {
  const contexts = new Map();
  const registry = options.registry || createAgentRegistry({store:createConnectionStore({cwd})});
  const dispatcher = options.dispatcher || createDispatcher({cwd,registry,leases});
  const bindings = createNativeToolBindings({verifyCurrent:options.verifyCurrent || createNativeAuthorityVerifier({
    cwd,getJob,getNativeContext:id=>contexts.get(id),inspectNative:options.inspectNative,
  })});
  const connectionFile = options.connectionFile || path.join(cwd,'.agis','hermes-tools','connection.json');
  const host = createNativeDispatchHost({bindings,connectionFile,endpoint,startupInstance:randomUUID(),
    authorizationForJob:job=>contexts.get(job.id).authorization});
  const api = createDispatchApi({cwd,dispatcher,registry,nativeBindings:bindings,resolveUser:options.resolveUser});
  let closed = false;
  const runtimeInstance=randomUUID();
  return {
    api,connectionFile,
    reconcileNativeWork:(jobId,settings={})=>reconcileNativeWork({cwd,jobId,inspectNative:settings.inspectNative||options.inspectNative||inspectNativeExecution}),
    async handle(agent,message,emit,controls) {
      if (closed) throw new Error('Native tool runtime is closed');
      const job = getJob(controls.jobId);
      if (!job) throw new Error('Native parent job is unavailable');
      const selectedWorkspaceRoot = workspaceState(cwd).selectedPath;
      const workspaceRoot = selectedWorkspaceRoot || cwd;
      const authorization = structuredClone(options.authorizationForJob?.(job) || {
        id:'native-'+job.id,connectionIds:[],allowedPaths:[],acceptance:[],
        maxCalls:job.policy?.limits?.maxTasks || 4,maxTaskMs:job.policy?.limits?.jobBudgetMs || 900000,
        maxActiveMs:job.policy?.limits?.jobBudgetMs || 900000,
      });
      const context = {jobId:job.id,requestId:job.requestId,selectedWorkspaceRoot,workspaceRoot,authorization};
      if(fs.existsSync(contextFile(cwd,job.id)))throw Object.assign(new Error('Native work already has a frozen context; inspect it without replay'),{code:'native_context_exists'});
      Object.assign(context,{schemaVersion:1,deadline:job.deadline,ownerPid:process.pid,runtimeInstance,createdAt:new Date().toISOString(),status:'prepared',promptEvidence:[]});
      saveContext(cwd,context);
      contexts.set(job.id,context);
      let stopping;
      const stopChildren = () => stopping ||= dispatcher.stop({userId:'local-user'},job.id)
        .catch(error=>{if(error.code!=='task_not_found')throw error;});
      const onAbort = () => {stopChildren().catch(()=>{});};
      controls.signal?.addEventListener('abort',onAbort,{once:true});
      try {
        return await agent.handle(message,event=>{
          if(['native_request','native_settled','native_gap','native_gap_reconciled','native_prompt_evidence'].includes(event.type)){
            context.promptEvidence.push(structuredClone(event));
            if(context.promptEvidence.length>1000)context.promptEvidence.splice(0,context.promptEvidence.length-1000);
            saveContext(cwd,context);
          }
          emit(event);
        },{...controls,workspaceBinding:{selectedPath:selectedWorkspaceRoot},nativeBindingHandshake:true,
          onNativeSession:event=>{
            const nativeSession = {sessionId:event.sessionId,taskId:event.taskId,sessionKey:event.sessionKey,
              workspaceRoot:event.cwd,profile:event.profile};
            const result=host.prepare({job,nativeSession,parentSignal:controls.signal});
            if(!selectedWorkspaceRoot)context.workspaceRoot=event.cwd;
            context.nativeSession = nativeSession;
            context.status='session_bound';
            try{saveContext(cwd,context);}catch(error){host.revokeController(job.id);throw error;}
            return result;
          },
          onNativeAdmission:proof=>{const result=host.authorize({jobId:job.id,proof});context.admission=structuredClone(proof);context.status='admitted';try{saveContext(cwd,context);}catch(error){host.revokeController(job.id);throw error;}return result;},
        });
      } finally {
        controls.signal?.removeEventListener('abort',onAbort);
        try {
          if(typeof dispatcher.stop==='function')await stopChildren();
        } finally {
          try {host.revokeController(job.id);} finally {contexts.delete(job.id);}
        }
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      host.close();bindings.close();
      if (!options.dispatcher) await dispatcher.close();
    },
  };
}
