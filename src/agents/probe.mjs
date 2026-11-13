import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {spawnManaged} from '../process.mjs';
import {redactDiagnostics} from '../diagnostics.mjs';
import {writeJson} from '../store.mjs';
import {validateConnection} from './connection-contract.mjs';

const DEFAULT_STEP_TIMEOUT_MS=5000;
const DEFAULT_BUDGET_MS=15000;
const DEFAULT_MAX_OUTPUT_BYTES=256*1024;
const MAX_CONCURRENCY=2;
const REMOTE_CACHE_TTL_MS=10*60*1000;
const activeControls=new Map();
let activeCount=0;
const waiters=[];
const SAFE_ENV_KEYS=new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','HOME',
  'USERPROFILE','LANG','LC_ALL','LC_CTYPE','TZ']);
const INSTALLERS=new Set(['npm','npx','pnpm','yarn','bun','winget','choco','scoop','pip','pip3','uv','uvx']);
const BUSINESS_SUBCOMMANDS=new Set(['exec','run','prompt','chat','task','ask','send','serve','resume','continue','install',
  'update','upgrade','add','remove','uninstall']);

function probeError(code,message) {
  return Object.assign(new Error(message),{code});
}
function referenceValue(reference,env) {
  if(typeof reference!=='string') return undefined;
  if(reference.startsWith('env:')) return env[reference.slice(4)];
  if(reference.startsWith('credential:')) return env[reference.slice(11)];
  return undefined;
}
function probeEnvironment(descriptor,env={}) {
  const result={};
  for(const [key,value] of Object.entries(env))
    if(SAFE_ENV_KEYS.has(key)&&typeof value==='string') result[key]=value;
  for(const [key,reference] of Object.entries(descriptor.launch?.envRefs??{})) {
    const value=referenceValue(reference,env);
    if(typeof value==='string') result[key]=value;
  }
  return result;
}
function assertSafeLaunch(descriptor) {
  const executable=path.basename(String(descriptor.launch?.executable??'')).replace(/\.(?:exe|cmd|bat)$/i,'').toLowerCase();
  const args=(descriptor.launch?.args??[]).map(arg=>String(arg).toLowerCase());
  if(INSTALLERS.has(executable)||args.some(arg=>BUSINESS_SUBCOMMANDS.has(arg.replace(/^--?/,'').split('=')[0]))||
    args.some(arg=>/^(?:--?)(?:prompt|message|task|exec|run|input|command|install)(?:=|$)/i.test(arg))||
    args.some(arg=>/(?:^|\s)(?:install|upgrade|update|uninstall|execute|prompt|tools\/call|sampling)(?:\s|$)/i.test(arg)))
    throw probeError('unsafe_probe_launch','Probe launch contains an installer or business execution argument');
}
function recognizedProtocol(value) {
  const protocol=typeof value.protocol==='string'?value.protocol.trim().toLowerCase():'';
  const version=value.protocolVersion;
  if(protocol==='acp'||protocol==='agent-client-protocol') return Number.isInteger(version)&&version>0;
  if(protocol==='codex-app-server'||protocol==='codex') return version===undefined||Number.isInteger(version);
  if(protocol==='claude-cli'||protocol==='claude-code') return version===undefined||typeof version==='string';
  return false;
}
function parseProtocolOutput(stdout) {
  const text=String(stdout??'').trim();
  if(!text) return {kind:'empty'};
  if(!/^[{[]/.test(text)) return {kind:'unstructured'};
  let value;
  try {value=JSON.parse(text);} catch {return {kind:'invalid'};}
  if(!value||typeof value!=='object'||Array.isArray(value)) return {kind:'invalid'};
  return {kind:'structured',value};
}
function safeStructuredValue(value,env) {
  try {return JSON.parse(redactDiagnostics(JSON.stringify(value),env));}
  catch {return null;}
}
function stateDirectory(cwd) {
  return path.join(path.resolve(cwd),'.agis','agent-connections','probes');
}
function atomicWriteJson(file,value) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temporary=`${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary,JSON.stringify(value),{encoding:'utf8',mode:0o600});
    fs.renameSync(temporary,file);
  } finally {
    try{fs.unlinkSync(temporary);}catch{}
  }
}
function cancelFile(cwd,probeId) {
  return path.join(stateDirectory(cwd),`${probeId}.cancel.json`);
}
function resultFile(cwd,probeId) {
  return path.join(stateDirectory(cwd),`${probeId}.json`);
}
function stable(value) {
  if(Array.isArray(value)) return value.map(stable);
  if(value&&typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));
  return value;
}
function hash(value) {
  return createHash('sha256').update(typeof value==='string'?value:JSON.stringify(stable(value))).digest('hex');
}
function fileFingerprint(file) {
  try {
    const canonical=fs.realpathSync(file);
    const stat=fs.statSync(canonical);
    if(!stat.isFile()) return {path:canonical,type:'not_file'};
    const result={path:canonical,size:stat.size,mtimeMs:stat.mtimeMs};
    if(stat.size<=16*1024*1024) result.sha256=createHash('sha256').update(fs.readFileSync(canonical)).digest('hex');
    return result;
  } catch {return null;}
}
function descriptorFingerprint(descriptor) {
  const files=[];
  if(descriptor.transport==='stdio') {
    for(const candidate of [descriptor.launch.executable,...descriptor.launch.args.filter(arg=>!arg.startsWith('-'))]) {
      const fingerprint=fileFingerprint(candidate);
      if(fingerprint) files.push(fingerprint);
    }
  }
  const description={...descriptor};
  delete description.capabilities;
  delete description.probeEvidence;
  delete description.createdAt;
  delete description.updatedAt;
  delete description.deletedAt;
  return hash({description,files});
}
function bounded(text,maxBytes) {
  const value=String(text??'');
  if(Buffer.byteLength(value)<=maxBytes) return value;
  return Buffer.from(value,'utf8').subarray(0,maxBytes).toString('utf8');
}
function classifyFailure(stdout,stderr) {
  const output=redactDiagnostics(`${stdout}\n${stderr}`);
  if(/\b(?:401|403|unauthori[sz]ed|authentication required|login required|auth required)\b/i.test(output))
    return ['auth_required','authentication_required'];
  if(/\b(?:unsupported|incompatible|mismatch|invalid)\b.{0,40}\b(?:protocol|version)\b|\b(?:protocol|version)\b.{0,40}\b(?:unsupported|incompatible|mismatch)\b/i.test(output))
    return ['protocol_mismatch','protocol_mismatch'];
  return null;
}
function parseMetadata(stdout) {
  const text=String(stdout??'').trim();
  if(!text) return {kind:'empty'};
  if(!/^[{[]/.test(text)) return {kind:'unstructured'};
  let value;
  try {value=JSON.parse(text);} catch {return {kind:'invalid'};}
  if(!value||typeof value!=='object'||Array.isArray(value)) return {kind:'invalid'};
  if(typeof value.protocol!=='string'||!value.protocol.trim()) return {kind:'unstructured'};
  return {kind:'structured',value};
}
function declaredCapabilities(capabilities) {
  if(!capabilities||typeof capabilities!=='object'||Array.isArray(capabilities)) return {};
  return Object.fromEntries(Object.entries(capabilities)
    .filter(([,value])=>typeof value==='boolean')
    .map(([key,value])=>[key,{status:value?'supported':'unsupported',evidenceLevel:'declared'}]));
}
async function acquireSlot() {
  if(activeCount<MAX_CONCURRENCY) {activeCount++;return;}
  await new Promise(resolve=>waiters.push(resolve));
  activeCount++;
}
function releaseSlot() {
  activeCount--;
  const next=waiters.shift();
  if(next) next();
}
async function cancellationRequested(plan,{cwd}) {
  let record;
  try {record=JSON.parse(fs.readFileSync(cancelFile(cwd,plan.probeId),'utf8'));}
  catch {return false;}
  if(record.owner!==plan.owner) throw probeError('probe_owner_mismatch','Cancellation owner does not match probe owner');
  try {fs.unlinkSync(cancelFile(cwd,plan.probeId));} catch {}
  return true;
}
async function runStep(plan,step,{cwd,signal,timeoutMs,maxOutputBytes,cancelPollMs=25,env=process.env}) {
  if(signal.aborted||await cancellationRequested(plan,{cwd}))
    return {cancelled:true,requested:true,confirmed:true,processReleased:true,stdout:'',stderr:''};
  let child;
  try {
    child=spawnManaged(plan.launch.executable,[...plan.launch.args,...step.args],{
      cwd,windowsHide:true,stdio:['ignore','pipe','pipe'],signal,timeoutMs,
      env:probeEnvironment(plan,env),
    });
  } catch(error) {
    return {spawnError:error.message,stdout:'',stderr:'',processReleased:true};
  }
  let stdout='',stderr='',outputLimitExceeded=false,totalBytes=0;
  const append=(current,chunk)=>{
    if(outputLimitExceeded) return current;
    const bytes=Buffer.from(chunk);
    const remaining=Math.max(0,maxOutputBytes-totalBytes);
    if(bytes.length>remaining) {
      outputLimitExceeded=true;
      totalBytes=maxOutputBytes;
      child.stop('cancelled');
      return current+bytes.subarray(0,remaining).toString('utf8');
    }
    totalBytes+=bytes.length;
    return current+bytes.toString('utf8');
  };
  child.stdout?.on('data',chunk=>{stdout=append(stdout,chunk);});
  child.stderr?.on('data',chunk=>{stderr=append(stderr,chunk);});
  let polling=true;
  const poll=setInterval(async()=>{
    if(!polling||outputLimitExceeded) return;
    try {
      if(await cancellationRequested(plan,{cwd})) child.stop('cancelled');
    } catch {
      child.stop('cancelled');
    }
  },cancelPollMs);
  const ended=await child.managedClose;
  polling=false;
  clearInterval(poll);
  const processReleased=ended.processReleased!==false;
  return {...ended,processReleased,stdout:bounded(redactDiagnostics(stdout,env),maxOutputBytes),
    stderr:bounded(redactDiagnostics(stderr,env),maxOutputBytes),outputLimitExceeded,
    survivorPids:ended.survivorPids??[]};
}
async function runHttpProbe(plan,{signal,timeoutMs,maxOutputBytes}) {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  const forwardAbort=()=>controller.abort();
  signal?.addEventListener('abort',forwardAbort,{once:true});
  try {
    const response=await fetch(plan.endpoint,{method:'GET',headers:{Accept:'application/json'},signal:controller.signal,redirect:'manual'});
    let body='',outputLimitExceeded=false;
    const reader=response.body?.getReader();
    if(reader) {
      while(true) {
        const {done,value}=await reader.read();
        if(done) break;
        body+=Buffer.from(value).toString('utf8');
        if(Buffer.byteLength(body)>maxOutputBytes) {
          outputLimitExceeded=true;
          controller.abort();
          break;
        }
      }
    }
    return {statusCode:response.status,stdout:bounded(redactDiagnostics(body),maxOutputBytes),stderr:'',
      cancelled:signal?.aborted===true,timedOut:controller.signal.aborted&&!signal?.aborted,
      outputLimitExceeded,processReleased:true,
      redirected:response.status>=300&&response.status<400};
  } catch(error) {
    return {stdout:'',stderr:redactDiagnostics(error.message),cancelled:signal?.aborted===true,
      timedOut:controller.signal.aborted&&!signal?.aborted,unreachable:!signal?.aborted&&!/abort/i.test(error.name),
      processReleased:true};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',forwardAbort);
  }
}
function reportBase(plan,now) {
  return {probeId:plan.probeId,connectionId:plan.connectionId,descriptorRevision:plan.descriptorRevision,
    descriptorFingerprint:plan.descriptorFingerprint,driverId:plan.driverId,driverVersion:plan.driverVersion,
    status:'unknown',protocol:null,protocolVersion:null,agentInfo:null,authMethods:[],capabilities:{},
    evidence:[],reasonCode:null,evidenceLevel:'declared',checkedAt:new Date(now).toISOString(),
    agentCallCount:0,installCount:0,processReleased:true};
}
function cancelledReport(report) {
  return {...report,status:'cancelled',reasonCode:'cancelled',
    cancelReceipt:{requested:true,acknowledged:true,confirmed:report.processReleased,evidence:report.processReleased?'process_tree_closed':'process_exit_unconfirmed'}};
}
function failureReport(report,result) {
  const classified=classifyFailure(result.stdout,result.stderr);
  if(classified) return {...report,status:classified[0],reasonCode:classified[1]};
  if(result.timedOut) return {...report,status:'timeout',reasonCode:'step_timeout',timedOut:true};
  if(result.outputLimitExceeded) return {...report,status:'output_limit',reasonCode:'output_limit',outputLimitExceeded:true};
  return null;
}

export function planProbe(descriptor,{owner=randomUUID()}={}) {
  if(!descriptor||typeof descriptor!=='object'||Array.isArray(descriptor))
    throw probeError('invalid_probe','Descriptor must be an object');
  if(!descriptor.id||!Number.isSafeInteger(descriptor.revision))
    throw probeError('invalid_probe','Descriptor identity and revision are required');
  if(!['stdio','http'].includes(descriptor.transport))
    throw probeError('unsupported_transport','Probe supports stdio and HTTP metadata only');
  validateConnection(descriptor);
  if(descriptor.transport==='stdio') assertSafeLaunch(descriptor);
  const steps=descriptor.transport==='stdio'
    ? [{id:'version',args:['--version']},{id:'help',args:['--help']}]
    : [{id:'metadata',args:[]}];
  const fingerprintInput={schemaVersion:descriptor.schemaVersion,id:descriptor.id,revision:descriptor.revision,
    displayName:descriptor.displayName,kind:descriptor.kind,enabled:descriptor.enabled,
    allowedRoles:[...(descriptor.allowedRoles??[])],driverId:descriptor.driverId,
    ...(descriptor.driverVersion!==undefined?{driverVersion:descriptor.driverVersion}:{}),
    transport:descriptor.transport,
    ...(descriptor.transport==='stdio'
      ?{launch:{executable:descriptor.launch.executable,args:[...descriptor.launch.args],
        envRefs:{...(descriptor.launch.envRefs??{})}}}
      :{endpoint:descriptor.endpoint}),
    ...(descriptor.profileRef!==undefined?{profileRef:descriptor.profileRef}:{}),
    ...(descriptor.credentialRef!==undefined?{credentialRef:descriptor.credentialRef}:{})};
  const fingerprint=descriptorFingerprint(fingerprintInput);
  const probeId=hash({connectionId:descriptor.id,revision:descriptor.revision,fingerprint,owner}).slice(0,32);
  return {schemaVersion:1,probeId,owner,connectionId:descriptor.id,descriptorRevision:descriptor.revision,
    descriptorFingerprint:fingerprint,driverId:descriptor.driverId,driverVersion:descriptor.driverVersion??null,
    fingerprintInput,
    transport:descriptor.transport,steps,agentCall:false,budgetMs:DEFAULT_BUDGET_MS,
    stepTimeoutMs:DEFAULT_STEP_TIMEOUT_MS,maxOutputBytes:DEFAULT_MAX_OUTPUT_BYTES,maxConcurrency:MAX_CONCURRENCY,
    ...(descriptor.transport==='stdio'?{launch:{executable:descriptor.launch.executable,args:[...descriptor.launch.args],
      envRefs:{...(descriptor.launch.envRefs??{})}}}:{endpoint:descriptor.endpoint})};
}

export async function runProbe(plan,{cwd=process.cwd(),signal,stepTimeoutMs=plan.stepTimeoutMs??DEFAULT_STEP_TIMEOUT_MS,
  maxOutputBytes=plan.maxOutputBytes??DEFAULT_MAX_OUTPUT_BYTES,cancelPollMs=25,now=()=>Date.now(),env=process.env}={}) {
  if(!plan||plan.schemaVersion!==1||!plan.probeId||!plan.owner)
    throw probeError('invalid_probe','Probe plan is invalid');
  if(signal?.aborted) return cancelledReport(reportBase(plan,now()));
  await acquireSlot();
  if(signal?.aborted) {releaseSlot();return cancelledReport(reportBase(plan,now()));}
  const started=now();
  const report=reportBase(plan,started);
  const localController=new AbortController();
  const forwardAbort=()=>localController.abort();
  signal?.addEventListener('abort',forwardAbort,{once:true});
  activeControls.set(plan.probeId,{owner:plan.owner,controller:localController});
  let finalReport=report;
  try {
    if(await cancellationRequested(plan,{cwd})) return finalReport=cancelledReport(report);
    const steps=plan.transport==='http'?[{id:'metadata',args:[]}]:plan.steps;
    for(const step of steps) {
      const remaining=Math.max(0,(plan.budgetMs??DEFAULT_BUDGET_MS)-(now()-started));
      if(remaining===0) return finalReport={...report,status:'timeout',reasonCode:'probe_budget_timeout',timedOut:true};
      const timeoutMs=Math.min(stepTimeoutMs,remaining);
      const result=plan.transport==='http'
        ? await runHttpProbe(plan,{signal:localController.signal,timeoutMs,maxOutputBytes})
        : await runStep(plan,step,{cwd,signal:localController.signal,timeoutMs,maxOutputBytes,cancelPollMs,env});
      report.evidence.push({step:step.id,stdout:bounded(result.stdout??'',maxOutputBytes),
        stderr:bounded(result.stderr??'',maxOutputBytes),exitCode:result.code??null,
        timedOut:result.timedOut??false,cancelled:result.cancelled??false,
        outputLimitExceeded:result.outputLimitExceeded??false});
      report.processReleased=result.processReleased!==false;
      if(result.spawnError) return finalReport={...report,status:'unreachable',reasonCode:'spawn_failed'};
      if(result.redirected) return finalReport={...report,status:'unknown',reasonCode:'http_redirect_not_followed'};
      if(result.unreachable) return finalReport={...report,status:'unreachable',reasonCode:'network_unreachable'};
      if(result.statusCode!==undefined&&result.statusCode>=400)
        return finalReport={...report,status:result.statusCode===401||result.statusCode===403?'auth_required':'unknown',
          reasonCode:result.statusCode===401||result.statusCode===403?'authentication_required':'http_error'};
      if(result.outputLimitExceeded) {
        if(result.processReleased===false)
          return finalReport={...report,status:'unknown',reasonCode:'process_release_unconfirmed',outputLimitExceeded:true};
        return finalReport={...report,status:'output_limit',reasonCode:'output_limit',outputLimitExceeded:true};
      }
      if(result.timedOut) return finalReport={...report,status:'timeout',reasonCode:'step_timeout',timedOut:true};
      if(result.cancelled||await cancellationRequested(plan,{cwd})) {
        if(result.processReleased===false)
          return finalReport={...report,status:'unknown',reasonCode:'process_release_unconfirmed',
            cancelReceipt:{requested:true,acknowledged:true,confirmed:false,evidence:'process_exit_unconfirmed'}};
        return finalReport=cancelledReport(report);
      }
      const failure=failureReport(report,result);
      if(failure) return finalReport=failure;
      if(step.id==='version'||step.id==='metadata') {
        const metadata=parseProtocolOutput(result.stdout);
        if(metadata.kind==='invalid') return finalReport={...report,status:'unknown',reasonCode:'invalid_metadata'};
        if(metadata.kind==='structured') {
          const value=metadata.value;
          if(result.code!==0) return finalReport={...report,status:'unknown',reasonCode:'metadata_command_failed'};
          if(!recognizedProtocol(value)) return finalReport={...report,status:'unknown',reasonCode:'protocol_not_recognized'};
          const safe=safeStructuredValue(value,env)??{};
          return finalReport={...report,status:'handshake_ok',protocol:safe.protocol,
            protocolVersion:safe.protocolVersion??null,agentInfo:safe.agentInfo??null,
            authMethods:Array.isArray(safe.authMethods)?safe.authMethods:[],
            capabilities:declaredCapabilities(safe.capabilities),evidenceLevel:'handshake',reasonCode:null};
        }
        if(result.code!==0) return finalReport={...report,status:'unknown',reasonCode:'metadata_command_failed'};
      }
    }
    return finalReport={...report,status:'unknown',reasonCode:'metadata_not_structured'};
  } finally {
    activeControls.delete(plan.probeId);
    signal?.removeEventListener('abort',forwardAbort);
    releaseSlot();
    try {writeJson(resultFile(cwd,plan.probeId),finalReport);} catch {}
  }
}

export async function cancelProbe(plan,{cwd=process.cwd(),owner=plan.owner}={}) {
  if(!plan?.probeId||owner!==plan.owner) throw probeError('probe_owner_mismatch','Cancellation owner does not match probe owner');
  atomicWriteJson(cancelFile(cwd,plan.probeId),{schemaVersion:1,probeId:plan.probeId,owner,
    requestedAt:new Date().toISOString()});
  const active=activeControls.get(plan.probeId);
  if(active&&active.owner===owner) active.controller.abort();
  return {requested:true,acknowledged:Boolean(active),confirmed:false,
    evidence:active?'cancellation_forwarded':'active_probe_not_found'};
}

export function createProbeCache({cwd=process.cwd(),now=()=>Date.now()}={}) {
  const entries=new Map();
  const keyFor=entry=>entry.connectionId;
  return {
    get(plan) {
      const entry=entries.get(keyFor(plan));
      if(!entry) return null;
      if(entry.descriptorFingerprint!==plan.descriptorFingerprint) return null;
      let currentFingerprint;
      try {currentFingerprint=descriptorFingerprint(plan.fingerprintInput);}
      catch {return null;}
      if(entry.descriptorFingerprint!==currentFingerprint) return null;
      if(plan.transport==='http'&&now()-entry.savedAt>REMOTE_CACHE_TTL_MS) return null;
      return structuredClone(entry.report);
    },
    put(plan,report) {
      const key=keyFor(plan),previous=entries.get(key);
      for(const field of ['probeId','connectionId','descriptorRevision','descriptorFingerprint'])
        if(report?.[field]!==plan[field]) throw probeError('invalid_probe_result',`Probe result ${field} does not match plan`);
      if(previous&&previous.descriptorRevision>plan.descriptorRevision)
        throw probeError('stale_probe_result','Probe result revision is older than cached revision');
      entries.set(key,{descriptorRevision:plan.descriptorRevision,descriptorFingerprint:plan.descriptorFingerprint,
        savedAt:now(),report:structuredClone(report)});
    },
    clear(connectionId) {
      if(connectionId===undefined) entries.clear();
      else entries.delete(connectionId);
    },
  };
}
