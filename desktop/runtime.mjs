import fs from 'node:fs';
import path from 'node:path';

function canonical(directory) {
  let resolved = path.resolve(directory);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* not created yet */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function matchesIdentity(identity, workspace) {
  return identity?.app === 'agis' && identity.version === 1 &&
    typeof identity.workspace === 'string' && path.isAbsolute(identity.workspace) &&
    canonical(identity.workspace) === canonical(workspace);
}

export function resolveWorkspace({packaged, userData, project, selected}) {
  return path.resolve(selected || (packaged ? path.join(userData, 'workspace') : project));
}

export async function getJSON(url) {
  const response = await fetch(url, {signal:AbortSignal.timeout(2000), redirect:'error'});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export async function connectService({workspace, probe = () => getJSON('http://127.0.0.1:5180/api/identity'), start}) {
  let identity;
  try { identity = await probe(); } catch { /* unavailable or untrusted service */ }
  if (matchesIdentity(identity, workspace)) return {owned:false, url:'http://127.0.0.1:5180'};
  const {server, port} = await start({cwd:workspace, port:0, host:'127.0.0.1'});
  return {owned:true, server, url:`http://127.0.0.1:${port}`};
}

export function hasActiveJobs(jobs) {
  if (!Array.isArray(jobs)) return true;
  return jobs.some(job => !job.finishedAt || ['running','cancelling'].includes(job.status));
}

export function inside(directory, parent) {
  const relative = path.relative(canonical(parent), canonical(directory));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
