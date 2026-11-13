import {randomUUID} from 'node:crypto';
import {spawnManaged} from '../../process.mjs';
import {redactDiagnostics} from '../../diagnostics.mjs';

const PROTOCOL_VERSION=1;
const MAX_FRAME_BYTES=1024*1024;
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
  for(const key of ['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','TEMP','TMP','HOME','USERPROFILE','LANG','LC_ALL','TZ'])
    if(typeof env[key]==='string') result[key]=env[key];
  for(const [key,reference] of Object.entries(connection.launch?.envRefs??{})) {
    const value=referenceValue(reference,env);
    if(value!==undefined) result[key]=value;
  }
  return result;
}
function makeTransport(handle) {
  let nextId=1;
  const pending=new Map(),waiters=[],serverRequests=new Map();
  let buffer='',closed=false,readError=null;
  function settle(id,message) {
    const entry=pending.get(id);
    if(!entry) return;
    pending.delete(id);
    if(message.error) entry.reject(driverError(message.error.code===undefined?'rpc_error':String(message.error.code),
      message.error.message??'ACP request failed'));
    else entry.resolve(message.result);
  }
  function dispatch(message) {
    if(message.id!==undefined&&message.method) {
      serverRequests.set(String(message.id),message);
      const waiter=waiters.shift();
      if(waiter) waiter.resolve(message);
      else handle.notifications.push(message);
    } else if(message.id!==undefined&&(message.result!==undefined||message.error)) settle(message.id,message);
    else if(message.method) {
      const waiter=waiters.shift();
      if(waiter) waiter.resolve(message);
      else handle.notifications.push(message);
    }
  }
  function consume() {
    let index;
    while((index=buffer.indexOf('\n'))!==-1) {
      const line=buffer.slice(0,index);
      buffer=buffer.slice(index+1);
      if(!line.trim()) continue;
      if(Buffer.byteLength(line)>MAX_FRAME_BYTES) {
        handle.status='protocol_mismatch';
        handle.reasonCode='frame_too_large';
        handle.child.stop('cancelled');
        continue;
      }
      try {dispatch(JSON.parse(line));}
      catch {
        handle.status='protocol_mismatch';
        handle.reasonCode='invalid_json_frame';
        handle.child.stop('cancelled');
      }
    }
  }
  const onStdout=data=>{
    buffer+=data.toString('utf8');
    if(Buffer.byteLength(buffer)>MAX_FRAME_BYTES&&!buffer.includes('\n')) {
      handle.status='protocol_mismatch';
      handle.reasonCode='frame_too_large';
      handle.child.stop('cancelled');
      return;
    }
    consume();
  };
  handle.child.stdout.on('data',onStdout);
  handle.child.stderr.on('data',data=>{
    handle.stderr=(handle.stderr+redactDiagnostics(data.toString('utf8'))).slice(-8192);
  });
  handle.child.on('error',error=>{readError=error;});
  handle.child.once('close',(code,exitSignal)=>{
    handle.processClosed=true;
    handle.processExit={code,signal:exitSignal};
    if(handle.activePrompts.size) {
      handle.status='interrupted';
      handle.reasonCode='process_exited';
      for(const [sessionId,prompt] of handle.activePrompts) {
        push(handle,{type:'terminal',status:'interrupted',reasonCode:'process_exited',
          sessionId,turnId:prompt.turnId});
      }
      handle.activePrompts.clear();
    }
    closeTransport();
  });
  function closeTransport() {
    if(closed) return;
    closed=true;
    for(const entry of pending.values()) entry.reject(driverError('transport_closed','ACP process closed'));
    pending.clear();
    for(const waiter of waiters.splice(0)) waiter.reject(driverError('transport_closed','ACP process closed'));
  }
  return {
    request(method,params,{signal,timeoutMs}={}) {
      if(closed) return Promise.reject(driverError('closed','ACP transport is closed'));
      if(signal?.aborted) return Promise.reject(signal.reason??driverError('cancelled','Request cancelled'));
      const id=nextId++;
      const line=JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n';
      return new Promise((resolve,reject)=>{
        let timer,onAbort;
        const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);};
        const settlePending=(fn,value)=>{cleanup();pending.delete(id);fn(value);};
        pending.set(id,{resolve:value=>settlePending(resolve,value),reject:error=>settlePending(reject,error)});
        onAbort=()=>settlePending(reject,signal.reason??driverError('cancelled','Request cancelled'));
        signal?.addEventListener('abort',onAbort,{once:true});
        if(timeoutMs>0) timer=setTimeout(()=>settlePending(reject,driverError('timeout','ACP request timed out')),timeoutMs);
        try {handle.child.stdin.write(line);}
        catch(error) {settlePending(reject,driverError('transport_closed',error.message));}
      });
    },
    notify(method,params) {
      if(closed) throw driverError('closed','ACP transport is closed');
      handle.child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params})+'\n');
    },
    respond(id,result) {
      if(closed) throw driverError('closed','ACP transport is closed');
      if(!serverRequests.has(String(id))) throw driverError('stale_response','Unknown or already answered server request');
      handle.child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
      serverRequests.delete(String(id));
    },
    next({signal,timeoutMs=30000}={}) {
      if(handle.notifications.length) return Promise.resolve(handle.notifications.shift());
      return new Promise((resolve,reject)=>{
        let timer,onAbort;
        const entry={resolve,reject};
        const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);};
        entry.resolve=value=>{cleanup();resolve(value);};
        entry.reject=error=>{cleanup();reject(error);};
        waiters.push(entry);
        onAbort=()=>{
          const index=waiters.indexOf(entry);
          if(index>=0) waiters.splice(index,1);
          cleanup();
          reject(signal.reason??driverError('cancelled','Notification wait cancelled'));
        };
        signal?.addEventListener('abort',onAbort,{once:true});
        if(timeoutMs>0) timer=setTimeout(()=>{
          const index=waiters.indexOf(entry);
          if(index>=0) waiters.splice(index,1);
          cleanup();
          reject(driverError('timeout','ACP notification timed out'));
        },timeoutMs);
      });
    },
    close() {
      closeTransport();
    },
    readError:()=>readError,
  };
}
function updateEvents(message,handle) {
  const update=message.params?.update;
  if(!update) return [];
  if(update.sessionUpdate==='agent_message_chunk') {
    const text=update.content?.text;
    return typeof text==='string'?[{type:'message_delta',text}]:[];
  }
  if(update.sessionUpdate==='tool_call'||update.sessionUpdate==='tool_call_update')
    return [{type:'tool',toolCallId:update.toolCallId,title:update.title,status:update.status}];
  if(update.sessionUpdate==='usage') return [{type:'usage',...update.usage}];
  return [{type:'progress',sessionUpdate:update.sessionUpdate}];
}
function permissionEvent(message,handle) {
  const promptId=`permission-${++handle.generation}`;
  const active=handle.activePrompts.get(message.params?.sessionId);
  const event={type:'user_request',requestId:message.id,promptId,generation:handle.generation,
    kind:'approval',sessionId:message.params?.sessionId,
    turnId:active?.turnId??null,
    toolCall:message.params?.toolCall??null,
    choices:(message.params?.options??[]).map(option=>({id:option.optionId,name:option.name,kind:option.kind}))};
  handle.pendingServerRequestIds.set(promptId,message.id);
  handle.permissions.set(promptId,{message,event});
  return event;
}
function push(handle,event) {
  const {nativeRequestId,...publicEvent}=event;
  handle.events.push({...publicEvent,eventId:++handle.eventId});
}
function waitForTurnCompletion(handle,run) {
  if(run?.terminal?.status!=='waiting_user'||!run.continuation) return Promise.resolve(run);
  return run.continuation.then(outcome=>{
    const terminal=outcome?.terminal??null;
    handle.notificationPump=null;
    handle.promptController=null;
    if(terminal) push(handle,terminal);
    return {...run,terminal};
  });
}
function waitForContinuation(handle,continuation) {
  return continuation;
}
async function waitNotification(handle,timeoutMs) {
  try {return await handle.transport.next({timeoutMs});}
  catch(error) {
    if(error.code==='timeout') return null;
    throw error;
  }
}
async function pumpUntil(handle,predicate,timeoutMs) {
  const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline) {
    if(predicate()) return;
    const message=await waitNotification(handle,Math.min(250,deadline-Date.now()));
    if(!message) continue;
    if(message.method==='session/update') for(const event of updateEvents(message,handle)) push(handle,event);
    else if(message.method==='session/request_permission') push(handle,permissionEvent(message,handle));
  }
  throw driverError('timeout','ACP terminal notification timed out');
}

export function createAcpDriver() {
  return {
    async open(snapshot,{cwd=process.cwd(),env=process.env,signal,protocolVersion=PROTOCOL_VERSION}={}) {
      const connection=snapshot.connection;
      const handle={snapshot,connection,cwd,child:null,transport:null,status:'starting',reasonCode:null,
        agentInfo:null,authMethods:[],capabilities:{},nativeSessionId:null,events:[],eventId:0,
        notifications:[],permissions:new Map(),pendingServerRequestIds:new Map(),generation:0,stderr:'',activePrompts:new Map(),
        processClosed:false,processExit:null,notificationPump:null,promptController:null};
      handles.set(handle,handle);
      const launchEnv=resolveEnv(connection,env);
      try {
        handle.child=spawnManaged(connection.launch.executable,[...connection.launch.args],{
          cwd,windowsHide:true,stdio:['pipe','pipe','pipe'],signal,env:launchEnv,
        });
      } catch(error) {
        handle.status='unreachable';handle.reasonCode='spawn_failed';return handle;
      }
      handle.transport=makeTransport(handle);
      try {
        const init=await handle.transport.request('initialize',{protocolVersion,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false}}},{signal,timeoutMs:5000});
        handle.agentInfo=init.agentInfo??null;
        handle.authMethods=Array.isArray(init.authMethods)?init.authMethods:[];
        handle.capabilities=init.agentCapabilities??{};
        handle.status='handshake_ok';
      } catch(error) {
        handle.status=error.code==='-32000'||/protocol|version/i.test(error.message)?'protocol_mismatch':'unknown';
        handle.reasonCode=handle.status==='protocol_mismatch'?'protocol_mismatch':'initialize_failed';
        try {handle.child.stop('cancelled');} catch {}
      }
      return handle;
    },
    async start(handle,{taskId,attemptId,requestId,sessionId,prompt}={}) {
      if(handle.status!=='handshake_ok') throw driverError('not_ready','ACP driver is not ready');
      let nativeSessionId=sessionId;
      if(!nativeSessionId) {
        const session=await handle.transport.request('session/new',{cwd:handle.cwd,mcpServers:[]},{timeoutMs:5000});
        nativeSessionId=session.sessionId;
        handle.nativeSessionId=nativeSessionId;
        push(handle,{type:'session',sessionId:nativeSessionId});
      }
      if(prompt===undefined) return {nativeSessionId};
      if(!Array.isArray(prompt)) throw driverError('invalid_prompt','Prompt must be ACP content blocks');
      const turnId=randomUUID();
      handle.activePrompts.set(nativeSessionId,{taskId,attemptId,requestId,turnId});
      const promptController=new AbortController();
      handle.promptController=promptController;
      const terminalPromise=handle.transport.request('session/prompt',{sessionId:nativeSessionId,prompt},
        {signal:promptController.signal,timeoutMs:120000});
      const completion=terminalPromise.then(result=>{
        const cancelled=result.stopReason==='cancelled';
        const terminal={type:'terminal',status:cancelled?'cancelled':'completed',
          stopReason:result.stopReason??null,turnId};
        if(!cancelled) push(handle,terminal);
        handle.activePrompts.delete(nativeSessionId);
        return {terminal};
      },error=>{
        let terminal;
        if(handle.activePrompts.has(nativeSessionId)) {
          handle.activePrompts.delete(nativeSessionId);
          terminal={type:'terminal',status:error.code==='-32010'?'failed':
            error.code==='transport_closed'?'interrupted':'unknown',
            reasonCode:error.code??'prompt_failed',turnId};
          push(handle,terminal);
        } else {
          terminal=handle.events.findLast(event=>event.type==='terminal'&&event.turnId===turnId);
        }
        return {error,terminal};
      });
      handle.promptCompletion=completion;
      handle.notificationPump=pumpUntil(handle,()=>handle.processClosed||!handle.activePrompts.has(nativeSessionId),120000)
        .catch(error=>{
          if(error.code!=='cancelled'&&error.code!=='transport_closed'&&error.code!=='timeout') throw error;
        });
      const permission=await Promise.race([
        (async()=>{
          while(handle.activePrompts.has(nativeSessionId)&&!handle.processClosed) {
            const pending=handle.events.findLast(event=>event.type==='user_request'&&event.turnId===turnId);
            if(pending) return pending;
            await new Promise(resolve=>setTimeout(resolve,10));
          }
          return null;
        })(),
        completion.then(()=>null),
      ]);
      if(permission) {
        const completionOutcome=completion;
        handle.waitingContinuation=completionOutcome;
        return {nativeSessionId,nativeTurnId:turnId,
          terminal:{type:'terminal',status:'waiting_user',turnId,
            promptId:permission.promptId,generation:permission.generation},
          continuation:completionOutcome};
      }
      const result=await completion;
      const pump=handle.notificationPump;
      await Promise.race([pump.catch(()=>{}),new Promise(resolve=>setTimeout(resolve,500))]);
      handle.notificationPump=null;
      handle.promptController=null;
      if(result?.error) {
        return {nativeSessionId,nativeTurnId:turnId,terminal:result.terminal};
      }
      return {nativeSessionId,nativeTurnId:turnId,terminal:result.terminal};
    },
    async read(handle,{cursor=0}={}) {
      return {events:handle.events.filter(event=>event.eventId>cursor),cursor:handle.eventId,gap:false,
        terminal:handle.events.some(event=>event.type==='terminal')};
    },
    async respond(handle,{sessionId,promptId,generation,answer}) {
      const permission=handle.permissions.get(promptId);
      if(!permission||permission.event.sessionId!==sessionId||permission.event.generation!==generation)
        throw driverError('stale_permission','Permission request or generation is stale');
      const optionId=answer&&typeof answer==='object'?answer.id:answer;
      const option=permission.event.choices.find(choice=>choice.id===optionId);
      if(!option) throw driverError('invalid_response','Response is not an offered option');
      const response={outcome:{outcome:'selected',optionId:option.id}};
      const nativeRequestId=permission.message?.id??handle.pendingServerRequestIds.get(promptId)??permission.event.requestId;
      if(nativeRequestId===undefined) throw driverError('stale_response','Permission request is no longer active');
      handle.transport.respond(nativeRequestId,response);
      handle.pendingServerRequestIds.delete(promptId);
      handle.permissions.delete(promptId);
      const completion=handle.promptCompletion;
      if(!completion) return {accepted:true,promptId,generation};
      const continuation=handle.waitingContinuation;
      const outcome=continuation?await waitForContinuation(handle,continuation):await completion;
      handle.waitingContinuation=null;
      return {accepted:true,promptId,generation,terminal:outcome?.terminal??null};
    },
    async continue(handle,run) {
      return waitForTurnCompletion(handle,run);
    },
    async cancel(handle,{sessionId}) {
      handle.transport.notify('session/cancel',{sessionId});
      return {requested:true,acknowledged:true,confirmed:false,evidence:'awaiting_agent_stop_reason'};
    },
    async reconcile(handle,{nativeSessionId}) {
      return {status:handle.activePrompts.has(nativeSessionId)?'running':'unknown',
        reasonCode:'reconcile_not_available',nativeSessionId};
    },
    async close(handle) {
      handle.transport?.close();
      if(handle.child.exitCode===null&&handle.child.signalCode===null) {
        try {handle.child.stop('cancelled');} catch {}
        try {await handle.child.managedClose;} catch {}
      }
    },
  };
}
