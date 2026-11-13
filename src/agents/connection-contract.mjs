const INPUT_FIELDS = new Set(['schemaVersion','displayName','kind','enabled','allowedRoles','driverId','driverVersion',
  'transport','launch','endpoint','profileRef','credentialRef','legacyAdapterIds']);
const HOST_FIELDS = new Set(['id','revision','capabilities','probeEvidence','createdAt','updatedAt','deletedAt']);
const KINDS = new Set(['agent','tool_service','model_provider']);
const ROLES = new Set(['execute','verify']);
const REFERENCE = /^(?:env:[A-Za-z_][A-Za-z0-9_]*|credential:[A-Za-z0-9][A-Za-z0-9_.-]{0,199})$/;
const SECRET_OPTION = /^--?(?:api[-_]?key|access[-_]?token|token|password|secret|authorization)(?:=|$)/i;
const SECRET_TEXT = /\b(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/i;
// Recognize common credential syntax; arbitrary free text cannot be proven secret-free.
const SECRET_ASSIGNMENT = /(?:\b(?:authorization|proxy-authorization|x-api-key)\s*:|\b[A-Za-z_][A-Za-z0-9_]*(?:API_KEY|TOKEN|PASSWORD|SECRET)\s*=)/i;
const SECRET_REFERENCE_FIELD = /(?:\b(?:authorization|proxy-authorization|x-api-key)\s*:|\b(?:api[-_]?key|access[-_]?token|token|password|secret|credential)\b\s*[:=])/i;

export function connectionError(code,message) { return Object.assign(new Error(message),{code}); }
function object(value,name) {
  if(!value || typeof value!=='object' || Array.isArray(value)) throw connectionError('invalid_connection',`${name} must be an object`);
}
function text(value,name,max=4096) {
  if(typeof value!=='string'||!value.trim()||value.length>max||value.includes('\0'))
    throw connectionError('invalid_connection',`${name} must be a non-empty bounded string`);
  return value;
}
function fields(value,allowed,name) {
  object(value,name);
  for(const key of Object.keys(value)) if(!allowed.has(key)) throw connectionError('invalid_connection',`Unsupported ${name} field: ${key}`);
}
function secretFree(value,field) {
  if(SECRET_TEXT.test(value)||SECRET_ASSIGNMENT.test(value))
    throw connectionError('inline_credential',`${field} must use a credential reference`);
  return value;
}
export function validateConnectionInput(input) {
  fields(input,INPUT_FIELDS,'connection');
  return validateConnection(input);
}

/** Validate data only. Unknown driver IDs are retained, never executed here. */
export function validateConnection(input) {
  fields(input,new Set([...INPUT_FIELDS,...HOST_FIELDS]),'connection');
  if(input.schemaVersion!==1) throw connectionError('unsupported_schema','Connection schemaVersion must be 1');
  const result=structuredClone(input);
  result.displayName=secretFree(text(input.displayName,'displayName',200).trim(),'displayName');
  result.kind=input.kind??'agent';
  if(!KINDS.has(result.kind)) throw connectionError('invalid_connection','Invalid connection kind');
  result.enabled=input.enabled??true;
  if(typeof result.enabled!=='boolean') throw connectionError('invalid_connection','enabled must be boolean');
  result.allowedRoles=input.allowedRoles??[];
  if(!Array.isArray(result.allowedRoles)||result.allowedRoles.some(role=>!ROLES.has(role))||new Set(result.allowedRoles).size!==result.allowedRoles.length)
    throw connectionError('invalid_connection','allowedRoles must contain unique execute/verify roles');
  if(result.kind!=='agent'&&result.allowedRoles.length) throw connectionError('invalid_connection','Only agents may receive execution roles');
  if(!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.driverId??'')) throw connectionError('invalid_connection','Invalid driverId');
  if(input.driverVersion!==undefined) secretFree(text(input.driverVersion,'driverVersion',100),'driverVersion');
  if(input.legacyAdapterIds!==undefined) {
    if(!Array.isArray(input.legacyAdapterIds)||input.legacyAdapterIds.length>32||
      input.legacyAdapterIds.some(id=>typeof id!=='string'||!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id))||
      new Set(input.legacyAdapterIds).size!==input.legacyAdapterIds.length)
      throw connectionError('invalid_connection','legacyAdapterIds must contain unique adapter identifiers');
    result.legacyAdapterIds=[...input.legacyAdapterIds];
  }
  if(!['stdio','http','sse'].includes(input.transport)) throw connectionError('invalid_connection','Unsupported transport');
  if(input.transport==='stdio') {
    if(input.endpoint!==undefined) throw connectionError('invalid_connection','stdio cannot contain endpoint');
    fields(input.launch,new Set(['executable','args','envRefs']),'launch');
    const executable=secretFree(text(input.launch.executable,'launch.executable'),'launch.executable');
    const args=input.launch.args??[];
    if(!Array.isArray(args)||args.length>64||args.some(arg=>typeof arg!=='string'||arg.length>8192||arg.includes('\0'))||JSON.stringify(args).length>65536)
      throw connectionError('invalid_connection','Invalid launch arguments');
    if(args.some(arg=>SECRET_OPTION.test(arg)||SECRET_TEXT.test(arg)||SECRET_ASSIGNMENT.test(arg))) throw connectionError('inline_credential','Use a credential reference, not a literal credential argument');
    const envRefs=input.launch.envRefs??{};object(envRefs,'envRefs');
    if(Object.keys(envRefs).length>64) throw connectionError('invalid_connection','Too many environment references');
    for(const [key,reference] of Object.entries(envRefs))
      if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)||typeof reference!=='string'||!REFERENCE.test(reference))
        throw connectionError('invalid_connection','Invalid environment reference');
    result.launch={executable,args:[...args],envRefs:{...envRefs}};
    delete result.endpoint;
  } else {
    if(input.launch!==undefined) throw connectionError('invalid_connection','HTTP cannot contain launch');
    const endpoint=secretFree(text(input.endpoint,'endpoint'),'endpoint');
    let url;try{url=new URL(endpoint);}catch{throw connectionError('invalid_connection','Invalid endpoint');}
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash||[...url.searchParams.keys()].some(key=>/key|token|password|secret|authorization|credential/i.test(key)))
      throw connectionError('invalid_connection','Endpoint must not embed credentials');
    result.endpoint=url.href;
    delete result.launch;
  }
  if(input.profileRef!==undefined) {
    const profileRef=text(input.profileRef,'profileRef');
    if(!REFERENCE.test(profileRef)&&SECRET_REFERENCE_FIELD.test(profileRef))
      throw connectionError('inline_credential','profileRef must use a credential reference');
    result.profileRef=profileRef;
  }
  if(input.credentialRef!==undefined && (typeof input.credentialRef!=='string'||!REFERENCE.test(input.credentialRef)))
    throw connectionError('invalid_connection','Invalid credential reference');
  if(input.id!==undefined) text(input.id,'id',100);
  if(input.revision!==undefined&&(!Number.isSafeInteger(input.revision)||input.revision<1)) throw connectionError('invalid_connection','Invalid revision');
  for(const key of ['createdAt','updatedAt','deletedAt']) if(input[key]!==undefined&&input[key]!==null&&!Number.isFinite(Date.parse(input[key])))
    throw connectionError('invalid_connection',`Invalid ${key}`);
  return result;
}

export function exportConnection(descriptor) {
  const normalized=validateConnection(descriptor), result={};
  for(const key of INPUT_FIELDS) if(normalized[key]!==undefined && key!=='credentialRef') result[key]=structuredClone(normalized[key]);
  if(result.launch) result.launch.envRefs={};
  return result;
}
