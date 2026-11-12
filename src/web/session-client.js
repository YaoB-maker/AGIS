// Load before every application script; token stays in memory and never enters URL or storage.
(function(){
  'use strict';
  let session;
  async function getToken(){
    if(!session)session=fetch('/api/client-session',{headers:{'X-AGIS-Client':'1'}}).then(async response=>{
      if(!response.ok)throw Error('本机应用会话初始化失败，请刷新重试');
      return (await response.json()).token;
    }).catch(error=>{session=null;throw error;});
    return session;
  }
  window.agisFetch=async function(url,options={}){
    const method=String(options.method||'GET').toUpperCase();
    if(['GET','HEAD'].includes(method))return fetch(url,options);
    const target=new URL(url,location.href);
    if(target.origin!==location.origin)throw Error('应用写请求不能发送到其他来源');
    const headers=new Headers(options.headers);
    if(!headers.has('Content-Type'))headers.set('Content-Type',target.pathname==='/api/uploads'?'application/octet-stream':'application/json');
    const body=options.body;
    const replayable=body==null||typeof body==='string'||body instanceof ArrayBuffer||ArrayBuffer.isView(body)||(typeof Blob!=='undefined'&&body instanceof Blob);
    for(let attempt=0;attempt<2;attempt++){
      headers.set('X-AGIS-Client-Token',await getToken());
      const response=await fetch(url,{...options,headers});
      const error=response.status===403?await response.clone().json().catch(()=>null):null;
      if(error?.code!=='unauthorized_write')return response;
      session=null;
      if(attempt||!replayable)return response;
    }
  };
})();
