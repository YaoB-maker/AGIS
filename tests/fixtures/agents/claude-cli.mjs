import fs from 'node:fs';
import readline from 'node:readline';

const sessionId='11111111-1111-4111-8111-111111111111';
const scenario=process.env.CLAUDE_SCENARIO||'success';
const logPath=process.env.CLAUDE_LOG;
let stdin='';

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
function init() {
  send({type:'system',subtype:'init',cwd:process.cwd(),session_id:sessionId,
    tools:['Read','Edit','Bash'],mcp_servers:[],model:'native-claude-model',
    permissionMode:'manual',capabilities:[],uuid:'init-event'});
}
function result({subtype='success',isError=false,text='你好，世界'}={}) {
  send({type:'result',subtype,is_error:isError,duration_ms:12,duration_api_ms:10,
    num_turns:1,result:text,session_id:sessionId,total_cost_usd:0,
    usage:{input_tokens:1,output_tokens:2},modelUsage:{'native-claude-model':{inputTokens:1,outputTokens:2}},
    uuid:'result-event'});
}
function streamText(text) {
  for(const [index,chunk] of [[0,'你好，'],[1,'世界']])
    send({type:'stream_event',event:{type:'content_block_delta',index:0,
      delta:{type:'text_delta',text:chunk}},session_id:sessionId,parent_tool_use_id:null,uuid:`delta-${index}`});
  return text;
}

readline.createInterface({input:process.stdin,terminal:false}).on('line',line=>{stdin+=`${line}\n`;});
process.stdin.on('end',()=>{
  stdin=stdin.replace(/\r?\n$/,'');
  if(logPath) fs.appendFileSync(logPath,`${JSON.stringify({args:process.argv.slice(2),stdin})}\n`);
  if(scenario==='malformed') {
    process.stdout.write('{broken\n');
    return;
  }
  if(scenario==='large-frame') {
    process.stdout.write(`${'x'.repeat(1024*1024+32)}\n`);
    return;
  }
  init();
  if(scenario==='crash') {
    setTimeout(()=>process.exit(7),0);
    return;
  }
  if(scenario==='missing-result') return;
  if(scenario==='slow') {
    setTimeout(()=>{
      streamText('你好，世界');
      result();
    },2000);
    return;
  }
  if(scenario==='permission-denied') {
    send({type:'system',subtype:'permission_denied',session_id:sessionId,
      tool_name:'Bash',reason:'Native policy denied the command',uuid:'permission-event'});
    streamText('未执行受保护命令');
    result({text:'未执行受保护命令'});
    return;
  }
  if(scenario==='utf8') {
    const line=`${JSON.stringify({type:'stream_event',event:{type:'content_block_delta',index:0,
      delta:{type:'text_delta',text:`汉字${'界'.repeat(20000)}`}},session_id:sessionId,
    parent_tool_use_id:null,uuid:'utf8-event'})}\n`;
    const bytes=Buffer.from(line,'utf8');
    const split=bytes.indexOf(Buffer.from('汉'))+1;
    process.stdout.write(bytes.subarray(0,split));
    setTimeout(()=>{
      const remainder=bytes.subarray(split);
      const end=Math.floor(remainder.length/2);
      process.stdout.write(remainder.subarray(0,end));
      setTimeout(()=>{
        process.stdout.write(remainder.subarray(end));
        result({text:`汉字${'界'.repeat(20000)}`});
      },10);
    },10);
    return;
  }
  if(scenario==='late-after-result') {
    streamText('你好，世界');
    result();
    send({type:'stream_event',event:{type:'content_block_delta',index:0,
      delta:{type:'text_delta',text:'late'}},session_id:sessionId,parent_tool_use_id:null,uuid:'late-event'});
    return;
  }
  if(scenario==='result-fail') {
    result({subtype:'error_max_turns',isError:true,text:'达到回合上限'});
    return;
  }
  if(scenario==='exit-7') {
    streamText('你好，世界');
    result();
    process.exitCode=7;
    return;
  }
  send({type:'assistant',message:{id:'assistant-1',type:'message',role:'assistant',
    content:[{type:'tool_use',id:'tool-1',name:'Read',input:{file_path:'README.md'}}]},
  session_id:sessionId,parent_tool_use_id:null,uuid:'assistant-event'});
  send({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'tool-1',
    content:'README content',is_error:false}]},session_id:sessionId,parent_tool_use_id:null,uuid:'user-event'});
  streamText('你好，世界');
  result();
});
