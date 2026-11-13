import {createAcpDriver} from './drivers/acp.mjs';
import {createClaudeCliDriver} from './drivers/claude-cli.mjs';
import {createCodexAppServerDriver,createCodexExecProfile} from './drivers/codex-app-server.mjs';

function registryError(code,message) {
  return Object.assign(new Error(message),{code});
}

const DEFAULT_DRIVERS=Object.freeze([
  Object.freeze({driverId:'acp-stdio',protocol:'acp',driverVersion:'1',create:createAcpDriver}),
  Object.freeze({driverId:'codex-app-server',protocol:'codex-app-server',driverVersion:'1',
    create:createCodexAppServerDriver}),
  Object.freeze({driverId:'claude-cli',protocol:'claude-cli',driverVersion:'1',
    create:createClaudeCliDriver}),
]);
const DEFAULT_RESTRICTED_PROFILES=Object.freeze([
  Object.freeze({driverId:'codex-exec-json',protocol:'codex-exec-json',driverVersion:'1',
    reasonCode:'capability_limited'}),
]);

/** Protocol-level driver catalog. Adding a same-protocol Agent changes no entry here. */
export function createDriverRegistry({
  drivers=DEFAULT_DRIVERS,
  restrictedProfiles=DEFAULT_RESTRICTED_PROFILES,
}={}) {
  const entries=new Map();
  for(const profile of drivers) {
    if(!profile||typeof profile.driverId!=='string'||typeof profile.create!=='function'||
      entries.has(profile.driverId))
      throw registryError('invalid_driver_registry','Driver registry contains an invalid or duplicate profile');
    entries.set(profile.driverId,profile);
  }
  const restricted=new Map();
  for(const profile of restrictedProfiles) {
    if(!profile||typeof profile.driverId!=='string'||entries.has(profile.driverId)||
      restricted.has(profile.driverId))
      throw registryError('invalid_driver_registry','Restricted profile catalog is invalid or duplicates a driver');
    restricted.set(profile.driverId,profile);
  }
  function find(driverId) {
    const profile=entries.get(String(driverId??''));
    if(!profile) throw registryError('driver_unavailable',`No driver is registered for ${driverId||'unknown'}`);
    return profile;
  }
  function validateResolvedProfile(profile,driver) {
    const methods=['open','start','read','respond','cancel','reconcile','close'];
    if(!driver||typeof driver!=='object'||methods.some(method=>typeof driver[method]!=='function'))
      throw registryError('invalid_driver_profile',
        `Driver ${profile.driverId} does not implement the complete host lifecycle`);
  }
  return Object.freeze({
    resolveDriver(driverId) {
      if(restricted.has(String(driverId??'')))
        throw registryError('driver_restricted',
          `${driverId} is a restricted compatibility profile and is not a first-class execution driver`);
      const profile=find(driverId);
      const driver=profile.create();
      validateResolvedProfile(profile,driver);
      return Object.freeze({driverId:profile.driverId,protocol:profile.protocol,
        driverVersion:profile.driverVersion,...driver});
    },
    hasDriver(driverId) {return entries.has(String(driverId??''));},
    listDrivers() {
      return [...entries.values()].map(profile=>Object.freeze({driverId:profile.driverId,
        protocol:profile.protocol,driverVersion:profile.driverVersion}));
    },
    listRestrictedProfiles() {
      return [...restricted.values()].map(profile=>Object.freeze({...profile}));
    },
  });
}

export const driverRegistry=createDriverRegistry();
