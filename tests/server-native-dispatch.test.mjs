import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {startServer} from '../src/web/server.mjs';
import {clientFetch} from '../src/web/client-fetch.mjs';

const until=async check=>{
  for(let attempt=0;attempt<400;attempt++){
    if(await check())return;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  throw Error('fixture timeout');
};

test('production server wires one native job to dispatch tools and removes its connection on stop',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'agis-server-native-dispatch-'));
  const connectionFile=path.join(cwd,'hermes-plugin','connection.json');
  fs.mkdirSync(path.join(cwd,'.agis'),{recursive:true});
  fs.writeFileSync(path.join(cwd,'.agis','native-dispatch-authorization.json'),JSON.stringify({
    version:1,id:'approval1',revision:1,allowedAdapters:['fixture'],allowedPaths:['out'],
    acceptance:['fixture acceptance'],maxTaskMs:10000,maxCalls:2,maxActiveMs:20000,verificationPolicy:'session',
  }));
  const source={sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',cwd,profile:'default'};
  const authority={sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default',admissionId:'admit1',gatewayInstanceId:'gateway1',gatewayEpoch:2,executionGeneration:3,status:'started'};
  let verifications=0,executions=0;
  const runtime=await startServer({
    cwd,port:0,
    createAgent:()=>({handle:async(_message,_emit,options)=>{
      assert.equal(options.nativeBindingHandshake,true);
      assert.equal(options.onNativeSession(source).admissionHandshake,true);
      options.onNativeAdmission(authority);
      await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
    }}),
    dispatchOptions:{
      enabled:true,
      connectionFile,
      inspectNative:async ({job})=>{
        verifications++;
        assert.equal(job.nativeMode,true);
        assert.equal(job.nativeSession.sessionKey,'gui:session1');
        return {...authority,ok:true,source:'native_gateway_inspection',controllerWorkId:job.id};
      },
      adapters:[{id:'fixture',name:'Fixture',roleCapabilities:['execute'],strengths:['test'],quota:'free'}],
      executeTask:async({task})=>{
        executions++;
        fs.mkdirSync(path.join(cwd,'out'),{recursive:true});
        fs.writeFileSync(path.join(cwd,'out',task.id+'.txt'),'fixture complete');
        return {status:'ok',summary:'fixture complete',evidence:{commands:[],changedFiles:['out/'+task.id+'.txt']}};
      },
    },
  });
  t.after(async()=>{
    runtime.server.closeAllConnections();
    await runtime.close();
    fs.rmSync(cwd,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+runtime.port;
  const submitted=await clientFetch(base+'/api/jobs',{method:'POST',body:JSON.stringify({message:'原生分发接线测试',requestId:'job-request'})});
  assert.equal(submitted.status,202);
  const job=await submitted.json();
  await until(()=>fs.existsSync(connectionFile));
  const connection=JSON.parse(fs.readFileSync(connectionFile,'utf8'));
  const input={protocolVersion:1,requestId:'dispatch-request',authorizationId:'approval1',tasks:[{id:'t1',role:'execute',goal:'Execute the explicit fixture task',adapterId:'fixture',allowedPaths:['out'],acceptance:['fixture acceptance'],dependsOn:[],budgetMs:1000}]};
  let response=await clientFetch(base+'/api/native-tools',{
    method:'POST',headers:{'X-AGIS-Tool-Token':connection.toolToken},
    body:JSON.stringify({operation:'dispatch',arguments:input,source:{sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default'}}),
  });
  const receipt=await response.json();
  assert.equal(response.status,202,JSON.stringify({...receipt,verifications}));
  await until(()=>{
    try{
      const state=JSON.parse(fs.readFileSync(path.join(cwd,'.agis','dispatch','state.json'),'utf8'));
      return state.batches[receipt.batchId]?.status==='succeeded';
    }catch{return false;}
  });
  response=await clientFetch(base+'/api/native-tools',{
    method:'POST',headers:{'X-AGIS-Tool-Token':connection.toolToken},
    body:JSON.stringify({operation:'status',arguments:{batchId:receipt.batchId},source:{sessionId:'native1',taskId:'task1',sessionKey:'gui:session1',workspaceRoot:cwd,profile:'default'}}),
  });
  assert.equal(response.status,200);
  assert.equal((await response.json()).status,'succeeded');
  assert.equal(executions,1);
  assert.equal(verifications,2);

  response=await clientFetch(base+'/api/jobs/'+job.id+'/stop',{method:'POST',body:'{}'});
  assert.equal(response.status,200);
  await until(()=>!fs.existsSync(connectionFile));
});
