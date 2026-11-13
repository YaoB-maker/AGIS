import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createConnectionStore} from '../src/agents/connection-store.mjs';
import {createAgentRegistry} from '../src/agents/registry.mjs';
import {createDispatcher} from '../src/dispatch.mjs';
import {createNativeToolBindings} from '../src/native-tool-bindings.mjs';
import {createDispatchApi} from '../src/web/dispatch-api.mjs';

test('real Python tools dispatch to two stub connections and return durable original-call results',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-python-tools-'));
  const store=createConnectionStore({cwd});
  const connections=['unknown-one','unknown-two'].map(displayName=>store.createConnection({schemaVersion:1,
    displayName,kind:'agent',enabled:true,allowedRoles:['execute'],driverId:'acp-stdio',driverVersion:'1',
    transport:'stdio',launch:{executable:process.execPath,args:[],envRefs:{}}}));
  const starts=[];
  const driver={async open(snapshot){return {status:'ready',connectionId:snapshot.connectionId};},
    async start(handle,input){starts.push(handle.connectionId);return {nativeSessionId:handle.connectionId,
      nativeTurnId:input.taskId,terminal:{status:'completed'}};},
    async read(){return {events:[],cursor:0};},async cancel(){return {confirmed:true};},
    async close(){},async reconcile(){return {status:'completed'};},async continue(){},async respond(){}};
  const drivers={resolveDriver:()=>driver};
  const registry=createAgentRegistry({store,drivers});
  const dispatcher=createDispatcher({cwd,store,registry,drivers});
  const source={sessionId:'session',taskId:'session',sessionKey:'route',workspaceRoot:cwd,profile:'default'};
  const proof={...source,admissionId:'admission',gatewayInstanceId:'gateway',gatewayEpoch:1,executionGeneration:1,status:'started'};
  const bindings=createNativeToolBindings({verifyCurrent:async()=>proof});
  const token=bindings.bind({controllerWorkId:'python-parent',sessionId:'session',workspaceRoot:cwd,
    authorization:{id:'grant',connectionIds:connections.map(c=>c.id),allowedPaths:['src'],acceptance:['checked'],
      maxCalls:2,maxTaskMs:2000,maxActiveMs:4000}},proof);
  const api=createDispatchApi({cwd,dispatcher,registry,nativeBindings:bindings});
  const server=http.createServer(async(req,res)=>{
    const json=(code,value)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(value));};
    const readBody=async()=>{let body='';for await(const piece of req)body+=piece;return body;};
    await api.handle({req,url:new URL(req.url,'http://127.0.0.1'),json,readBody});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await dispatcher.close();bindings.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(cwd,{recursive:true,force:true});});
  const connectionFile=path.join(cwd,'connection.json');
  fs.writeFileSync(connectionFile,JSON.stringify({endpoint:'http://127.0.0.1:'+server.address().port,toolToken:token}));
  const tool=fileURLToPath(new URL('../tools/hermes-agis-tool.py',import.meta.url));
  const script=`
import importlib.util,json,sys,time
spec=importlib.util.spec_from_file_location('agis_tool',sys.argv[1])
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
module.bound_route=lambda:'route'
class Context:
 profile_name='default'
 def session_cwd(self):return sys.argv[2]
ctx=Context()
def call(op,args):return module.call(ctx,op,args,task_id='session',session_id='session')
cap=call('capabilities',{})
ids=json.loads(sys.argv[3])
tasks=[{'taskId':'child'+str(i),'role':'execute','connectionId':id,'revision':1,'goal':'Implement checked feature',
 'allowedPaths':['src/'+str(i)],'acceptance':['checked'],'dependsOn':[],'budgetMs':2000} for i,id in enumerate(ids)]
receipt=call('dispatch',{'requestId':'python-request','tasks':tasks})
assert receipt==call('dispatch',{'requestId':'python-request','tasks':tasks})
states=[]
for task in receipt['taskIds']:
 for attempt in range(100):
  result=call('wait',{'taskId':task,'cursor':0,'timeoutMs':100})
  if result['terminal']:break
  time.sleep(.01)
 states.append(call('status',{'taskId':task}))
third=call('dispatch',{'requestId':'over-budget','tasks':[{**tasks[0],'taskId':'third'}]})
for attempt in range(100):
 over=call('wait',{'taskId':third['taskIds'][0],'timeoutMs':100})
 if over['terminal']:break
assert call('status',{'taskId':third['taskIds'][0]})['reasonCode']=='controller_budget_exhausted'
print(json.dumps({'connections':len(cap['connections']),'tasks':len(receipt['taskIds']),'statuses':[s['status'] for s in states],'overBudget':over['status']}))
`;
  const output=await new Promise((resolve,reject)=>{
    const child=spawn('python',['-I','-c',script,tool,cwd,JSON.stringify(connections.map(c=>c.id))],{
      windowsHide:true,env:{...process.env,AGIS_TOOL_CONNECTION:connectionFile},stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    child.on('error',reject);child.on('close',code=>code===0?resolve(stdout):reject(new Error(stderr)));
  });
  assert.deepEqual(JSON.parse(output),{connections:2,tasks:2,statuses:['succeeded','succeeded'],overBudget:'failed'});
  assert.equal(starts.length,2);
});
