import crypto from 'node:crypto';
import {connectionError,validateConnection} from './connection-contract.mjs';
import {createDriverRegistry} from './driver-registry.mjs';
import {captureConnectionRuntime,inspectSnapshotRuntime} from './probe.mjs';

const ROLE_ORDER=Object.freeze(['execute','verify']);
const EVIDENCE_STATES=new Set(['supported','unsupported','unverified']);

function stable(value) {
  if(Array.isArray(value)) return value.map(stable);
  if(value&&typeof value==='object')
    return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));
  return value;
}
function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}
function deepFreeze(value) {
  if(!value||typeof value!=='object'||Object.isFrozen(value)) return value;
  for(const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
function normalizeIdentity(identity={}) {
  return {
    verified:identity?.verified===true,
    source:typeof identity?.source==='string'?identity.source:null,
    providerId:typeof identity?.providerId==='string'?identity.providerId:null,
    accountId:typeof identity?.accountId==='string'?identity.accountId:null,
    modelId:typeof identity?.modelId==='string'?identity.modelId:null,
  };
}
function independent(left,right,{strictIdentity=true}={}) {
  if(strictIdentity&&(!left.verified||!right.verified)) return false;
  const sameModel=Boolean(left.modelId&&right.modelId&&left.modelId===right.modelId);
  const sameAccount=Boolean(left.accountId&&right.accountId&&left.accountId===right.accountId);
  if(sameModel&&sameAccount) return false;
  if(!left.modelId&&!right.modelId&&left.accountId&&right.accountId&&left.accountId===right.accountId)
    return false;
  if(!left.accountId&&!right.accountId&&left.providerId&&right.providerId&&
    left.providerId===right.providerId&&left.modelId&&right.modelId&&left.modelId===right.modelId)
    return false;
  return true;
}
function capabilityStatus(descriptor,role) {
  const value=descriptor?.probeEvidence?.capabilities?.[role];
  if(value&&typeof value==='object') return EVIDENCE_STATES.has(value.status)?value.status:'unverified';
  return EVIDENCE_STATES.has(value)?value:'unverified';
}
function qualification(descriptor,role) {
  if(!descriptor.allowedRoles.includes(role)) return 'not_allowed';
  if(capabilityStatus(descriptor,role)==='unsupported') return 'unsupported';
  return 'eligible';
}
function publicConnection(descriptor,drivers,{includeDeleted=false}={}) {
  if(descriptor.kind!=='agent'||(!includeDeleted&&(!descriptor.enabled||descriptor.deletedAt)))
    return null;
  const probe=descriptor.probeEvidence??null;
  let driverProfile=null;
  try {driverProfile=drivers.resolveDriver(descriptor.driverId);}
  catch {}
  return {
    id:descriptor.id,
    revision:descriptor.revision,
    displayName:descriptor.displayName,
    kind:descriptor.kind,
    enabled:descriptor.enabled,
    deleted:Boolean(descriptor.deletedAt),
    allowedRoles:[...descriptor.allowedRoles],
    driverId:descriptor.driverId,
    protocol:driverProfile?.protocol??null,
    driverVersion:descriptor.driverVersion??null,
    transport:descriptor.transport,
    authorization:Object.fromEntries(ROLE_ORDER.map(role=>[role,descriptor.allowedRoles.includes(role)])),
    capabilities:Object.fromEntries(ROLE_ORDER.map(role=>[role,{
      status:capabilityStatus(descriptor,role),
      evidenceLevel:probe?.capabilities?.[role]?.evidenceLevel??probe?.evidenceLevel??'declared',
      source:probe?.capabilities?.[role]?.source??probe?.source??null,
      checkedAt:probe?.capabilities?.[role]?.checkedAt??probe?.checkedAt??null,
    }])),
    qualification:Object.fromEntries(ROLE_ORDER.map(role=>[role,qualification(descriptor,role)])),
    identity:normalizeIdentity(probe?.identity??{}),
    funding:'unknown',
    credentialPresent:Boolean(descriptor.credentialRef||
      Object.keys(descriptor.launch?.envRefs??{}).length),
    probeStatus:probe?.status??'unprobed',
    updatedAt:descriptor.updatedAt,
  };
}
function fingerprintInput(descriptor) {
  return {
    id:descriptor.id,
    revision:descriptor.revision,
    kind:descriptor.kind,
    driverId:descriptor.driverId,
    driverVersion:descriptor.driverVersion??null,
    transport:descriptor.transport,
    launch:descriptor.launch??null,
    endpoint:descriptor.endpoint??null,
    profileRef:descriptor.profileRef??null,
    credentialRef:descriptor.credentialRef??null,
    probeEvidence:descriptor.probeEvidence??null,
    allowedRoles:[...descriptor.allowedRoles],
  };
}

export function createAgentRegistry({
  store,
  drivers=createDriverRegistry(),
  snapshotTtlMs=24*60*60*1000,
  now=()=>new Date(),
  cwd=process.cwd(),
}={}) {
  if(!store||typeof store.listConnections!=='function'||typeof store.getConnection!=='function')
    throw connectionError('invalid_agent_registry','A connection store is required');
  const snapshots=new Map();
  function requireAgent(descriptor) {
    if(descriptor.kind!=='agent') throw connectionError('not_executable_agent','Model providers and tool services cannot execute work');
  }
  return Object.freeze({
    listAgentCapabilities(_authContext,{includeDeleted=false}={}) {
      return store.listConnections({includeDeleted})
        .map(item=>publicConnection(item,drivers,{includeDeleted}))
        .filter(Boolean);
    },
    freezeConnection(id,revision,requirements={}) {
      const descriptor=validateConnection(store.getConnection(id));
      if(descriptor.deletedAt) throw connectionError('connection_deleted','Connection was deleted');
      if(!descriptor.enabled) throw connectionError('connection_disabled','Connection is disabled');
      if(descriptor.revision!==revision) throw connectionError('revision_conflict','Connection revision changed');
      requireAgent(descriptor);
      const role=requirements.role;
      if(!ROLE_ORDER.includes(role)) throw connectionError('invalid_role','A concrete execute or verify role is required');
      const capability=capabilityStatus(descriptor,role);
      if(!descriptor.allowedRoles.includes(role)) throw connectionError('role_not_allowed','Connection is not authorized for this role');
      if(capability==='unsupported') throw connectionError('capability_unsupported','Connection capability is unsupported for this role');
      const driver=drivers.resolveDriver(descriptor.driverId);
      const identity=normalizeIdentity(requirements.identity??descriptor.probeEvidence?.identity??{});
      if(requirements.strictIdentity===true&&!identity.verified)
        throw connectionError('identity_unverified','Writer identity is unknown');
      if(role==='verify'&&requirements.strictIdentity===true) {
        for(const execution of requirements.executionIdentities??[])
          if(!independent(identity,normalizeIdentity(execution),{strictIdentity:true}))
            throw connectionError('identity_not_independent','Verifier identity is not independent from the writer');
      }
      const runtimeCwd=requirements.cwd??cwd;
      const runtimeBinding=captureConnectionRuntime(descriptor,{drivers,cwd:runtimeCwd});
      const evidence=descriptor.probeEvidence;
      if(evidence?.runtimeBinding) {
        if(descriptor.transport==='http') {
          const checkedAt=Date.parse(evidence.checkedAt),current=now().getTime();
          if(!Number.isFinite(checkedAt)||current<checkedAt||current-checkedAt>10*60*1000)
            throw connectionError('probe_recheck_required','Remote probe expired; probe again before new work');
        }
        const inspection=inspectSnapshotRuntime({connection:descriptor,runtimeBinding:evidence.runtimeBinding},{drivers,cwd:runtimeCwd});
        if(!inspection.matches)throw connectionError('probe_recheck_required','Agent program or driver changed; probe again before new work');
      } else if(evidence?.descriptorFingerprint) {
        throw connectionError('probe_recheck_required','Legacy probe runtime cannot be verified; probe again before new work');
      }
      const createdAt=now().toISOString();
      const snapshot=deepFreeze({
        snapshotId:crypto.randomUUID(),
        createdAt,
        expiresAt:new Date(Date.parse(createdAt)+snapshotTtlMs).toISOString(),
        id:descriptor.id,
        connectionId:descriptor.id,
        revision:descriptor.revision,
        displayName:descriptor.displayName,
        kind:descriptor.kind,
        role,
        allowedRoles:[...descriptor.allowedRoles],
        driverId:descriptor.driverId,
        driverVersion:descriptor.driverVersion??null,
        resolvedDriverVersion:driver.driverVersion,
        runtimeBinding,
        transport:descriptor.transport,
        connection:structuredClone(descriptor),
        fingerprint:digest(fingerprintInput(descriptor)),
        identity,
        capabilities:publicConnection(descriptor,drivers).capabilities,
      });
      snapshots.set(snapshot.snapshotId,snapshot);
      return snapshot;
    },
    getSnapshot(snapshotId) {
      const snapshot=snapshots.get(snapshotId);
      return snapshot?structuredClone(snapshot):null;
    },
    resolveLegacyAdapter(adapterId) {
      const matches=store.listConnections({includeDeleted:true})
        .filter(item=>(item.legacyAdapterIds??[]).includes(adapterId));
      if(matches.length>1)
        throw connectionError('legacy_alias_conflict',`Legacy adapter ${adapterId} maps to multiple connections`);
      const found=matches[0];
      if(!found) throw connectionError('connection_not_found',`No connection maps legacy adapter ${adapterId}`);
      return deepFreeze({connectionId:found.id,revision:found.revision,
        deleted:Boolean(found.deletedAt),enabled:found.enabled});
    },
    migrateLegacyAdapterId(adapterId,{connectionId}={}) {
      const matches=store.listConnections({includeDeleted:true})
        .filter(item=>(item.legacyAdapterIds??[]).includes(adapterId));
      if(matches.length>1)
        throw connectionError('legacy_alias_conflict',`Legacy adapter ${adapterId} maps to multiple connections`);
      const existing=matches[0];
      if(existing&&connectionId!==undefined&&existing.id!==connectionId)
        throw connectionError('legacy_alias_conflict',`Legacy adapter ${adapterId} already maps to another connection`);
      if(existing) return deepFreeze({connectionId:existing.id,revision:existing.revision,
        created:false,...(existing.deletedAt?{deleted:true}:{})});
      if(!connectionId) return deepFreeze({connectionId:null,revision:null,created:false});
      const target=validateConnection(store.getConnection(connectionId));
      const aliases=[...(target.legacyAdapterIds??[]),adapterId];
      const updated=store.updateConnection(target.id,target.revision,{legacyAdapterIds:aliases});
      return deepFreeze({connectionId:updated.id,revision:updated.revision,created:true});
    },
  });
}
