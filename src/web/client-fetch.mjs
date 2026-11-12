// Explicit local application client; this token is not a dispatch controller authorization.
export function createClientFetch({fetchImpl=(...args)=>globalThis.fetch(...args)}={}){
  const sessions=new Map();
  async function session(origin){
    if(!sessions.has(origin)){
      const request=fetchImpl(origin+'/api/client-session',{headers:{'X-AGIS-Client':'1'},signal:AbortSignal.timeout(5000)}).then(async response=>{
        if(!response.ok)throw new Error('Local application session initialization failed');
        const data=await response.json();
        if(typeof data.token!=='string'||!/^[a-f0-9]{64}$/.test(data.token))throw new Error('Invalid application session response');
        return data.token;
      }).catch(error=>{sessions.delete(origin);throw error;});
      sessions.set(origin,request);
    }
    return sessions.get(origin);
  }
  return async function clientFetch(url,options={}){
    const method=String(options.method||'GET').toUpperCase();
    if(['GET','HEAD'].includes(method))return fetchImpl(url,options);
    const base=typeof location==='undefined'?undefined:location.href;
    const target=new URL(url,base);
    if(!['127.0.0.1','localhost','[::1]'].includes(target.hostname)||target.protocol!=='http:')throw new Error('Application writes require a local HTTP endpoint');
    const headers=new Headers(options.headers);
    if(!headers.has('Content-Type'))headers.set('Content-Type',target.pathname==='/api/uploads'?'application/octet-stream':'application/json');
    const body=options.body;
    const replayable=body==null||typeof body==='string'||body instanceof ArrayBuffer||ArrayBuffer.isView(body)||(typeof Blob!=='undefined'&&body instanceof Blob);
    for(let attempt=0;attempt<2;attempt++){
      headers.set('X-AGIS-Client-Token',await session(target.origin));
      const response=await fetchImpl(url,{...options,headers});
      const error=response.status===403?await response.clone().json().catch(()=>null):null;
      if(error?.code!=='unauthorized_write')return response;
      // This exact response comes from the guard before any side effect or request body processing.
      sessions.delete(target.origin);
      if(attempt||!replayable)return response;
    }
  };
}
export const clientFetch=createClientFetch();
