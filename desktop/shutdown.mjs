// Shared services are never closed. Owned jobs are frozen before cancellation.
export async function prepareExit({service, jobs, confirm}) {
  if (!service?.owned) return true;
  if (jobs.active() && !await confirm()) return false;
  jobs.close();
  const active = jobs.active();
  if (active) await jobs.stop(active);
  return !jobs.active();
}
