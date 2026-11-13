import {spawnManaged} from '../../process.mjs';
import {redactDiagnostics} from '../../diagnostics.mjs';

const MAX_FRAME_BYTES=1024*1024;
const MAX_EVENT_TEXT_BYTES=64*1024;
const MAX_EVENTS=4096;
const APPROVAL_METHODS=new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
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
function stable(value) {
  if(Array.isArray(value)) return value.map(stable);
  if(value&&typeof value==='object')
    return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));
  return value;
}
function permissionSubset(requested,granted) {
  if(!granted||typeof granted!=='object'||Array.isArray(granted)) return false;
  if(Object.keys(granted).some(key=>!['fileSystem','network'].includes(key))) return false;
  if(granted.fileSystem!==undefined) {
    const allowed=requested?.fileSystem;
    if(!allowed||typeof granted.fileSystem!=='object'||Array.isArray(granted.fileSystem)) return false;
    if(Object.keys(granted.fileSystem).some(key=>!['entries','globScanMaxDepth','read','write'].includes(key))) return false;
    for(const key of ['entries','read','write']) {
      if(granted.fileSystem[key]===undefined) continue;
      const list=granted.fileSystem[key];
      if(!Array.isArray(list)||!Array.isArray(allowed[key])||
        list.some(item=>!allowed[key].some(candidate=>JSON.stringify(stable(candidate))===JSON.stringify(stable(item))))) return false;
    }
    if(granted.fileSystem.globScanMaxDepth!==undefined) {
      const max=allowed.globScanMaxDepth;
      if(!Number.isInteger(granted.fileSystem.globScanMaxDepth)||!Number.isInteger(max)||
        granted.fileSystem.globScanMaxDepth>max) return false;
    }
  }
  if(granted.network!==undefined) {
    const allowed=requested?.network;
    if(!allowed||typeof granted.network!=='object'||Array.isArray(granted.network)||
      Object.keys(granted.network).some(key=>key!=='enabled')) return false;
    if(granted.network.enabled===true&&allowed.enabled!==true) return false;
  }
  return true;
}
function approvalChoices(method,params) {
  if(method==='item/permissions/requestApproval') {
    return [{id:'grant',name:'Allow requested subset',kind:'permission'},
      {id:'deny',name:'Deny',kind:'rejection'}];
  }
  if(method==='item/fileChange/requestApproval') {
    return [{id:'accept',name:'Allow once',kind:'accept_once'},
      {id:'acceptForSession',name:'Allow for session',kind:'accept_session'},
      {id:'decline',name:'Deny',kind:'reject_once'},
      {id:'cancel',name:'Deny and stop',kind:'cancel'}];
  }
  return [{id:'accept',name:'Allow once',kind:'accept_once'},
    {id:'acceptForSession',name:'Allow for session',kind:'accept_session'},
    {id:'decline',name:'Deny',kind:'reject_once'},
    {id:'cancel',name:'Deny and stop',kind:'cancel'}];
}
function approvalEvent(message,handle) {
  const method=message.method,params=message.params??{};
  const generation=++handle.generation;
  const promptId=`approval-${generation}`;
  const event={type:'user_request',requestId:message.id,promptId,generation,kind:'approval',
    approvalKind:method.split('/')[1],threadId:params.threadId,turnId:params.turnId,
    sessionId:params.threadId,itemId:params.itemId??null,
    detail:{...params},choices:approvalChoices(method,params)};
  handle.pendingApprovals.set(promptId,{nativeRequestId:message.id,method,params,event,responded:false});
  return event;
}
function push(handle,event) {
  if(event.type!=='terminal'&&event.turnId&&
    handle.completedTurns.has(`${event.threadId}:${event.turnId}`)) return null;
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
function terminalEvent(turnId,status,reasonCode=null) {
  return {type:'terminal',status,turnId,
    ...(reasonCode?{reasonCode}:{})};
}
function resolveTurnWaiter(waiter,value) {
  waiter.resolve(value);
}
function completeTurn(handle,params) {
  const threadId=params?.threadId,turn=params?.turn;
  if(!turn?.id) return;
  const key=`${threadId}:${turn.id}`;
  if(handle.completedTurns.has(key)) return;
  handle.completedTurns.add(key);
  const status=turn.status;
  const terminal=terminalEvent(turn.id,
    status==='completed'?'completed':status==='failed'?'failed':status==='interrupted'?'interrupted':'unknown',
    turn.error?.message??turn.error?.codexErrorInfo??(status==='completed'?null:`turn_${status}`));
  terminal.threadId=threadId;
  terminal.nativeTurnId=turn.id;
  push(handle,terminal);
  const waiter=handle.turnWaiters.get(key);
  if(waiter) {
    handle.turnWaiters.delete(key);
    resolveTurnWaiter(waiter,{terminal});
  }
}
function notification(handle,message) {
  const method=message.method,params=message.params??{};
  if(APPROVAL_METHODS.has(method)) {
    const event=approvalEvent(message,handle);
    push(handle,event);
    const waiter=handle.turnWaiters.get(`${event.threadId}:${event.turnId}`);
    if(waiter) waiter.resolve({approval:event});
    return;
  }
  if(method==='thread/started') {
    const threadId=params.thread?.id;
    if(threadId) push(handle,{type:'session',sessionId:threadId});
    return;
  }
  if(method==='turn/started') {
    if(params.turn?.id)
      push(handle,{type:'turn',threadId:params.threadId,turnId:params.turn.id,status:params.turn.status});
    return;
  }
  if(method==='item/agentMessage/delta') {
    push(handle,{type:'message_delta',text:params.delta,threadId:params.threadId,
      turnId:params.turnId,itemId:params.itemId});
    return;
  }
  if(method==='item/started'||method==='item/completed') {
    const item=params.item??{};
    push(handle,{type:'tool',toolCallId:item.id??null,toolType:item.type??'unknown',
      title:item.command??item.tool??item.type??'item',
      status:method==='item/started'?'started':item.status??'completed',
      threadId:params.threadId,turnId:params.turnId});
    return;
  }
  if(method==='serverRequest/resolved') {
    const promptId=handle.nativeApprovalIds.get(String(params.requestId));
    if(promptId) {
      const pending=handle.pendingApprovals.get(promptId);
      if(pending&&!pending.responded) return;
      handle.pendingApprovals.delete(promptId);
      handle.nativeApprovalIds.delete(String(params.requestId));
      push(handle,{type:'user_settled',promptId,requestId:params.requestId,
        sessionId:params.threadId,threadId:params.threadId});
    }
    return;
  }
  if(method==='error') {
    push(handle,{type:'progress',event:'error',willRetry:Boolean(params.willRetry),
      reasonCode:params.error?.codexErrorInfo??params.error?.message??'app_server_error',
      threadId:params.threadId,turnId:params.turnId});
    return;
  }
  if(method==='turn/completed') return completeTurn(handle,params);
  push(handle,{type:'progress',event:method,threadId:params.threadId??null,turnId:params.turnId??null});
}
function makeTransport(handle) {
  let nextId=1;
  const pending=new Map();
  let buffer='',closed=false,readError=null;
  function settle(id,message) {
    const entry=pending.get(String(id));
    if(!entry) return;
    pending.delete(String(id));
    entry.cleanup();
    if(message.error) entry.reject(driverError(message.error.code===undefined?'rpc_error':String(message.error.code),
      message.error.message??'Codex app-server request failed'));
    else entry.resolve(message.result);
  }
  function dispatch(message) {
    if(message.id!==undefined&&message.method) {
      const isServerRequest=APPROVAL_METHODS.has(message.method);
      const entry=pending.get(String(message.id));
      if(!isServerRequest&&entry) settle(message.id,message);
      else notification(handle,message);
    }
    else if(message.id!==undefined&&(Object.hasOwn(message,'result')||message.error))
      settle(message.id,message);
    else if(message.method)
      notification(handle,message);
  }
  function protocolFailure(reasonCode) {
    if(handle.status==='protocol_mismatch'&&handle.reasonCode===reasonCode) return;
    handle.status='protocol_mismatch';
    handle.reasonCode=reasonCode;
    try {handle.child.stop('cancelled');} catch {}
  }
  function consume() {
    let index;
    while((index=buffer.indexOf('\n'))!==-1) {
      const line=buffer.slice(0,index);
      buffer=buffer.slice(index+1);
      if(!line.trim()) continue;
      if(Buffer.byteLength(line)>MAX_FRAME_BYTES) {
        protocolFailure('frame_too_large');
        continue;
      }
      try {
        const message=JSON.parse(line);
        if(!message||typeof message!=='object'||Array.isArray(message)) throw new Error('Invalid frame');
        dispatch(message);
      } catch {
        protocolFailure('invalid_json_frame');
      }
    }
  }
  const onStdout=data=>{
    buffer+=data.toString('utf8');
    if(Buffer.byteLength(buffer)>MAX_FRAME_BYTES&&!buffer.includes('\n')) {
      protocolFailure('frame_too_large');
      buffer='';
      return;
    }
    consume();
  };
  handle.child.stdout.on('data',onStdout);
  handle.child.stderr.on('data',data=>{
    handle.stderr=(handle.stderr+redactDiagnostics(data.toString('utf8'))).slice(-8192);
  });
  handle.child.on('error',error=>{readError=error;});
  handle.child.once('close',(code,signal)=>{
    handle.processClosed=true;
    handle.processExit={code,signal};
    for(const [key,waiter] of handle.turnWaiters) {
      handle.turnWaiters.delete(key);
      waiter.resolve({terminal:terminalEvent(waiter.turnId,'interrupted','process_exited')});
    }
    if(handle.activeTurn) {
      const {threadId,turnId}=handle.activeTurn;
      if(!handle.completedTurns.has(`${threadId}:${turnId}`)) {
        push(handle,{...terminalEvent(turnId,'interrupted','process_exited'),threadId,nativeTurnId:turnId});
      }
    }
    closeTransport();
  });
  function closeTransport() {
    if(closed) return;
    closed=true;
    for(const entry of pending.values()) {
      entry.cleanup();
      entry.reject(driverError('transport_closed','Codex app-server process closed'));
    }
    pending.clear();
  }
  return {
    request(method,params,{signal,timeoutMs}={}) {
      if(closed) return Promise.reject(driverError('closed','Codex app-server transport is closed'));
      if(signal?.aborted) return Promise.reject(signal.reason??driverError('cancelled','Request cancelled'));
      const id=nextId++;
      const line=JSON.stringify({id,method,params})+'\n';
      return new Promise((resolve,reject)=>{
        let timer,onAbort;
        const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);};
        const settlePending=(fn,value)=>{cleanup();pending.delete(String(id));fn(value);};
        pending.set(String(id),{resolve:value=>settlePending(resolve,value),
          reject:error=>settlePending(reject,error),cleanup});
        onAbort=()=>settlePending(reject,signal.reason??driverError('cancelled','Request cancelled'));
        signal?.addEventListener('abort',onAbort,{once:true});
        if(timeoutMs>0) timer=setTimeout(()=>settlePending(reject,
          driverError('timeout','Codex app-server request timed out')),timeoutMs);
        try {handle.child.stdin.write(line);}
        catch(error) {settlePending(reject,driverError('transport_closed',error.message));}
      });
    },
    notify(method,params) {
      if(closed) throw driverError('closed','Codex app-server transport is closed');
      handle.child.stdin.write(JSON.stringify({method,params})+'\n');
    },
    respond(id,result) {
      if(closed) throw driverError('closed','Codex app-server transport is closed');
      handle.child.stdin.write(JSON.stringify({id,result})+'\n');
    },
    close() {
      closeTransport();
    },
    readError:()=>readError,
  };
}
async function waitForTurn(handle,threadId,turnId,{signal,timeoutMs=120000}={}) {
  const key=`${threadId}:${turnId}`;
  if(handle.completedTurns.has(key)) {
    const terminal=handle.events.findLast(event=>event.type==='terminal'&&event.turnId===turnId);
    return {terminal};
  }
  return new Promise((resolve,reject)=>{
    let timer,onAbort;
    const entry={turnId};
    const cleanup=()=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',onAbort);
      handle.turnWaiters.delete(key);
    };
    entry.resolve=value=>{cleanup();resolve(value);};
    handle.turnWaiters.set(key,entry);
    onAbort=()=>{cleanup();reject(signal.reason??driverError('cancelled','Turn wait cancelled'));};
    signal?.addEventListener('abort',onAbort,{once:true});
    if(timeoutMs>0) timer=setTimeout(()=>{cleanup();reject(driverError('timeout','Turn terminal timed out'));},timeoutMs);
    const existing=handle.events.findLast(event=>event.type==='terminal'&&event.turnId===turnId);
    if(existing) entry.resolve({terminal:existing});
  });
}
function normalizePrompt(prompt) {
  if(typeof prompt==='string') {
    if(!prompt) throw driverError('invalid_prompt','Prompt must be a non-empty string');
    return [{type:'text',text:prompt}];
  }
  if(Array.isArray(prompt)) {
    const input=prompt.map(item=>item?.type==='text'&&typeof item.text==='string'
      ?{type:'text',text:item.text}:item);
    if(!input.length||input.some(item=>!item||typeof item!=='object'||typeof item.type!=='string'))
      throw driverError('invalid_prompt','Prompt must contain valid input items');
    return input;
  }
  throw driverError('invalid_prompt','Prompt is required');
}

export function createCodexExecProfile() {
  return {
    driverId:'codex-exec-json',
    protocol:'codex-exec-json',
    capabilities:{interactiveApproval:false,resume:false,streaming:false,agentCalls:true},
    reasonCode:'capability_limited',
  };
}

export function createCodexAppServerDriver() {
  return {
    async open(snapshot,{cwd=process.cwd(),env=process.env,signal,timeoutMs=5000}={}) {
      const connection=snapshot.connection;
      const handle={snapshot,connection,cwd,child:null,transport:null,status:'starting',reasonCode:null,
        agentInfo:null,events:[],eventId:0,firstAvailableEventId:1,gap:false,
        pendingApprovals:new Map(),nativeApprovalIds:new Map(),generation:0,
        completedTurns:new Set(),turnWaiters:new Map(),activeTurn:null,
        stderr:'',processClosed:false,processExit:null};
      handles.set(handle,handle);
      try {
        handle.child=spawnManaged(connection.launch.executable,[...connection.launch.args],{
          cwd,windowsHide:true,stdio:['pipe','pipe','pipe'],signal,env:resolveEnv(connection,env),
        });
      } catch(error) {
        handle.status='unreachable';
        handle.reasonCode='spawn_failed';
        handle.spawnError=error.message;
        return handle;
      }
      handle.transport=makeTransport(handle);
      try {
        handle.agentInfo=await handle.transport.request('initialize',{
          clientInfo:{name:'agis',title:'AGIS',version:'0.1.0'},
        },{signal,timeoutMs});
        handle.transport.notify('initialized',{});
        handle.status='handshake_ok';
      } catch(error) {
        if(handle.status==='protocol_mismatch') return handle;
        handle.status=error.code==='transport_closed'||error.code==='timeout'?'unknown':'protocol_mismatch';
        handle.reasonCode=handle.status==='protocol_mismatch'?'protocol_mismatch':'initialize_failed';
        try {handle.child.stop('cancelled');} catch {}
      }
      return handle;
    },
    async start(handle,{taskId,attemptId,requestId,sessionId,prompt,signal}={}) {
      if(handle.status!=='handshake_ok')
        throw driverError('not_ready','Codex app-server driver is not ready');
      let threadId=sessionId;
      if(!threadId) {
        const response=await handle.transport.request('thread/start',{cwd:handle.cwd},{signal,timeoutMs:5000});
        threadId=response?.thread?.id;
        if(!threadId) throw driverError('invalid_response','thread/start returned no thread id');
        push(handle,{type:'session',sessionId:threadId});
      } else {
        const response=await handle.transport.request('thread/resume',{threadId,cwd:handle.cwd},
          {signal,timeoutMs:5000});
        if(response?.thread?.id&&response.thread.id!==threadId)
          throw driverError('invalid_response','thread/resume returned a different thread id');
      }
      if(prompt===undefined) return {nativeSessionId:threadId};
      const input=normalizePrompt(prompt);
      const response=await handle.transport.request('turn/start',{threadId,input},{signal,timeoutMs:5000});
      const turnId=response?.turn?.id;
      if(!turnId) throw driverError('invalid_response','turn/start returned no turn id');
      handle.activeTurn={taskId,attemptId,requestId,threadId,turnId};
      push(handle,{type:'turn',threadId,turnId,status:response.turn.status??'inProgress'});
      while(true) {
        const settled=await waitForTurn(handle,threadId,turnId,{signal,timeoutMs:120000});
        if(!settled.approval) {
          handle.activeTurn=null;
          return {nativeSessionId:threadId,nativeTurnId:turnId,terminal:settled.terminal};
        }
      }
    },
    async read(handle,{cursor=0}={}) {
      if(!Number.isSafeInteger(cursor)||cursor<0)
        throw driverError('invalid_cursor','Event cursor must be a non-negative integer');
      const gap=cursor<handle.firstAvailableEventId-1||cursor>handle.eventId;
      const events=gap?[]:handle.events.filter(event=>event.eventId>cursor);
      return {events,cursor:handle.eventId,gap:gap||handle.gap,
        terminal:handle.events.some(event=>event.type==='terminal')};
    },
    async respond(handle,{sessionId,threadId,turnId,promptId,generation,answer}) {
      const pending=handle.pendingApprovals.get(promptId);
      if(!pending||pending.responded||pending.event.generation!==generation||
        pending.event.sessionId!==sessionId||
        (threadId!==undefined&&pending.event.threadId!==threadId)||
        (turnId!==undefined&&pending.event.turnId!==turnId))
        throw driverError('stale_permission','Approval request or generation is stale');
      let result;
      if(pending.method==='item/permissions/requestApproval') {
        if(answer?.id==='deny'||answer==='deny')
          result={permissions:{},scope:'turn'};
        else {
          const permissions=answer?.permissions??answer;
          if(!permissionSubset(pending.params.permissions,permissions))
            throw driverError('permission_scope','Granted permissions must be a subset of the request');
          result={permissions,scope:answer?.scope==='session'?'session':'turn'};
        }
      } else {
        const choice=typeof answer==='string'?answer:answer?.id;
        if(!['accept','acceptForSession','decline','cancel'].includes(choice))
          throw driverError('invalid_response','Unsupported approval decision');
        result=choice;
      }
      handle.transport.respond(pending.nativeRequestId,result);
      pending.responded=true;
      handle.nativeApprovalIds.set(String(pending.nativeRequestId),promptId);
      return {accepted:true,promptId,generation};
    },
    async cancel(handle,{threadId,turnId,sessionId}) {
      threadId??=sessionId??handle.activeTurn?.threadId;
      turnId??=handle.activeTurn?.turnId;
      if(!threadId||!turnId) throw driverError('invalid_cancel','Native threadId and turnId are required');
      await handle.transport.request('turn/interrupt',{threadId,turnId},{timeoutMs:5000});
      return {requested:true,acknowledged:true,confirmed:false,
        evidence:'awaiting_turn_completed_interrupted'};
    },
    async reconcile(handle,{threadId,turnId,nativeSessionId,nativeTurnId}) {
      threadId??=nativeSessionId;
      turnId??=nativeTurnId;
      const terminal=handle.events.findLast(event=>event.type==='terminal'&&
        event.turnId===turnId&&event.threadId===threadId);
      if(terminal) return {status:terminal.status,reasonCode:terminal.reasonCode??null,
        threadId,turnId,evidence:'native_terminal'};
      if(handle.activeTurn?.threadId===threadId&&handle.activeTurn?.turnId===turnId)
        return {status:'running',reasonCode:null,threadId,turnId,evidence:'live_process'};
      return {status:'unknown',reasonCode:'reconcile_not_available',threadId,turnId,
        evidence:'no_live_terminal'};
    },
    async close(handle) {
      handle.transport?.close();
      if(handle.child?.exitCode===null&&handle.child?.signalCode===null) {
        try {handle.child.stop('cancelled');} catch {}
        try {await handle.child.managedClose;} catch {}
      }
    },
  };
}
