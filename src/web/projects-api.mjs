export async function handleProjectsApi({req,url,json,readBody,manager,error}){
 if(url.pathname!=='/api/projects'&&!url.pathname.startsWith('/api/projects/'))return false;
 const send=(status,data)=>{json(status,data);return true;};
 try{
  if(!manager)return send(503,{error:error?.message||'项目管理暂不可用，原记录未覆盖',reason:error?.reason||'unavailable'});
  const body=async()=>{let value;try{value=JSON.parse(await readBody(req));}catch{throw Object.assign(new Error('请求必须是JSON对象'),{statusCode:400});}if(!value||Array.isArray(value)||typeof value!=='object')throw Object.assign(new Error('请求必须是JSON对象'),{statusCode:400});return value;};
  if(url.pathname==='/api/projects'){
   if(req.method==='GET')return send(200,manager.list());
   if(req.method==='POST')return send(201,{project:manager.register(await body())});
   return send(405,{error:'仅支持GET或POST'});
  }
  if(url.pathname==='/api/projects/control')return req.method==='POST'?send(200,{control:manager.setControl(await body())}):send(405,{error:'仅支持POST'});
  if(url.pathname==='/api/projects/startup')return req.method==='POST'?send(200,{startup:manager.setStartup(await body())}):send(405,{error:'仅支持POST'});
  if(url.pathname==='/api/projects/rehearsal')return req.method==='POST'?send(201,{projects:await manager.createRehearsal(await body())}):send(405,{error:'仅支持POST'});
  const settings=url.pathname.match(/^\/api\/projects\/([A-Za-z0-9_-]+)\/settings$/);
  if(settings){if(req.method==='GET')return send(200,{settings:manager.getProjectSettings(settings[1])});if(req.method==='PATCH')return send(200,{settings:manager.setProjectSettings(settings[1],await body())});return send(405,{error:'仅支持GET或PATCH'});}
  const route=url.pathname.match(/^\/api\/projects\/([A-Za-z0-9_-]+)\/(control|goals)(?:\/([A-Za-z0-9_-]+))?(?:\/(plan|approve|start|pause|resume|stop|extend|preview|adopt|delivery))?$/);
  if(!route)return send(404,{error:'项目接口不存在'});
  const [,pid,kind,gid,action]=route;
  if(kind==='control'){if(gid||action)return send(404,{error:'接口不存在'});return req.method==='POST'?send(200,{project:manager.setProjectControl(pid,await body())}):send(405,{error:'仅支持POST'});}
  if(!gid){if(req.method==='GET')return send(200,{goals:manager.listGoals(pid)});if(req.method==='POST')return send(201,{goal:manager.createGoal(pid,await body())});return send(405,{error:'仅支持GET或POST'});}
  if(!action){if(req.method==='GET')return send(200,{goal:manager.getGoal(pid,gid)});if(req.method==='PATCH')return send(200,{goal:manager.edit(pid,gid,await body())});return send(405,{error:'仅支持GET或PATCH'});}
  if(action==='delivery')return req.method==='GET'?send(200,manager.delivery(pid,gid)):send(405,{error:'仅支持GET'});
  if(req.method!=='POST')return send(405,{error:'操作需要POST'});
  const value=await manager[action](pid,gid,await body());return send(action==='start'?202:200,value?.goal&&typeof value.goal==='object'?value:{goal:value});
 }catch(e){return send(e.statusCode||409,{error:e.message||'项目操作未完成',reason:e.reason||'operation_failed'});}
}
