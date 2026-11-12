import crypto from 'node:crypto';

export function createRequestTrust({host,getPort}){
  if(!['127.0.0.1','localhost','::1'].includes(host))throw new Error('AGIS HTTP must bind a loopback address');
  const token=crypto.randomBytes(32).toString('hex');
  const reject=(code,message,statusCode=403)=>{throw Object.assign(new Error(message),{code,statusCode});};
  return {
    inspect(req){
      const allowed=new Set(['127.0.0.1:'+getPort(),'localhost:'+getPort(),'[::1]:'+getPort()]);
      const authority=req.headers.host;
      if(typeof authority!=='string'||!allowed.has(authority))reject('host_rejected','Unrecognized local application host');
      if(typeof req.url!=='string'||!req.url.startsWith('/')||req.url.startsWith('//'))reject('invalid_request','Invalid request target',400);
      const origin='http://'+authority,url=new URL(req.url,origin);
      if(req.headers.origin!==undefined&&req.headers.origin!==origin)reject('origin_rejected','Request origin does not match this application');
      if(url.pathname.startsWith('/api/')&&req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site']))reject('origin_rejected','Cross-origin application access is not allowed');
      if(url.pathname==='/api/client-session'){
        if(req.method!=='GET'||req.headers['x-agis-client']!=='1')reject('unauthorized_client','Explicit local client initialization is required');
        return {url,session:{token}};
      }
      if(!['GET','HEAD'].includes(req.method)&&url.pathname.startsWith('/api/')){
        const supplied=req.headers['x-agis-client-token'];
        if(typeof supplied!=='string'||!/^[a-f0-9]{64}$/.test(supplied)||!crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(token)))reject('unauthorized_write','A valid application session token is required');
        const contentType=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
        const expected=url.pathname==='/api/uploads'&&req.method==='POST'?'application/octet-stream':'application/json';
        if(contentType!==expected)reject('unsupported_content_type','Expected '+expected,415);
      }
      return {url};
    },
  };
}
