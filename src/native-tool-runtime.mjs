import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createConnectionStore} from './agents/connection-store.mjs';
import {createAgentRegistry} from './agents/registry.mjs';
import {createDispatcher} from './dispatch.mjs';
import {createNativeToolBindings} from './native-tool-bindings.mjs';
import {createNativeAuthorityVerifier} from './native-authority.mjs';
import {createNativeDispatchHost} from './native-dispatch-host.mjs';
import {workspaceState} from './chat-workspace.mjs';
import {createDispatchApi} from './web/dispatch-api.mjs';

export function createNativeToolRuntime({cwd,endpoint,getJob,leases,options={}}) {
  const contexts = new Map();
  const registry = options.registry || createAgentRegistry({store:createConnectionStore({cwd})});
  const dispatcher = options.dispatcher || createDispatcher({cwd,registry,leases});
  const bindings = createNativeToolBindings({verifyCurrent:options.verifyCurrent || createNativeAuthorityVerifier({
    cwd,getJob,getNativeContext:id=>contexts.get(id),inspectNative:options.inspectNative,
  })});
  const connectionFile = options.connectionFile || path.join(cwd,'.agis','hermes-tools','connection.json');
  const host = createNativeDispatchHost({bindings,connectionFile,endpoint,startupInstance:randomUUID(),
    authorizationForJob:job=>contexts.get(job.id).authorization});
  const api = createDispatchApi({cwd,dispatcher,registry,nativeBindings:bindings,resolveUser:options.resolveUser});
  let closed = false;
  return {
    api,connectionFile,
    async handle(agent,message,emit,controls) {
      if (closed) throw new Error('Native tool runtime is closed');
      const job = getJob(controls.jobId);
      if (!job) throw new Error('Native parent job is unavailable');
      const selectedWorkspaceRoot = workspaceState(cwd).selectedPath;
      const workspaceRoot = selectedWorkspaceRoot || cwd;
      const authorization = structuredClone(options.authorizationForJob?.(job) || {
        id:'native-'+job.id,connectionIds:[],allowedPaths:[],acceptance:[],
        maxCalls:job.policy?.limits?.maxTasks || 4,maxTaskMs:job.policy?.limits?.jobBudgetMs || 900000,
        maxActiveMs:job.policy?.limits?.jobBudgetMs || 900000,
      });
      const context = {jobId:job.id,requestId:job.requestId,selectedWorkspaceRoot,workspaceRoot,authorization};
      contexts.set(job.id,context);
      let stopping;
      const stopChildren = () => stopping ||= dispatcher.stop({userId:'local-user'},job.id)
        .catch(error=>{if(error.code!=='task_not_found')throw error;});
      const onAbort = () => {stopChildren().catch(()=>{});};
      controls.signal?.addEventListener('abort',onAbort,{once:true});
      try {
        return await agent.handle(message,emit,{...controls,nativeBindingHandshake:true,
          onNativeSession:event=>{
            const nativeSession = {sessionId:event.sessionId,taskId:event.taskId,sessionKey:event.sessionKey,
              workspaceRoot:event.cwd,profile:event.profile};
            if(!selectedWorkspaceRoot)context.workspaceRoot=event.cwd;
            context.nativeSession = nativeSession;
            return host.prepare({job,nativeSession,parentSignal:controls.signal});
          },
          onNativeAdmission:proof=>host.authorize({jobId:job.id,proof}),
        });
      } finally {
        controls.signal?.removeEventListener('abort',onAbort);
        try {
          if(typeof dispatcher.stop==='function')await stopChildren();
        } finally {
          try {host.revokeController(job.id);} finally {contexts.delete(job.id);}
        }
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      host.close();bindings.close();
      if (!options.dispatcher) await dispatcher.close();
    },
  };
}
