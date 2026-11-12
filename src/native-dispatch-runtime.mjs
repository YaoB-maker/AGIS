import path from 'node:path';
import {createDispatchService} from './dispatch.mjs';
import {createNativeAuthorityVerifier} from './native-authority.mjs';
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
  const host=options.host||createNativeDispatchHost({
    bindings,connectionFile,endpoint,startupInstance,
    authorizationForJob:options.authorizationForJob||nativeAuthorizationForJob,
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
  return {service,bindings,host,connectionFile,close};
}
