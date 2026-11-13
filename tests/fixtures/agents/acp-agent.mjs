import readline from 'node:readline';

const input=readline.createInterface({input:process.stdin,terminal:false});
let sessionId=null,promptCount=0,permissionGeneration=0;
const permissions=new Map();
const pendingPermissions=new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function reply(id,result) {
  send({jsonrpc:'2.0',id,result});
}
function fail(id,code,message) {
  send({jsonrpc:'2.0',id,error:{code,message}});
}

input.on('line',line=>{
  let request;
  try {request=JSON.parse(line);} catch {return;}
  if(request.method===undefined&&request.id!==undefined&&request.result!==undefined) {
    const permission=pendingPermissions.get(String(request.id));
    if(permission) {
      pendingPermissions.delete(String(request.id));
      permissions.delete(permission.promptId);
      setTimeout(()=>{
        send({jsonrpc:'2.0',method:'session/update',params:{sessionId:permission.sessionId,
          update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'permission resolved'}}}});
        reply(permission.requestId,{stopReason:'end_turn'});
      },0);
    }
    return;
  }
  if(request.method==='initialize') {
    if(request.params?.protocolVersion!==1) return fail(request.id,-32000,'unsupported protocol version');
    return reply(request.id,{protocolVersion:1,agentInfo:{name:process.env.AGENT_NAME||'unknown-acp'},
      agentCapabilities:{loadSession:process.env.AGENT_LOAD_SESSION==='1',promptCapabilities:{image:true}},
      authMethods:[{id:'none',name:'No authentication'}]});
  }
  if(request.method==='session/new') {
    sessionId=`session-${process.env.AGENT_NAME||'unknown'}`;
    return reply(request.id,{sessionId});
  }
  if(request.method==='session/prompt') {
    promptCount++;
    if(process.env.AGENT_CRASH_ON_PROMPT==='1') process.exit(7);
    if(process.env.AGENT_FAIL_PROMPT==='1') return fail(request.id,-32010,'prompt failed');
    if(process.env.AGENT_REQUIRE_PERMISSION==='1') {
      const promptId=`prompt-${promptCount}`;
      permissionGeneration++;
      permissions.set(promptId,{generation:permissionGeneration,requestId:request.id,sessionId:request.params.sessionId});
      pendingPermissions.set(`permission-request-${promptCount}`,{generation:permissionGeneration,requestId:request.id,
        sessionId:request.params.sessionId,promptId});
      send({jsonrpc:'2.0',id:`permission-request-${promptCount}`,method:'session/request_permission',params:{sessionId:request.params.sessionId,
        toolCall:{toolCallId:`tool-${promptCount}`,title:'Synthetic write',kind:'edit'},
        options:[{optionId:'allow-once',name:'Allow once',kind:'allow_once'},
          {optionId:'deny',name:'Deny',kind:'reject_once'}]}});
      return;
    }
    const respond=()=>{
      send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,
        update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:`reply:${request.params.prompt[0].text}`}}}});
      reply(request.id,{stopReason:'end_turn'});
    };
    if(process.env.AGENT_DELAY_PROMPT==='1'||String(request.params.prompt[0]?.text).includes('慢任务'))
      return setTimeout(respond,1000);
    return respond();
  }
  if(request.method==='session/prompt_permission') {
    const record=permissions.get(request.params.promptId);
    if(!record||record.generation!==request.params.generation) return fail(request.id,-32020,'stale permission generation');
    permissions.delete(request.params.promptId);
    send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,
      update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'permission resolved'}}}});
    reply(record.requestId,{stopReason:'end_turn'});
    return reply(request.id,{});
  }
  if(request.method==='session/cancel') {
    reply(request.id,{});
    if(process.env.AGENT_CANCEL_IGNORES==='1') return;
    send({jsonrpc:'2.0',method:'session/update',params:{sessionId:request.params.sessionId,
      update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'cancel acknowledged'}}}});
    return;
  }
  return fail(request.id,-32601,`unknown method ${request.method}`);
});
