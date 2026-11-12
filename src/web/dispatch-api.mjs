import {dispatchCapabilities} from '../dispatch-contract.mjs';
import {redactDiagnostics} from '../diagnostics.mjs';

// Tool credentials resolve to a frozen host context; application tokens never provide that authority.
export function createDispatchApi({service,resolveContext,capabilities=dispatchCapabilities}={}){
  return async function handle({req,url,json,readBody}){
    if(url.pathname!=='/api/dispatch'&&!url.pathname.startsWith('/api/dispatch/'))return false;
    const send=(code,data)=>{json(code,data);return true;};
    if(!service||typeof resolveContext!=='function')return send(503,{code:'dispatch_unavailable',error:'Dispatch tool binding is not enabled'});
    try{
      const credential=req.headers['x-agis-tool-token'];
      const context=typeof credential==='string'&&credential?await resolveContext(credential):null;
      if(!context)return send(403,{code:'context_unbound',error:'A bound tool credential is required'});
      if(url.pathname==='/api/dispatch/capabilities'){
        if(req.method!=='GET')return send(405,{error:'GET required'});
        const result=capabilities();
        return send(200,{...result,adapters:result.adapters.filter(a=>context.authorization.allowedAdapters.includes(a.id))});
      }
      if(url.pathname==='/api/dispatch'){
        if(req.method!=='POST')return send(405,{error:'POST required'});
        return send(202,service.submit(JSON.parse(await readBody(req)),context));
      }
      const match=url.pathname.match(/^\/api\/dispatch\/([a-zA-Z0-9_-]{1,150})(?:\/(wait|cancel))?$/);
      if(!match)return send(404,{error:'Unknown dispatch operation'});
      if(!match[2])return req.method==='GET'?send(200,service.get(context,match[1],{after:Number(url.searchParams.get('after')||0)})):send(405,{error:'GET required'});
      if(req.method!=='POST')return send(405,{error:'POST required'});
      const body=JSON.parse(await readBody(req));
      if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['after','timeoutMs'].includes(key)))return send(400,{error:'Invalid dispatch operation parameters'});
      return send(200,match[2]==='wait'?await service.wait(context,match[1],body):service.cancel(context,match[1]));
    }catch(error){return send(error.statusCode||(error instanceof SyntaxError?400:409),{code:error.code||'dispatch_error',error:redactDiagnostics(error.message)});}
  };
}
