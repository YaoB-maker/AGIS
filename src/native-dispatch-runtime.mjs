import path from 'node:path';
import {createDispatchService} from './dispatch.mjs';
import {createNativeAuthorityVerifier} from './native-authority.mjs';
import {loadNativeAuthorizationPolicy} from './native-authorization-policy.mjs';
import {createNativeDispatchHost,nativeAuthorizationForJob} from './native-dispatch-host.mjs';
import {createNativeToolBindings} from './native-tool-bindings.mjs';
import {resolveHermesRuntime} from './settings.mjs';

export function createNativeDispatchRuntime({
  cwd,startupInstance,endpoint,getJob,getNativeContext,options={},
}){
  const ownedService=!options.service;
  const service=options.service||createDispatchService({
    cwd,adapters:options.adapters,executeTask:options.executeTask,resolveIdentity:options.resolveIdentity,
  });
  const ownedBindings=!options.nativeBindings;
  const bindings=options.nativeBindings||createNativeToolBindings({
    verifyCurrent:options.verifyCurrent||createNativeAuthorityVerifier({
      cwd,getJob,getNativeContext,inspectNative:options.inspectNative,
    }),
    pendingTimeoutMs:options.pendingTimeoutMs,
  });
  const ownedHost=!options.host;
  const connectionFile=options.connectionFile||path.join(
    resolveHermesRuntime().root,'plugins','agis-dispatch','connection.json',
  );
  const authorizationPolicy=options.authorizationForJob?null:loadNativeAuthorizationPolicy({
    cwd,file:options.authorizationFile,env:options.env,
  });
  const host=options.host||createNativeDispatchHost({
    bindings,connectionFile,endpoint,startupInstance,
    authorizationForJob:options.authorizationForJob
      || (authorizationPolicy
        ? ()=>structuredClone(authorizationPolicy)
        : job=>{
            const snapshot=job?.dispatchAuthorization;
            return snapshot&&typeof snapshot==='object'?structuredClone(snapshot):nativeAuthorizationForJob(job);
          }),
  });
  let closePromise=null;
  function close(){
    if(closePromise)return closePromise;
    closePromise=(async()=>{
      let failure;
      for(const [owned,resource] of [
        [ownedHost,host],[ownedBindings,bindings],[ownedService,service],
      ]){
        if(!owned||typeof resource?.close!=='function')continue;
        try{await resource.close();}catch(error){failure||=error;}
      }
      if(failure)throw failure;
    })();
    return closePromise;
  }
  return {service,bindings,host,connectionFile,authorizationPolicy,close};
}
