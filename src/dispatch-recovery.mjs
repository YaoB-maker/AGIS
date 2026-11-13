import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import * as probes from './agents/probe.mjs';

const normalize = value => process.platform==='win32'?value.toLowerCase():value;
const unknown = reasonCode => ({status:'unknown',reasonCode,processReleased:false});

export function backupDispatchMetadata(cwd) {
  const file=path.join(cwd,'.agis','dispatch','state.json');
  if(!fs.existsSync(file))return null;
  const bytes=fs.readFileSync(file),hash=crypto.createHash('sha256').update(bytes).digest('hex');
  const directory=path.join(cwd,'.agis','recovery-backups');
  fs.mkdirSync(directory,{recursive:true});
  const backup=path.join(directory,'dispatch-'+hash+'.json');
  try {fs.writeFileSync(backup,bytes,{flag:'wx',mode:0o600});}
  catch(error){if(error.code!=='EEXIST'||!fs.readFileSync(backup).equals(bytes))throw error;}
  return {hash,path:backup};
}

export function captureWorkspaceIdentity(directory) {
  const realPath = fs.realpathSync(directory);
  const stat = fs.statSync(realPath,{bigint:true});
  if (!stat.isDirectory()) throw new Error('Workspace is not a directory');
  return {realPath:normalize(realPath),device:String(stat.dev),inode:String(stat.ino)};
}

export function inspectTaskWorkspace(task) {
  if (!task.workspaceIdentity) return {matches:false,reasonCode:'workspace_identity_unknown'};
  try {
    if (!isDeepStrictEqual(captureWorkspaceIdentity(task.cwd),task.workspaceIdentity))
      return {matches:false,reasonCode:'workspace_binding_changed'};
    return {matches:true};
  } catch {
    return {matches:false,reasonCode:'workspace_unavailable'};
  }
}

function sameBinding(expected,actual) {
  if (!expected || !actual) return false;
  const required = ['driverId','driverVersion','connectionId','revision','fingerprint'];
  if (required.some(key=>expected[key]===undefined || expected[key]===null || !isDeepStrictEqual(expected[key],actual[key]))) return false;
  return Object.entries(expected).every(([key,value])=>
    value===null || value===undefined || isDeepStrictEqual(value,actual[key]));
}

/** Inspect the original call. This function has no launch, retry or cancellation path. */
export async function reconcileConnectionWork(task,{
  drivers,cwd=process.cwd(),queryExisting,
  inspectRuntime=snapshot=>probes.inspectSnapshotRuntime?.(snapshot,{drivers,cwd}) ||
    {matches:false,reasonCode:'snapshot_runtime_unknown'},
}={}) {
  const workspace = inspectTaskWorkspace(task);
  if (!workspace.matches) return unknown(workspace.reasonCode);
  let runtime;
  try {runtime=await inspectRuntime(task.snapshot,{cwd:task.cwd});} catch {return unknown('snapshot_runtime_unavailable');}
  if (!runtime?.matches) return unknown(runtime?.reasonCode || 'snapshot_runtime_unknown');
  if (!task.attempt) return task.status==='queued' ?
    {status:'queued',reasonCode:'no_attempt_recorded',processReleased:true} : unknown('attempt_identity_unknown');
  if (typeof queryExisting!=='function') return unknown('recovery_query_unsupported');
  let proof;
  try {proof=await queryExisting({taskId:task.taskId,attemptId:task.attempt.attemptId,
    binding:structuredClone(task.binding),snapshot:structuredClone(task.snapshot)});} catch {return unknown('recovery_query_unavailable');}
  if (proof?.authoritative!==true || proof.readOnly!==true || proof.taskId!==task.taskId ||
    proof.attemptId!==task.attempt.attemptId || !sameBinding(task.binding,proof.binding))
    return unknown('recovery_binding_mismatch');
  const status = {completed:'succeeded',failed:'failed',cancelled:'cancelled',
    running:'running',started:'running',waiting_user:'waiting_user'}[proof.status];
  if (!status) return unknown('recovery_state_unknown');
  return {status,reasonCode:'original_call_inspected',processReleased:proof.processReleased===true,
    attemptId:proof.attemptId,binding:structuredClone(proof.binding),
    complete:proof.complete===true,pendingRequests:structuredClone(proof.pendingRequests || []),
    responses:structuredClone(proof.responses || [])};
}
