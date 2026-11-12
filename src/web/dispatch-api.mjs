import {dispatchCapabilities} from '../dispatch-contract.mjs';
import {redactDiagnostics} from '../diagnostics.mjs';

// Tool credentials resolve to a frozen host context; application tokens never provide that authority.
export function createDispatchApi({service,resolveContext,nativeBindings,capabilities=dispatchCapabilities}={}){
  return async function handle({req,url,json,readBody}){
    if(url.pathname==='/api/native-tools'){
      if(req.method!=='POST'){json(405,{code:'invalid_request',error:'POST required'});return true;}
      if(!service||!nativeBindings){json(503,{code:'dispatch_unavailable',error:'Native tool binding is not enabled'});return true;}
      try{
        const body=JSON.parse(await readBody(req));
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['operation','arguments','source'].includes(k))||!['capabilities','dispatch','status','wait','cancel'].includes(body.operation)||!body.arguments||typeof body.arguments!=='object'||Array.isArray(body.arguments))throw Object.assign(Error('Invalid native tool envelope'),{code:'invalid_request',statusCode:400});
        const context=await nativeBindings.resolve(req.headers['x-agis-tool-token'],body.source,{operation:body.operation});
        if(!context){json(403,{code:'context_unbound',error:'A bound native tool credential is required'});return true;}
        const args=body.arguments,allowed=body.operation==='wait'?['batchId','after','timeoutMs']:['status','cancel'].includes(body.operation)?['batchId']:[];
        if(body.operation!=='dispatch'&&Object.keys(args).some(k=>!allowed.includes(k)))throw Object.assign(Error('Unexpected tool arguments'),{code:'invalid_request',statusCode:400});
        nativeBindings.assertCurrent(context,{operation:body.operation});
        let result;
        if(body.operation==='capabilities'){
          const all=capabilities(),grant=context.authorization;
          result={...all,adapters:all.adapters.filter(a=>grant.allowedAdapters.includes(a.id)),authorization:{id:grant.id,allowedPaths:grant.allowedPaths,acceptance:grant.acceptance,maxTaskMs:grant.maxTaskMs,maxCalls:grant.maxCalls,maxActiveMs:grant.maxActiveMs},...(service.usage?{usage:service.usage(context)}:{})};
        }
        else if(body.operation==='dispatch')result=service.submit(args,context);
        else{
          if(typeof args.batchId!=='string'||! /^[a-zA-Z0-9_-]{1,150}$/.test(args.batchId))throw Object.assign(Error('Invalid batch ID'),{code:'invalid_request',statusCode:400});
          if(body.operation==='status')result=service.get(context,args.batchId);
          else if(body.operation==='cancel')result=service.cancel(context,args.batchId);
          else {const {batchId,...wait}=args;result=await service.wait(context,batchId,wait);}
        }
        nativeBindings.assertCurrent(context,{operation:body.operation});
        json(body.operation==='dispatch'?202:200,result);
      }catch(error){json(error.statusCode||(error instanceof SyntaxError?400:409),{code:error.code||'native_tool_error',error:redactDiagnostics(error.message)});}
      return true;
    }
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
