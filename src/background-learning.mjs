import path from 'node:path';
import {writeJson} from './store.mjs';

// Owns optional follow-up work, never the delivery status or foreground slot.
export function createLearningQueue({cwd,event,onIdle=()=>{}}) {
  const entries=new Map();
  function update(job,state) {
    const next={...job.learning,...state,updatedAt:new Date().toISOString()};
    if(job.runId && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(job.runId)) {
      try { writeJson(path.join(cwd,'runs',job.runId,'learning.json'),next); }
      catch { next.status='failed';next.saved=false;next.error='无法保存复盘记录'; }
    }
    try { event(job,{type:'learning',...next}); }
    catch {
      next.status='failed';next.saved=false;next.error='无法保存复盘状态';
      // Delivery was already persisted. A broken optional event store must not
      // strand the queue or release neither the foreground slot nor its lock.
      job.learning=next;
      if(job.runId && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(job.runId)) {
        try { writeJson(path.join(cwd,'runs',job.runId,'learning.json'),next); } catch { /* Audit storage is unavailable. */ }
      }
    }
    return next;
  }
  return {
    busy:()=>entries.size>0,
    recover(job) {
      if(['queued','running'].includes(job.learning?.status))update(job,{status:'interrupted',saved:false,reason:'service_restarted',finishedAt:new Date().toISOString()});
    },
    start(job,work) {
      const remaining=Date.parse(job.deadline)-Date.now();
      const budget=Math.min(job.policy?.limits.reflectionBudgetMs || 45000,remaining);
      if(!Number.isFinite(budget)||budget<1000) { update(job,{status:'skipped',saved:false,reason:'budget_exhausted'});return; }
      const controller=new AbortController(),entry={controller,promise:null};
      entries.set(job.id,entry);
      const queued=update(job,{status:'queued',saved:false,reason:work.reason || 'reusable_outcome',validation:'candidate'});
      if(queued.status==='failed'){entries.delete(job.id);onIdle();return;}
      const timer=setTimeout(()=>controller.abort(new Error('learning_budget_exceeded')),budget);
      entry.promise=Promise.resolve().then(async()=>{
        controller.signal.throwIfAborted();
        const running=update(job,{status:'running',startedAt:new Date().toISOString()});
        if(running.status==='failed')return;
        const result=await work.run({signal:controller.signal,timeoutMs:budget});
        if(controller.signal.aborted) {
          const reason=controller.signal.reason?.message;
          update(job,{...result,status:reason==='learning_budget_exceeded'?'failed':'cancelled',saved:false,reason,error:reason==='learning_budget_exceeded'?'复盘达到时间上限':null,finishedAt:new Date().toISOString()});
          return;
        }
        update(job,{...result,status:result?.status || 'failed',saved:result?.saved===true,finishedAt:new Date().toISOString()});
      }).catch(error=>{
        const reason=controller.signal.reason?.message;
        update(job,{status:controller.signal.aborted&&reason!=='learning_budget_exceeded'?'cancelled':'failed',saved:false,reason:reason || 'reflection_failed',error:reason==='learning_budget_exceeded'?'复盘达到时间上限':controller.signal.aborted?null:String(error?.message || '复盘失败'),finishedAt:new Date().toISOString()});
      }).finally(()=>{clearTimeout(timer);entries.delete(job.id);onIdle();});
    },
    async cancel(id,reason='user_cancelled') {
      const entry=entries.get(id);if(!entry)return;
      if(!entry.controller.signal.aborted)entry.controller.abort(new Error(reason));
      await entry.promise;
    },
    async cancelAll(reason='foreground_started') {
      const current=[...entries.values()];
      for(const entry of current)if(!entry.controller.signal.aborted)entry.controller.abort(new Error(reason));
      await Promise.allSettled(current.map(entry=>entry.promise));
    },
  };
}
