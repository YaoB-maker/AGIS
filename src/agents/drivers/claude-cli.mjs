import {spawnManaged} from '../../process.mjs';
import {redactDiagnostics} from '../../diagnostics.mjs';

const MAX_FRAME_BYTES=1024*1024;
const MAX_EVENT_TEXT_BYTES=64*1024;
const MAX_EVENTS=4096;
const FORBIDDEN_ARGS=new Set([
  '--permission-mode',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--model',
  '--settings',
  '--bare',
  '--tools',
  '--mcp-config',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--system-prompt',
  '--append-system-prompt',
  '--setting-sources',
]);
const handles=new WeakMap();

function driverError(code,message) {
  return Object.assign(new Error(message),{code});
}
function referenceValue(reference,env) {
  if(typeof reference!=='string') return undefined;
  if(reference.startsWith('env:')) return env[reference.slice(4)];
  if(reference.startsWith('credential:')) return env[reference.slice(11)];
  return undefined;
}
function resolveEnv(connection,env={}) {
  const result={};
  for(const key of ['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','HOME','USERPROFILE','LANG','LC_ALL','LC_CTYPE','TZ'])
    if(typeof env[key]==='string') result[key]=env[key];
  for(const [key,reference] of Object.entries(connection.launch?.envRefs??{})) {
    const value=referenceValue(reference,env);
    if(value!==undefined) result[key]=value;
  }
  return result;
}
function boundedText(value,maxBytes=MAX_EVENT_TEXT_BYTES) {
  const text=String(value??'');
  if(Buffer.byteLength(text)<=maxBytes) return text;
  return Buffer.from(text,'utf8').subarray(0,maxBytes).toString('utf8');
}
function push(handle,event) {
  if(event.type!=='terminal'&&handle.processClosed&&handle.terminalEvent) return null;
  const safe={...event};
  if(typeof safe.text==='string') safe.text=boundedText(safe.text);
  if(safe.detail) safe.detail=structuredClone(safe.detail);
  const stored={...safe,eventId:++handle.eventId};
  handle.events.push(stored);
  if(handle.events.length>MAX_EVENTS) {
    const removed=handle.events.splice(0,handle.events.length-MAX_EVENTS);
    handle.firstAvailableEventId=removed.at(-1).eventId+1;
    handle.gap=true;
  }
  return stored;
}
function terminal(handle,status,reasonCode=null,extra={}) {
  if(handle.terminalEvent) return handle.terminalEvent;
  handle.terminalEvent=push(handle,{type:'terminal',status,reasonCode,...extra});
  return handle.terminalEvent;
}
function extractText(message) {
  if(message?.type==='stream_event') {
    const event=message.event;
    if(event?.type==='content_block_delta'&&event.delta?.type==='text_delta'&&
      typeof event.delta.text==='string') return event.delta.text;
    return null;
  }
  if(message?.type==='assistant'&&Array.isArray(message.message?.content)) {
    return message.message.content
      .filter(item=>item?.type==='text'&&typeof item.text==='string')
      .map(item=>item.text).join('');
  }
  return null;
}
function toolEvents(message) {
  const content=message?.type==='assistant'?message.message?.content:
    message?.type==='user'?message.message?.content:null;
  if(!Array.isArray(content)) return [];
  const result=[];
  for(const item of content) {
    if(item?.type==='tool_use'&&typeof item.id==='string')
      result.push({type:'tool',toolType:'tool_use',toolCallId:item.id,
        title:item.name??'tool',status:'started',detail:item.input??null});
    if(item?.type==='tool_result'&&typeof item.tool_use_id==='string')
      result.push({type:'tool',toolType:'tool_result',toolCallId:item.tool_use_id,
        title:'tool result',status:item.is_error?'failed':'completed',
        detail:typeof item.content==='string'?{content:item.content}:item.content});
  }
  return result;
}
function sessionFrom(message) {
  if(typeof message?.session_id==='string') return message.session_id;
  if(typeof message?.sessionId==='string') return message.sessionId;
  return null;
}
function rememberSession(handle,message) {
  const sessionId=sessionFrom(message);
  if(!sessionId) return null;
  if(!handle.sessions.has(sessionId)) {
    handle.sessions.add(sessionId);
    push(handle,{type:'session',sessionId,source:message?.type==='system'?'system_init':'event'});
  }
  return sessionId;
}
function parseLine(handle,line) {
  if(!line.trim()) return;
  if(Buffer.byteLength(line)>MAX_FRAME_BYTES) {
    protocolFailure(handle,'frame_too_large');
    return;
  }
  let message;
  try {message=JSON.parse(line);}
  catch {
    protocolFailure(handle,'invalid_json_frame');
    return;
  }
  if(!message||typeof message!=='object'||Array.isArray(message)) {
    protocolFailure(handle,'invalid_json_frame');
    return;
  }
  const sessionId=rememberSession(handle,message);
  if(sessionId&&handle.activeRun) handle.activeRun.sessionId=sessionId;
  const text=extractText(message);
  if(text!==null)
    push(handle,{type:'message_delta',text,sessionId,
      messageId:message.message?.id??message.uuid??null});
  for(const event of toolEvents(message)) push(handle,{...event,sessionId});
  if(message.type==='system'&&message.subtype==='permission_denied') {
    push(handle,{type:'progress',event:'permission_denied',sessionId,
      toolName:message.tool_name??null,reasonCode:message.reason??'permission_denied'});
  }
  if(message.type==='result') {
    if(handle.result) return;
    handle.result=message;
    push(handle,{type:'usage',sessionId,totalCostUsd:message.total_cost_usd??null,
      usage:message.usage??null,modelUsage:message.modelUsage??null});
    handle.resultCandidate={message,sessionId};
  }
}
function protocolFailure(handle,reasonCode) {
  handle.status='protocol_mismatch';
  handle.reasonCode=reasonCode;
  try {handle.child?.stop('cancelled');} catch {}
  settle(handle,{status:'unknown',reasonCode});
}
function settle(handle,terminalValue) {
  const run=handle.activeRun;
  if(!run) return;
  handle.activeRun=null;
  handle.activeChild=null;
  run.resolve({nativeSessionId:run.sessionId??null,nativeTurnId:null,
    terminal:terminalValue??terminal(handle,'unknown','missing_result')});
}
function makeReader(handle) {
  const child=handle.child;
  let buffer='',pendingBytes=Buffer.alloc(0);
  child.stdout.on('data',data=>{
    pendingBytes=Buffer.concat([pendingBytes,data]);
    const lastNewline=pendingBytes.lastIndexOf(0x0a);
    if(lastNewline<0) {
      if(pendingBytes.length>MAX_FRAME_BYTES) {
        pendingBytes=Buffer.alloc(0);
        protocolFailure(handle,'frame_too_large');
      }
      return;
    }
    buffer+=pendingBytes.subarray(0,lastNewline+1).toString('utf8');
    pendingBytes=pendingBytes.subarray(lastNewline+1);
    let index;
    while((index=buffer.indexOf('\n'))!==-1) {
      const line=buffer.slice(0,index);
      buffer=buffer.slice(index+1);
      parseLine(handle,line);
    }
    if(Buffer.byteLength(buffer)>MAX_FRAME_BYTES) {
      buffer='';
      protocolFailure(handle,'frame_too_large');
    }
  });
  child.stderr.on('data',data=>{
    handle.stderr=(handle.stderr+redactDiagnostics(data.toString('utf8'))).slice(-8192);
  });
  child.once('close',(code,signal)=>{
    handle.processClosed=true;
    handle.processExit={code,signal};
    if(pendingBytes.length) buffer+=pendingBytes.toString('utf8');
    if(buffer.trim()) parseLine(handle,buffer);
    buffer='';
    pendingBytes=Buffer.alloc(0);
    if(handle.activeRun) {
      const result=handle.resultCandidate?.message;
      const resultReason=result
        ?(result.is_error===true||result.subtype!=='success'
          ?String(result.subtype??result.error??'result_error'):null)
        :null;
      let status='failed',reasonCode=`process_exit_${code ?? 'signal'}`;
      if(handle.cancelled||signal||(code!==0&&!result)) {
        status='interrupted';
        reasonCode=handle.cancelled?'cancelled':'process_exited';
      } else if(code===0&&!result) {
        status='unknown';
        reasonCode='missing_result';
      } else if(code===0&&result) {
        status=resultReason?'failed':'completed';
        reasonCode=resultReason;
      }
      const extra=result?{sessionId:handle.resultCandidate.sessionId,
        resultSubtype:result.subtype??null,isError:result.is_error===true}:{};
      settle(handle,terminal(handle,status,reasonCode,extra));
    }
    for(const pending of handle.cancelWaiters.splice(0)) pending.resolve({code,signal});
  });
}
function validateLaunch(handle) {
  const args=handle.connection.launch?.args??[];
  if(args.some(arg=>FORBIDDEN_ARGS.has(arg))) {
    handle.status='unsupported';
    handle.reasonCode='configuration_override_forbidden';
    return false;
  }
  return true;
}
function promptText(prompt) {
  if(typeof prompt==='string'&&prompt.trim()) return prompt;
  if(Array.isArray(prompt)) {
    const text=prompt.filter(item=>item?.type==='text'&&typeof item.text==='string')
      .map(item=>item.text).join('\n');
    if(text.trim()) return text;
  }
  throw driverError('invalid_prompt','Claude CLI prompt must contain text');
}

export function createClaudeCliDriver() {
  return {
    async open(snapshot,{cwd=process.cwd(),env=process.env}={}) {
      const handle={snapshot,connection:snapshot.connection,cwd,child:null,status:'starting',
        reasonCode:null,capabilities:{streaming:true,structuredResult:true,resume:true,
          interactiveApproval:false,liveReconcile:false},
        events:[],eventId:0,firstAvailableEventId:1,gap:false,sessions:new Set(),
        activeRun:null,activeChild:null,result:null,resultCandidate:null,terminalEvent:null,launchEnv:null,
        stderr:'',processClosed:false,processExit:null,cancelled:false,cancelWaiters:[]};
      handles.set(handle,handle);
      if(!validateLaunch(handle)) return handle;
      handle.launchEnv=resolveEnv(handle.connection,env);
      handle.status='ready';
      handle.reasonCode='cli_entry_ready';
      return handle;
    },
    async start(handle,{taskId,attemptId,requestId,sessionId,prompt}={}) {
      if(handle.status!=='ready') throw driverError('not_ready','Claude CLI driver is not ready');
      if(handle.activeRun) throw driverError('busy','Claude CLI already has an active run');
      if(prompt===undefined) return {nativeSessionId:sessionId??null};
      const input=promptText(prompt);
      const args=['-p','--output-format','stream-json','--verbose','--include-partial-messages'];
      if(sessionId) args.push('--resume',sessionId);
      handle.events=[];
      handle.eventId=0;
      handle.firstAvailableEventId=1;
      handle.gap=false;
      handle.result=null;
      handle.resultCandidate=null;
      handle.terminalEvent=null;
      handle.cancelled=false;
      handle.processClosed=false;
      handle.processExit=null;
      try {
        const child=spawnManaged(handle.connection.launch.executable,
          [...(handle.connection.launch.args??[]),...args],{
            cwd:handle.cwd,windowsHide:true,stdio:['pipe','pipe','pipe'],
            env:handle.launchEnv,
          });
        handle.child=child;
        handle.activeChild=child;
      } catch(error) {
        throw driverError('spawn_failed',error.message);
      }
      makeReader(handle);
      const execution=new Promise(resolve=>{
        handle.activeRun={taskId,attemptId,requestId,sessionId:sessionId??null,resolve};
      });
      handle.child.stdin.end(input);
      return execution;
    },
    async read(handle,{cursor=0}={}) {
      if(!Number.isSafeInteger(cursor)||cursor<0)
        throw driverError('invalid_cursor','Event cursor must be a non-negative integer');
      const gap=cursor<handle.firstAvailableEventId-1||cursor>handle.eventId;
      const events=gap?[]:handle.events.filter(event=>event.eventId>cursor);
      return {events,cursor:handle.eventId,gap:gap||handle.gap,
        terminal:Boolean(handle.terminalEvent)};
    },
    async respond() {
      throw driverError('capability_missing',
        'Claude structured CLI does not expose a verified interactive approval response');
    },
    async cancel(handle) {
      const child=handle.activeChild;
      if(!handle.activeRun||!child) {
        return {requested:false,acknowledged:false,confirmed:!Boolean(child?.exitCode===null),
          evidence:child?.exitCode===null?'no_active_run':'process_already_closed'};
      }
      handle.cancelled=true;
      let closeTimer,managedTimer;
      const closed=new Promise(resolve=>{
        const waiter={resolve:value=>{clearTimeout(closeTimer);resolve(value);}};
        handle.cancelWaiters.push(waiter);
      });
      try {child.stop('cancelled');}
      catch (error) {
        return {requested:true,acknowledged:false,confirmed:false,
          evidence:'process_stop_failed',error:error.message};
      }
      const release=await Promise.race([closed,new Promise(resolve=>{
        closeTimer=setTimeout(()=>resolve(null),5000);
      })]);
      const managed=await Promise.race([child.managedClose,new Promise(resolve=>{
        managedTimer=setTimeout(()=>resolve(null),5000);
      })]);
      clearTimeout(closeTimer);
      clearTimeout(managedTimer);
      let released=managed?.processReleased===true&&
        (managed.survivorPids?.length??0)===0;
      if(release&&!released) {
        const deadline=Date.now()+3000;
        while(Date.now()<deadline) {
          try {
            process.kill(child.pid,0);
            await new Promise(resolve=>setTimeout(resolve,50));
          } catch {
            released=true;
            break;
          }
        }
      }
      return {requested:true,acknowledged:false,confirmed:Boolean(release)&&
          released,
        evidence:release?'process_tree_released':'process_stop_unconfirmed'};
    },
    async reconcile(handle,{nativeSessionId}) {
      if(handle.activeRun) return {status:'unknown',reasonCode:'capability_missing',
        nativeSessionId:nativeSessionId??handle.activeRun.sessionId??null,
        evidence:'cli_has_no_live_query'};
      if(handle.terminalEvent) return {status:handle.terminalEvent.status,
        reasonCode:handle.terminalEvent.reasonCode??null,nativeSessionId,
        evidence:'local_terminal'};
      return {status:'unknown',reasonCode:'capability_missing',nativeSessionId,evidence:'no_local_terminal'};
    },
    async close(handle) {
      const child=handle.activeChild??handle.child;
      if(child?.exitCode===null&&child?.signalCode===null) {
        try {child.stop('cancelled');} catch {}
        try {await child.managedClose;} catch {}
      }
    },
  };
}
