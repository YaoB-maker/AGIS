import {createDispatchInput, dispatchError} from '../dispatch-contract.mjs';
import {createControllerBudget} from '../agent-budget.mjs';
import {redactDiagnostics} from '../diagnostics.mjs';
import {guardRequest} from './request-guard.mjs';

const OPERATIONS = new Set(['capabilities','dispatch','status','wait','cancel']);
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,150}$/.test(value);
const fail = (code, message, statusCode = 400) => Object.assign(dispatchError(code,message),{statusCode});

function object(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).some(key=>!allowed.includes(key)))
    throw fail('invalid_request','Unexpected tool arguments');
  return value;
}

function within(target, scope) {
  return scope === '.' || target === scope || target.startsWith(scope+'/');
}

export function createDispatchApi({cwd=process.cwd(),dispatcher,registry,nativeBindings,resolveUser=()=>null}={}) {
  const auth = context => ({userId:context.userId || 'local-user'});
  function task(context, id) {
    if (!identifier(id)) throw fail('invalid_request','Invalid task identifier');
    const value = dispatcher.get(auth(context),id);
    if (value.controllerWorkId !== context.controllerWorkId)
      throw fail('context_mismatch','Task belongs to another controller',403);
    return value;
  }
  return {
    async handle({req,url,json,readBody}) {
      const native = url.pathname === '/api/native-tools';
      const ui = url.pathname.match(/^\/api\/dispatch\/([a-zA-Z0-9_-]{1,150})\/(respond|reconcile|responses\/([a-zA-Z0-9_-]{1,150}))$/);
      if (!native && !ui) return false;
      try {
        guardRequest(req,{write:req.method!=='GET',jsonContentType:req.method!=='GET'});
        if (!dispatcher || !nativeBindings) throw fail('dispatch_unavailable','Native dispatch is unavailable',503);
        if (ui) {
          if (req.headers['x-agis-tool-token']) throw fail('user_context_required','User response requires a trusted UI session',403);
          const user = await resolveUser(req);
          if (!user?.userId) throw fail('user_context_required','User response requires a trusted UI session',403);
          let value;
          if (ui[2] === 'reconcile') {
            if(req.method!=='POST')throw fail('invalid_request','POST required',405);
            object(JSON.parse(await readBody(req)),[]);
            value=await dispatcher.reconcile(user,ui[1]);
          } else if (ui[2] === 'respond') {
            if (req.method !== 'POST') throw fail('invalid_request','POST required',405);
            const input = JSON.parse(await readBody(req));
            if (input.taskId !== undefined && input.taskId !== ui[1]) throw fail('invalid_request','Task binding mismatch');
            value = await dispatcher.respond(user,{...input,taskId:ui[1]});
          } else {
            if (req.method !== 'GET') throw fail('invalid_request','GET required',405);
            value = dispatcher.getResponse(user,ui[1],ui[3]);
          }
          json(200,value);return true;
        }
        if (req.method !== 'POST') throw fail('invalid_request','POST required',405);
        const body = object(JSON.parse(await readBody(req)),['operation','arguments','source']);
        if (!OPERATIONS.has(body.operation)) throw fail('invalid_request','Unknown native tool operation');
        const context = await nativeBindings.resolve(req.headers['x-agis-tool-token'],body.source,{operation:body.operation});
        if (!context) throw fail('context_unbound','A host-bound tool credential is required',403);
        nativeBindings.assertCurrent(context,{operation:body.operation});
        const grant = context.authorization;
        let value;
        if (body.operation === 'capabilities') {
          object(body.arguments,[]);
          value = {connections:registry.listAgentCapabilities(auth(context)).filter(item=>grant.connectionIds?.includes(item.id)),
            authorization:{id:grant.id,allowedPaths:grant.allowedPaths,acceptance:grant.acceptance,
              maxTaskMs:grant.maxTaskMs,maxCalls:grant.maxCalls,maxActiveMs:grant.maxActiveMs}};
        } else if (body.operation === 'dispatch') {
          const args = object(body.arguments,['requestId','tasks']);
          const input = createDispatchInput({...args,controllerWorkId:context.controllerWorkId,workspaceRoot:context.workspaceRoot});
          if (!Array.isArray(grant.connectionIds) || !Array.isArray(grant.allowedPaths) || !Array.isArray(grant.acceptance))
            throw fail('authorization_missing','Host dispatch authorization is incomplete',403);
          for (const child of input.tasks) {
            if (!grant.connectionIds.includes(child.connectionId) ||
              child.allowedPaths.some(target=>!grant.allowedPaths.some(scope=>within(target,scope))) ||
              child.budgetMs > grant.maxTaskMs)
              throw fail('scope_expansion','Task exceeds frozen host authorization',403);
          }
          if (!Number.isSafeInteger(grant.maxCalls) || grant.maxCalls < 1 ||
            !Number.isSafeInteger(grant.maxActiveMs) || grant.maxActiveMs < 1 ||
            !Number.isSafeInteger(grant.maxTaskMs) || grant.maxTaskMs < 1)
            throw fail('authorization_missing','Host budget authorization is incomplete',403);
          createControllerBudget({cwd,controllerWorkId:context.controllerWorkId,
            maxCalls:grant.maxCalls,maxActiveMs:grant.maxActiveMs}).freeze();
          // Revalidate the binding immediately before the first durable side effect.
          nativeBindings.assertCurrent(context,{operation:body.operation});
          value = dispatcher.submit(auth(context),{requestId:input.requestId,
            controllerWorkId:input.controllerWorkId,workspaceRoot:input.workspaceRoot,
            tasks:input.tasks.map(({cwd,...child})=>({...child,
              acceptance:[...new Set([...grant.acceptance,...child.acceptance])]}))});
        } else if (body.operation === 'cancel') {
          object(body.arguments,[]);
          value = await dispatcher.stop(auth(context),context.controllerWorkId);
        } else {
          const args = object(body.arguments,body.operation==='wait'?['taskId','cursor','timeoutMs']:['taskId']);
          task(context,args.taskId);
          value = body.operation === 'status' ? dispatcher.get(auth(context),args.taskId) :
            await dispatcher.wait(auth(context),args.taskId,{cursor:args.cursor??0,timeoutMs:args.timeoutMs??1000});
        }
        nativeBindings.assertCurrent(context,{operation:body.operation});
        json(body.operation==='dispatch'?202:200,value);
      } catch(error) {
        json(error.statusCode || (error instanceof SyntaxError?400:409),{
          code:error.code||error.reasonCode||'dispatch_error',error:redactDiagnostics(error.message)});
      }
      return true;
    },
  };
}
