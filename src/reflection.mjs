import {taskBaseId} from './contract.mjs';

export function reflectionReason(tasks,{sourceJobId}={}) {
  if(sourceJobId)return 'corrected_work';
  if(tasks.some(task=>Number(task.attempt)>1 || /-r\d+$/.test(task.id)))return 'retried_task';
  if(tasks.some(task=>/-relay\d+/.test(task.id)))return 'relayed_task';
  if(new Set(tasks.map(task=>taskBaseId(task.id))).size>1)return 'multiple_tasks';
  if(tasks.some(task=>task.status!=='ok'))return 'failed_task';
  return null;
}

// A counter/catalog update is not a learned method. Keep it in the audit trail,
// but only procedural documents or memory content qualify as saved experience.
export function meaningfulLearningChanges(paths=[]) {
  return paths.filter(name=>typeof name==='string' && (
    /^memories\/(?!\.)(?:[^/]+\/)*[^/]+\.(?:md|txt|json)$/i.test(name) ||
    /^skills\/(?!\.)(?:[^/]+\/)*(?:SKILL\.md|(?:references|templates|scripts)\/[^/].+)$/i.test(name)
  ));
}
