import fs from 'node:fs';
import readline from 'node:readline';

const input=readline.createInterface({input:process.stdin,terminal:false});
const requestLog=process.env.CODEX_REQUEST_LOG;
let initialized=false;
let threadCount=0;
let turnCount=0;
const activeTurns=new Map();
const pendingApprovals=new Map();

function send(message) {
  if(process.env.CODEX_DEBUG_FIXTURE==='1')
    fs.appendFileSync(process.env.CODEX_DEBUG_FIXTURE,`OUT ${JSON.stringify(message)}\n`);
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function reply(id,result) {
  send({id,result});
}
function fail(id,code,message) {
  send({id,error:{code,message}});
}
function record(message) {
  if(requestLog) fs.appendFileSync(requestLog,`${JSON.stringify(message)}\n`);
}
function complete(threadId,turnId,status='completed',reasonCode=null) {
  const turn=activeTurns.get(turnId);
  if(!turn||turn.completed) return;
  turn.completed=true;
  send({method:'turn/completed',params:{threadId,turn:{id:turnId,status,items:[],
    ...(reasonCode?{error:{message:reasonCode}}:{})}}});
  if(turn.late) {
    send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'late-item',delta:'late'}});
  }
}
function approve(requestId,method,threadId,turnId,params) {
  pendingApprovals.set(String(requestId),{method,threadId,turnId});
  send({id:requestId,method,params:{threadId,turnId,startedAtMs:Date.now(),...params}});
}

input.on('line',line=>{
  if(process.env.CODEX_DEBUG_FIXTURE==='1')
    fs.appendFileSync(process.env.CODEX_DEBUG_FIXTURE,`IN ${line}\n`);
  let message;
  try {message=JSON.parse(line);}
  catch {
    if(process.env.CODEX_INVALID_FRAME==='1') send({method:'broken'});
    return;
  }
  record(message);

  if(message.id!==undefined&&message.method===undefined) {
    const pending=pendingApprovals.get(String(message.id));
    if(!pending) return;
    pendingApprovals.delete(String(message.id));
    if(process.env.CODEX_RESOLVE_APPROVAL==='0') return;
    send({method:'serverRequest/resolved',params:{threadId:pending.threadId,requestId:message.id}});
    send({method:'item/agentMessage/delta',params:{threadId:pending.threadId,turnId:pending.turnId,
      itemId:`resolved-${message.id}`,delta:'approval resolved'}});
    complete(pending.threadId,pending.turnId);
    return;
  }

  if(message.method==='initialize') {
    if(process.env.CODEX_INIT_DELAY==='1') {
      return setTimeout(()=>reply(message.id,{userAgent:'fake-codex/0.167.0',
        codexHome:'C:\\fake-codex-home',platformFamily:'windows',platformOs:'windows'}),200);
    }
    if(process.env.CODEX_BAD_INITIALIZE==='1') return fail(message.id,-32602,'unsupported app-server protocol');
    if(process.env.CODEX_LARGE_FRAME==='1') {
      process.stdout.write(`${'x'.repeat(1024*1024+32)}\n`);
      return;
    }
    return reply(message.id,{userAgent:'fake-codex/0.167.0',codexHome:'C:\\fake-codex-home',
      platformFamily:'windows',platformOs:'windows'});
  }
  if(message.method==='initialized') {
    initialized=true;
    return;
  }
  if(!initialized) return fail(message.id,-32002,'Not initialized');

  if(message.method==='thread/start') {
    threadCount++;
    const thread={id:`thread-${threadCount}`,cwd:message.params?.cwd??process.cwd(),
      model:'native-model',modelProvider:'native-provider',status:{type:'idle'},turns:[]};
    send({method:'thread/started',params:{thread}});
    return reply(message.id,{thread});
  }
  if(message.method==='thread/resume') {
    const thread={id:message.params.threadId,cwd:message.params?.cwd??process.cwd(),
      model:'native-model',modelProvider:'native-provider',status:{type:'idle'},turns:[]};
    return reply(message.id,{thread});
  }
  if(message.method==='turn/start') {
    turnCount++;
    const threadId=message.params.threadId;
    const turnId=`turn-${turnCount}`;
    const text=(message.params.input??[]).filter(item=>item.type==='text').map(item=>item.text).join('\n');
    const turn={id:turnId,status:'inProgress',items:[],
      late:process.env.CODEX_LATE_EVENT==='1'};
    activeTurns.set(turnId,turn);
    reply(message.id,{turn});
    send({method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress',items:[]}}});
    if(process.env.CODEX_CRASH_ON_TURN==='1') {
      setTimeout(()=>process.exit(7),0);
      return;
    }
    if(text.includes('approval-command')) {
      return approve(`command-approval-${turnCount}`,'item/commandExecution/requestApproval',
        threadId,turnId,{itemId:`command-${turnCount}`,kind:'command',
          command:'echo synthetic',cwd:'C:\\workspace',reason:'Synthetic command'});
    }
    if(text.includes('approval-file')) {
      return approve(`file-approval-${turnCount}`,'item/fileChange/requestApproval',
        threadId,turnId,{itemId:`file-${turnCount}`,reason:'Synthetic file change'});
    }
    if(text.includes('approval-permissions')) {
      return approve(`permissions-approval-${turnCount}`,'item/permissions/requestApproval',
        threadId,turnId,{itemId:`permissions-${turnCount}`,cwd:'C:\\workspace',
          reason:'Synthetic permissions',
          permissions:{fileSystem:{write:['C:\\workspace\\allowed']},network:{enabled:false}}});
    }
    const finish=()=>{
      const delta=text.includes('utf8')?'汉字'.repeat(20000):`reply:${text}`;
      const split=Math.ceil(delta.length/2);
      send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:`message-${turnCount}`,delta:delta.slice(0,split)}});
      send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:`message-${turnCount}`,delta:delta.slice(split)}});
      complete(threadId,turnId,text.includes('fail-turn')?'failed':'completed',
        text.includes('fail-turn')?'synthetic_failure':null);
    };
    const delay=text.includes('慢任务')||process.env.CODEX_DELAY_TURN==='1'?1000:5;
    setTimeout(finish,delay);
    return;
  }
  if(message.method==='turn/interrupt') {
    const turn=activeTurns.get(message.params.turnId);
    reply(message.id,{});
    if(process.env.CODEX_IGNORE_INTERRUPT==='1'||!turn) return;
    setTimeout(()=>complete(message.params.threadId,message.params.turnId,'interrupted'),5);
    return;
  }
  return fail(message.id,-32601,`unknown method ${message.method}`);
});
