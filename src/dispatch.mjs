import {randomUUID} from 'node:crypto';
import {createDispatchInput, validateResponseInput, dispatchError} from './dispatch-contract.mjs';
import {createConnectionStore} from './agents/connection-store.mjs';
import {createAgentRegistry} from './agents/registry.mjs';
import {driverRegistry} from './agents/driver-registry.mjs';
import {createDispatchStore} from './dispatch-store.mjs';
import {renderTaskPrompt} from './contract.mjs';
import {redactDiagnostics} from './diagnostics.mjs';
import {createExecutionLeases} from './execution-leases.mjs';
import {createControllerBudget} from './agent-budget.mjs';
import {inspectSnapshotRuntime} from './agents/probe.mjs';
import {inspectTaskWorkspace,reconcileConnectionWork,backupDispatchMetadata} from './dispatch-recovery.mjs';

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'execution_unknown']);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function ownerId(authContext) {
  if (!authContext || typeof authContext !== 'object' ||
    typeof authContext.userId !== 'string' || !authContext.userId)
    throw dispatchError('invalid_auth_context', 'Authenticated user context is required');
  return authContext.userId;
}

function publicTask(task) {
  if (!task) return null;
  return {
    taskId: task.taskId,
    controllerWorkId: task.controllerWorkId,
    batchId: task.batchId,
    requestId: task.requestId,
    logicalTaskId: task.logicalTaskId,
    role: task.role,
    connectionId: task.connectionId,
    revision: task.revision,
    status: task.status,
    reasonCode: task.reasonCode,
    acceptedAt: task.acceptedAt,
    startedAt: task.startedAt ?? null,
    finishedAt: task.finishedAt ?? null,
    attempt: task.attempt ? structuredClone(task.attempt) : null,
    binding: task.binding ? structuredClone(task.binding) : null,
    terminal: task.terminal ? structuredClone(task.terminal) : null,
    budget: task.budget ? structuredClone(task.budget) : null,
    pendingRequests: Object.values(task.pendingRequests ?? {}).map(value => structuredClone(value)),
    pendingRequestsTrusted: task.pendingRequestsTrusted !== false,
    recovery: task.recovery ? structuredClone(task.recovery) : null,
    eventCursor: task.eventCursor,
    eventGap: task.eventGap,
  };
}

function terminalTaskStatus(terminal) {
  if (!terminal) return 'execution_unknown';
  if (terminal.status === 'completed') return 'succeeded';
  if (terminal.status === 'failed') return 'failed';
  if (terminal.status === 'cancelled') return 'cancelled';
  if (terminal.status === 'waiting_user') return 'waiting_user';
  return 'execution_unknown';
}

function reasonCode(error) {
  return String(error?.code ?? error?.reasonCode ?? error?.reason ?? 'driver_error')
    .replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 160);
}

function hostPrompt(task) {
  const text = renderTaskPrompt({
    id: task.logicalTaskId.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 47) || 'dispatch-task',
    title: task.goal.slice(0, 120),
    goal: task.goal,
    acceptance: task.acceptance,
    allowedPaths: task.allowedPaths,
    cwd: task.cwd,
    budgetMs: task.budgetMs,
  });
  return [{type: 'text', text}];
}

function safeEvent(event) {
  const copy = structuredClone(event);
  if (typeof copy.text === 'string')
    copy.text = redactDiagnostics(copy.text).slice(0, 65_536);
  if (copy.detail)
    copy.detail = JSON.parse(redactDiagnostics(JSON.stringify(copy.detail)));
  return copy;
}

function chargeInterruptedBudget(task) {
  if (!task.budget || !['reserved', 'active'].includes(task.budget.status)) return;
  task.budget.reservedMs = 0;
  task.budget.usedMs = Math.max(task.budget.usedMs ?? 0, task.budget.maxMs);
  task.budget.status = 'charged_after_restart';
  task.budget.finishedAt = new Date().toISOString();
}

function settleBudget(task, {status = 'settled', usedMs = 0} = {}) {
  if (!task.budget) return;
  task.budget.reservedMs = 0;
  task.budget.usedMs = Math.max(0, Math.min(task.budget.maxMs, usedMs));
  task.budget.status = status;
  task.budget.finishedAt = new Date().toISOString();
}

export function createDispatcher({
  cwd = process.cwd(),
  store = createConnectionStore({cwd}),
  registry = createAgentRegistry({store}),
  drivers = driverRegistry,
  dispatchStore = createDispatchStore({cwd}),
  leases = createExecutionLeases({cwd}),
  env = process.env,
  now = () => Date.now(),
  queryExisting,
  inspectRuntime = (snapshot,options={}) => inspectSnapshotRuntime(snapshot,{drivers,cwd:options.cwd??cwd}),
} = {}) {
  const handles = new Map();
  const active = new Map();
  const budgets = new Map();
  const taskReservations = new Map();
  let closed = false;

  function controllerBudget(controllerWorkId) {
    let value = budgets.get(controllerWorkId);
    if (!value) {
      value = createControllerBudget({
        cwd, controllerWorkId, maxCalls: 100,
        maxActiveMs: 24 * 60 * 60 * 1000, now,
      });
      budgets.set(controllerWorkId, value);
    }
    return value;
  }

  function releaseTaskLease(taskId, evidence = {}) {
    const leaseId = `dispatch:${taskId}`;
    try {
      const lease = leases.state(leaseId);
      if (!lease) return;
      if (lease.status === 'unknown') return;
      leases.release(leaseId, {status: 'released', evidence});
    } catch (error) {
      if (error?.code !== 'lease_not_found') throw error;
    }
  }

  async function closeTaskHandle(taskId, driver, handle, evidence = {}) {
    try {
      await driver.close(handle);
    } catch (error) {
      const task = dispatchStore.get(taskId);
      leases.reconcile({
        leaseId: `dispatch:${taskId}`,
        controllerId: task.controllerWorkId,
        processReleased: false,
        evidence: {...evidence, reasonCode: 'driver_cleanup_unconfirmed', error: reasonCode(error)},
      });
      return;
    }
    handles.delete(taskId);
    releaseTaskLease(taskId, evidence);
  }

  function finishIfOpen(taskId, change) {
    const current = dispatchStore.get(taskId);
    if (!current || TERMINAL_STATUSES.has(current.status)) return false;
    dispatchStore.updateTask(taskId, task => {
      if (TERMINAL_STATUSES.has(task.status)) return;
      change(task);
    });
    return true;
  }

  const recoveredTasks=dispatchStore.list();
  if(recoveredTasks.some(task=>task.attempt && !['succeeded','failed','cancelled'].includes(task.status)))
    backupDispatchMetadata(cwd);
  for (const task of recoveredTasks) {
    if (!task.budget) continue;
    if (task.attempt && !TERMINAL_STATUSES.has(task.status) &&
      !['failed', 'cancelled', 'execution_unknown'].includes(task.status)) {
      dispatchStore.updateTask(task.taskId, stored => {
        stored.status = 'execution_unknown';
        stored.reasonCode = 'host_restarted_during_attempt';
        stored.finishedAt = new Date(now()).toISOString();
        if (stored.attempt) {
          stored.attempt.status = 'execution_unknown';
          stored.attempt.finishedAt = stored.finishedAt;
        }
        chargeInterruptedBudget(stored);
      });
    } else if (TERMINAL_STATUSES.has(task.status) &&
      ['reserved', 'active'].includes(task.budget.status)) {
      dispatchStore.updateTask(task.taskId, chargeInterruptedBudget);
    }
    if(task.attempt && !['succeeded','failed','cancelled'].includes(task.status)) {
      const leaseId=`dispatch:${task.taskId}`;
      if(!leases.state(leaseId))leases.acquire({leaseId,projectId:task.cwd,
        controllerId:task.controllerWorkId,mode:'write',allowedPaths:task.allowedPaths});
      leases.reconcile({leaseId,controllerId:task.controllerWorkId,processReleased:false,
        evidence:{reasonCode:'host_restarted_during_attempt'}});
      const budget=controllerBudget(task.controllerWorkId);
      for(const reservation of Object.values(budget.state().reservations)) {
        if(reservation.callId===`dispatch:${task.taskId}` && reservation.status==='reserved')
          budget.chargeUnknown(reservation.reservationId);
      }
    }
    for(const response of dispatchStore.listResponses?.(task.taskId) || []) {
      if(['intent','sent'].includes(response.status))dispatchStore.acknowledgeResponse(task.taskId,response.responseId,
        {accepted:null,status:'unknown',reasonCode:'response_receipt_lost_after_restart'});
    }
  }

  function ownedTask(authContext, taskId) {
    const task = dispatchStore.get(taskId);
    if (!task || task.ownerId !== ownerId(authContext))
      throw dispatchError('task_not_found', 'Unknown dispatch task');
    return task;
  }

  async function readInto(taskId, driver, handle) {
    const task = dispatchStore.get(taskId);
    if (!task || !handle) return task;
    let page;
    try {
      page = await driver.read(handle, {cursor: task.driverCursor ?? 0});
    } catch (error) {
      if (['capability_missing', 'not_ready', 'closed'].includes(error?.code)) return task;
      throw error;
    }
    if (!page) return task;
    const rawEvents = Array.isArray(page.events) ? page.events : [];
    const events = rawEvents.map((event, index) => safeEvent({
      ...event,
      sourceEventId: Number.isSafeInteger(event.eventId) ? event.eventId : index + 1,
    }));
    const sessionEvent = [...events].reverse().find(event => event.type === 'session' && event.sessionId);
    const turnEvent = [...events].reverse().find(event => event.type === 'turn' && event.turnId);
    const binding = {
      ...(task.binding ?? {}),
      ...(sessionEvent ? {nativeSessionId: sessionEvent.sessionId} : {}),
      ...(turnEvent ? {nativeTurnId: turnEvent.turnId} : {}),
    };
    return dispatchStore.appendEvents(taskId, {
      events,
      cursor: page.cursor,
      gap: page.gap === true,
      terminal: page.terminal && page.terminal !== true ? page.terminal :
        events.findLast(event => event.type === 'terminal') ?? null,
      binding,
    });
  }

  async function runTask(taskId) {
    const initial = dispatchStore.get(taskId);
    if (!initial) return;
    if (initial.status !== 'queued') return;
    if (initial.dependsOn.length) {
      for (const dependencyId of initial.dependsOn) {
        const dependency = await active.get(dependencyId);
        const state = dispatchStore.get(dependencyId);
        if (state?.status !== 'succeeded') {
          dispatchStore.updateTask(taskId, task => {
            task.status = 'failed';
            task.reasonCode = 'dependency_failed';
            task.finishedAt = new Date(now()).toISOString();
            settleBudget(task);
          });
          return;
        }
      }
    }
    let lease, budget, reservation;
    try {
      const workspace=inspectTaskWorkspace(initial);
      if(!workspace.matches)throw dispatchError(workspace.reasonCode,'Frozen workspace is unavailable or changed');
      const runtime=await inspectRuntime(initial.snapshot,{cwd:initial.cwd});
      if(!runtime.matches)throw dispatchError(runtime.reasonCode,'Frozen connection program changed or is unverified');
      if(closed || dispatchStore.get(taskId)?.status!=='queued')return;
      lease = await leases.acquireAsync({
        leaseId: `dispatch:${taskId}`,
        projectId: initial.cwd,
        controllerId: initial.controllerWorkId,
        mode: 'write',
        allowedPaths: initial.allowedPaths,
      });
      if (lease.status !== 'active') return;
      lease.signal.throwIfAborted();
      budget = controllerBudget(initial.controllerWorkId);
      reservation = budget.reserve({
        callId: `dispatch:${taskId}`, budgetMs: initial.budgetMs,
      });
    } catch (error) {
      finishIfOpen(taskId, task => {
        task.status = error.code === 'controller_stopped' ? 'cancelled' : 'failed';
        task.reasonCode = reasonCode(error);
        task.finishedAt = new Date(now()).toISOString();
        settleBudget(task);
      });
      releaseTaskLease(taskId, {reasonCode: reasonCode(error), started: false});
      return;
    }
    taskReservations.set(taskId, reservation);
    const attemptId = randomUUID();
    dispatchStore.updateTask(taskId, task => {
      task.status = 'running';
      task.reasonCode = null;
      task.startedAt = new Date(now()).toISOString();
      task.attempt = {attemptId, status: 'running', startedAt: task.startedAt, finishedAt: null};
      if (task.budget) {
        task.budget.status = 'active';
        task.budget.startedAt = task.startedAt;
      }
      task.binding = {
        driverId: task.snapshot.driverId,
        driverVersion: task.snapshot.resolvedDriverVersion ?? task.snapshot.driverVersion ?? null,
        connectionId: task.connectionId,
        revision: task.revision,
        fingerprint: task.snapshot.fingerprint,
        nativeSessionId: null,
        nativeTurnId: null,
      };
    });
    let handle;
    let polling = true;
    let pollPromise;
    let budgetTimer;
    let budgetExpired = false;
    const controller = new AbortController();
    const taskSignal = AbortSignal.any([controller.signal, lease.signal]);
    const startedAtMs = Date.parse(dispatchStore.get(taskId).budget?.startedAt ??
      dispatchStore.get(taskId).startedAt);
    const remainingMs = () => Math.max(0, startedAtMs + reservation.maxMs - now());
    const expire = () => {
      const currentTask = dispatchStore.get(taskId);
      if (budgetExpired || !currentTask || closed ||
        TERMINAL_STATUSES.has(currentTask.status)) return;
      budgetExpired = true;
      polling = false;
      const error = Object.assign(new Error('Task budget expired'), {
        code: 'task_budget_exhausted',
      });
      controller.abort(error);
      try {
        dispatchStore.updateTask(taskId, task => {
          if (TERMINAL_STATUSES.has(task.status)) return;
          task.status = 'execution_unknown';
          task.reasonCode = 'task_budget_exhausted';
          task.finishedAt = new Date(now()).toISOString();
          if (task.attempt) {
            task.attempt.status = 'execution_unknown';
            task.attempt.finishedAt = task.finishedAt;
            task.attempt.error = {code: 'task_budget_exhausted'};
          }
          settleBudget(task, {
            status: 'charged_unknown',
            usedMs: Math.max(0, now() - Date.parse(task.budget?.startedAt ?? task.startedAt)),
          });
        });
      } catch (error) {
        if (error.code !== 'task_not_found') throw error;
        return;
      }
      budget.chargeUnknown(reservation.reservationId);
      try {leases.reconcile({
        leaseId: `dispatch:${taskId}`,
        controllerId: initial.controllerWorkId,
        processReleased: false,
        evidence: {reasonCode: 'task_budget_exhausted'},
      });} catch {}
      const activeHandle = handles.get(taskId);
      if (activeHandle) {
        const driver = drivers.resolveDriver(initial.snapshot.driverId);
        Promise.resolve(driver.cancel(activeHandle, {
          sessionId: dispatchStore.get(taskId)?.binding?.nativeSessionId,
          threadId: dispatchStore.get(taskId)?.binding?.nativeSessionId,
          turnId: dispatchStore.get(taskId)?.binding?.nativeTurnId,
        })).then(async receipt => {
          if (receipt?.confirmed !== true) return;
          await driver.close(activeHandle);
          leases.reconcile({
            leaseId: `dispatch:${taskId}`,
            controllerId: initial.controllerWorkId,
            processReleased: true,
            evidence: {reasonCode: 'task_budget_exhausted', cancel: receipt},
          });
        }).catch(() => {});
      }
    };
    budgetTimer = setTimeout(expire, remainingMs());
    budgetTimer.unref?.();
    try {
      const driver = drivers.resolveDriver(initial.snapshot.driverId);
      const signal = taskSignal;
      handle = await driver.open(initial.snapshot, {
        cwd: initial.cwd,
        env,
        signal,
        timeoutMs: Math.min(remainingMs(), 5000),
      });
      handles.set(taskId, handle);
      if (!['handshake_ok', 'ready'].includes(handle?.status)) {
        const status = handle?.status === 'unknown' ? 'execution_unknown' : 'failed';
        finishIfOpen(taskId, task => {
          task.status = status;
          task.reasonCode = handle?.reasonCode ?? 'driver_not_ready';
          task.finishedAt = new Date(now()).toISOString();
          task.attempt.status = status;
          task.attempt.finishedAt = task.finishedAt;
          settleBudget(task, {usedMs: Math.max(0, now() - Date.parse(task.budget?.startedAt ?? task.startedAt))});
        });
        budget.settle(reservation.reservationId, {
          usedMs: Math.max(0, now() - startedAtMs),
        });
        await closeTaskHandle(taskId, driver, handle, {status});
        clearTimeout(budgetTimer);
        return;
      }
      pollPromise = (async () => {
        while (polling && !closed) {
          try {await readInto(taskId, driver, handle);} catch {}
          await sleep(20);
        }
      })();
      const current = dispatchStore.get(taskId);
      let result = await driver.start(handle, {
          taskId,
          attemptId,
          requestId: current.requestId,
          prompt: hostPrompt(current),
          signal,
        });
      let terminal = result?.terminal ?? null;
      let status = terminalTaskStatus(terminal);
      let binding = {
        ...(dispatchStore.get(taskId).binding ?? {}),
        nativeSessionId: result?.nativeSessionId ?? handle.nativeSessionId ?? null,
        nativeTurnId: result?.nativeTurnId ?? terminal?.turnId ?? null,
      };
      if (status === 'waiting_user') {
        await readInto(taskId, driver, handle);
        const waiting = finishIfOpen(taskId, task => {
          task.status = 'waiting_user';
          task.reasonCode = terminal?.reasonCode ?? null;
          task.terminal = structuredClone(terminal);
          task.binding = binding;
          task.attempt.status = 'waiting_user';
        });
        if(!waiting) {
          polling=false;
          clearTimeout(budgetTimer);
          if(pollPromise)await pollPromise.catch(()=>{});
          await closeTaskHandle(taskId,driver,handle,{reasonCode:'late_waiting_result'});
          return;
        }
        handles.set(`${taskId}:continuation`, driver.continue(handle, result));
        return;
      } else {
        polling = false;
        await pollPromise.catch(() => {});
        await readInto(taskId, driver, handle);
      }
      if (status !== 'waiting_user') {
        finishIfOpen(taskId, task => {
          task.status = status;
          task.reasonCode = terminal?.reasonCode ?? null;
          task.terminal = terminal ? structuredClone(terminal) : null;
          task.binding = binding;
          task.finishedAt = TERMINAL_STATUSES.has(status) ? new Date(now()).toISOString() : null;
          task.attempt.status = status;
          task.attempt.finishedAt = task.finishedAt;
          const began = Date.parse(task.budget?.startedAt ?? task.startedAt);
          settleBudget(task, {usedMs: Math.max(0, now() - began)});
        });
        budget.settle(reservation.reservationId, {
          usedMs: Math.max(0, now() - Date.parse(dispatchStore.get(taskId).budget?.startedAt ??
            dispatchStore.get(taskId).startedAt)),
        });
        await closeTaskHandle(taskId, driver, handle, {status});
        clearTimeout(budgetTimer);
      }
    } catch (error) {
      polling = false;
      clearTimeout(budgetTimer);
      if (pollPromise) await pollPromise.catch(() => {});
      const status = error?.code === 'task_budget_exhausted' || error?.name === 'TimeoutError'
        ? 'execution_unknown' : 'failed';
      if (!dispatchStore.get(taskId)) return;
      finishIfOpen(taskId, task => {
        task.status = status;
        task.reasonCode = reasonCode(error);
        task.finishedAt = new Date(now()).toISOString();
        task.attempt.status = status;
        task.attempt.finishedAt = task.finishedAt;
        task.attempt.error = {code: task.reasonCode};
        settleBudget(task, {
          status: status === 'execution_unknown' ? 'charged_unknown' : 'settled',
          usedMs: Math.max(0, now() - Date.parse(task.budget?.startedAt ?? task.startedAt)),
        });
      });
      if (status === 'execution_unknown') {
        budget.chargeUnknown(reservation.reservationId);
        try {leases.reconcile({
          leaseId: `dispatch:${taskId}`,
          controllerId: initial.controllerWorkId,
          processReleased: false,
          evidence: {reasonCode: reasonCode(error)},
        });} catch {}
      } else {
        budget.settle(reservation.reservationId, {
          usedMs: Math.max(0, now() - Date.parse(dispatchStore.get(taskId).budget?.startedAt ??
            dispatchStore.get(taskId).startedAt)),
        });
      }
      if (handle) {
        const driver = drivers.resolveDriver(initial.snapshot.driverId);
        await closeTaskHandle(taskId, driver, handle, {status, reasonCode: reasonCode(error)});
      } else {
        releaseTaskLease(taskId, {status, reasonCode: reasonCode(error)});
      }
    }
  }

  function enqueue(receipt) {
    for (const taskId of receipt.taskIds) {
      const task = dispatchStore.get(taskId);
      if (!task || task.status !== 'queued' || active.has(taskId)) continue;
      const promise = runTask(taskId);
      active.set(taskId, promise);
      promise.finally(() => active.delete(taskId)).catch(() => {});
    }
  }

  return Object.freeze({
    submit(authContext, rawInput) {
      if (closed) throw dispatchError('service_closed', 'Dispatch service is closed');
      const authOwner = ownerId(authContext);
      const input = createDispatchInput(rawInput);
      const existing=dispatchStore.getExistingBatch({ownerId:authOwner,input});
      if(existing){enqueue(existing);return existing;}
      const snapshots = input.tasks.map(task =>
        registry.freezeConnection(task.connectionId, task.revision, {role: task.role,cwd:input.workspaceRoot}));
      const receipt = dispatchStore.beginBatch({ownerId: authOwner, input, snapshots});
      enqueue(receipt);
      return receipt;
    },
    get(authContext, taskId) {
      return publicTask(ownedTask(authContext, taskId));
    },
    async reconcile(authContext,taskId) {
      const task=ownedTask(authContext,taskId);
      if(active.has(taskId)||handles.has(taskId))return {taskId,status:'unknown',processReleased:false,reasonCode:'task_still_owned'};
      let inspect=queryExisting;
      if(!inspect)try {
        const driver=drivers.resolveDriver(task.snapshot.driverId);
        if(typeof driver.inspectExisting==='function')inspect=request=>driver.inspectExisting(request);
      } catch {}

      const result=await reconcileConnectionWork(task,{cwd:task.cwd,drivers,queryExisting:inspect,inspectRuntime});
      const current=ownedTask(authContext,taskId);
      if(current.attempt?.attemptId!==task.attempt?.attemptId ||
        JSON.stringify(current.binding)!==JSON.stringify(task.binding))
        return {taskId,status:'unknown',processReleased:false,reasonCode:'recovery_binding_changed_during_query'};
      if(current.eventCursor!==task.eventCursor)
        return {taskId,status:'unknown',processReleased:false,reasonCode:'recovery_events_changed_during_query'};
      backupDispatchMetadata(cwd);
      const terminal=['succeeded','failed','cancelled'].includes(result.status);
      const safeRelease=(terminal || result.status==='queued'&&!task.attempt) && result.processReleased;
      dispatchStore.updateTask(taskId,stored=>{
        if(stored.eventCursor!==task.eventCursor || stored.attempt?.attemptId!==task.attempt?.attemptId)
          throw dispatchError('stale_snapshot','Task changed during recovery inspection');
        stored.recovery={status:result.status,reasonCode:result.reasonCode,processReleased:result.processReleased,
          inspectedAt:new Date(now()).toISOString()};
        if(terminal){stored.status=result.status;stored.reasonCode='recovered_original_call';
          stored.finishedAt ||= new Date(now()).toISOString();}
      });
      if(result.complete && result.attemptId)dispatchStore.reconcilePendingRequests(taskId,{
        attemptId:result.attemptId,binding:result.binding,pendingRequests:result.pendingRequests,complete:true,expectedEventCursor:task.eventCursor,
        evidence:{authoritative:true,readOnly:true}});
      for(const response of result.responses || []) {
        dispatchStore.reconcileResponse(taskId,response.responseId,{...response,
          attemptId:result.attemptId,binding:result.binding,evidence:{authoritative:true,readOnly:true}});
      }
      const leaseId=`dispatch:${taskId}`;
      if(leases.state(leaseId))leases.reconcile({leaseId,controllerId:task.controllerWorkId,
        processReleased:safeRelease,evidence:{reasonCode:result.reasonCode}});
      return {taskId,status:result.status,processReleased:safeRelease,reasonCode:result.reasonCode};
    },
    async wait(authContext, taskId, {cursor = 0, timeoutMs = 0} = {}) {
      ownedTask(authContext, taskId);
      if (!Number.isSafeInteger(cursor) || cursor < 0)
        throw dispatchError('invalid_cursor', 'Event cursor must be a non-negative integer');
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000)
        throw dispatchError('invalid_wait', 'wait timeout must be between 0 and 30000ms');
      const deadline = now() + timeoutMs;
      while (true) {
        const task = ownedTask(authContext, taskId);
        const gap = cursor < task.firstAvailableEventId - 1 || cursor > task.eventCursor || task.eventGap;
        const events = gap ? [] : task.events.filter(event => event.eventId > cursor);
        if (events.length || TERMINAL_STATUSES.has(task.status) || timeoutMs === 0 || now() >= deadline)
          return {
            taskId,
            status: task.status,
            cursor: task.eventCursor,
            events: structuredClone(events),
            gap,
            terminal: TERMINAL_STATUSES.has(task.status),
            timedOut: !events.length && !TERMINAL_STATUSES.has(task.status) && timeoutMs > 0 && now() >= deadline,
          };
        await sleep(Math.min(25, Math.max(1, deadline - now())));
      }
    },
    async respond(authContext, rawResponse) {
      const response = validateResponseInput(rawResponse);
      const task = ownedTask(authContext, response.taskId);
      const existing = dispatchStore.getResponse(task.taskId, response.responseId);
      if (existing) {
        if (existing.fingerprint !== response.fingerprint)
          throw dispatchError('response_conflict',
            'responseId was already used for a different response');
        return {
          responseId: existing.responseId,
          taskId: existing.taskId,
          accepted: existing.accepted,
          status: existing.status,
          reasonCode: existing.reasonCode ?? null,
          ...(existing.acknowledgedAt ? {acknowledgedAt: existing.acknowledgedAt} : {}),
        };
      }
      if (!task.attempt || task.attempt.attemptId !== response.attemptId)
        throw dispatchError('stale_response', 'Response does not belong to the active attempt');
      const pending = task.pendingRequests?.[response.promptId];
      if (!pending)
        throw dispatchError('stale_response', 'Response prompt is not pending');
      if (pending.generation !== response.generation)
        throw dispatchError('stale_response', 'Response generation is stale');
      const nativeSessionId = pending.sessionId ?? task.binding?.nativeSessionId ?? null;
      const nativeTurnId = pending.turnId ?? task.binding?.nativeTurnId ?? null;
      if (!nativeSessionId || !nativeTurnId)
        throw dispatchError('binding_missing', 'Native session and turn binding are required');
      if (task.binding?.nativeSessionId &&
        task.binding.nativeSessionId !== nativeSessionId)
        throw dispatchError('stale_response', 'Native session does not match the active binding');
      if (task.binding?.nativeTurnId &&
        task.binding.nativeTurnId !== nativeTurnId)
        throw dispatchError('stale_response', 'Native turn does not match the active binding');
      const hostResponse = {...response, nativeSessionId, nativeTurnId};
      const reserved = dispatchStore.reserveResponse(task.taskId, hostResponse);
      if (reserved.existing) {
        const stored = reserved.response;
        return {
          responseId: stored.responseId,
          taskId: stored.taskId,
          accepted: stored.accepted,
          status: stored.status,
          reasonCode: stored.reasonCode ?? null,
          ...(stored.acknowledgedAt ? {acknowledgedAt: stored.acknowledgedAt} : {}),
        };
      }
      const handle = handles.get(task.taskId);
      if (!handle) {
        const ack = {
          accepted: false,
          status: 'unknown',
          reasonCode: 'active_driver_unavailable',
        };
        const storedAck = dispatchStore.acknowledgeResponse(
          task.taskId, response.responseId, ack);
        return {
          responseId: storedAck.responseId,
          taskId: storedAck.taskId,
          accepted: storedAck.accepted,
          status: storedAck.status,
          reasonCode: storedAck.reasonCode ?? null,
          acknowledgedAt: storedAck.acknowledgedAt,
        };
      }
      try {
        const driver = drivers.resolveDriver(task.snapshot.driverId);
        const receipt = await driver.respond(handle, {
          taskId: task.taskId,
          responseId: response.responseId,
          attemptId: response.attemptId,
          sessionId: nativeSessionId,
          threadId: nativeSessionId,
          turnId: nativeTurnId,
          promptId: response.promptId,
          generation: response.generation,
          answer: structuredClone(response.answer),
        });
        const ack = {
          accepted: receipt?.accepted === true,
          status: receipt?.accepted === true ? 'acknowledged' : 'failed',
          reasonCode: receipt?.reasonCode ?? null,
        };
        const storedAck = dispatchStore.acknowledgeResponse(
          task.taskId, response.responseId, ack);
        if (receipt?.terminal && receipt.terminal.status !== 'waiting_user') {
          const status = terminalTaskStatus(receipt.terminal);
          dispatchStore.updateTask(task.taskId, stored => {
            stored.status = status;
            stored.reasonCode = receipt.terminal.reasonCode ?? null;
            stored.terminal = structuredClone(receipt.terminal);
            stored.finishedAt = TERMINAL_STATUSES.has(status) ? new Date(now()).toISOString() : null;
            if (stored.attempt) {
              stored.attempt.status = status;
              stored.attempt.finishedAt = stored.finishedAt;
            }
            if (status !== 'waiting_user') {
              settleBudget(stored, {
                usedMs: Math.max(0, now() - Date.parse(stored.budget?.startedAt ?? stored.startedAt)),
              });
            }
          });
          await closeTaskHandle(task.taskId, driver, handle, {status});
          const reservation = taskReservations.get(task.taskId);
          if (reservation) controllerBudget(task.controllerWorkId).settle(reservation.reservationId, {
            usedMs: Math.max(0, now() - Date.parse(task.budget?.startedAt ?? task.startedAt)),
          });
        }
        const continuation = handles.get(`${task.taskId}:continuation`);
        if (continuation) {
          continuation.then(async outcome => {
            handles.delete(`${task.taskId}:continuation`);
            if (!outcome?.terminal || outcome.terminal.status === 'waiting_user') return;
            const status = terminalTaskStatus(outcome.terminal);
            dispatchStore.updateTask(task.taskId, stored => {
              if (stored.status !== 'waiting_user') return;
              stored.status = status;
              stored.reasonCode = outcome.terminal.reasonCode ?? null;
              stored.terminal = structuredClone(outcome.terminal);
              stored.finishedAt = TERMINAL_STATUSES.has(status) ? new Date(now()).toISOString() : null;
              if (stored.attempt) {
                stored.attempt.status = status;
                stored.attempt.finishedAt = stored.finishedAt;
              }
              settleBudget(stored, {
                usedMs: Math.max(0, now() - Date.parse(stored.budget?.startedAt ?? stored.startedAt)),
              });
            });
            await closeTaskHandle(task.taskId, driver, handle, {status});
            const reservation = taskReservations.get(task.taskId);
            if (reservation) controllerBudget(task.controllerWorkId).settle(reservation.reservationId, {
              usedMs: Math.max(0, now() - Date.parse(task.budget?.startedAt ?? task.startedAt)),
            });
          }, error => {
            handles.delete(`${task.taskId}:continuation`);
            dispatchStore.updateTask(task.taskId, stored => {
              if (stored.status !== 'waiting_user') return;
              stored.status = 'execution_unknown';
              stored.reasonCode = reasonCode(error);
              stored.finishedAt = new Date(now()).toISOString();
              if (stored.attempt) {
                stored.attempt.status = 'execution_unknown';
                stored.attempt.finishedAt = stored.finishedAt;
              }
              chargeInterruptedBudget(stored);
            });
            handles.delete(task.taskId);
            Promise.resolve(driver.close(handle)).catch(() => {});
          });
        }
        return {
          responseId: storedAck.responseId,
          taskId: storedAck.taskId,
          accepted: storedAck.accepted,
          status: storedAck.status,
          reasonCode: storedAck.reasonCode ?? null,
          acknowledgedAt: storedAck.acknowledgedAt,
        };
      } catch (error) {
        const definitive=['invalid_response','stale_response','capability_missing'].includes(error?.code);
        const ack = {accepted: definitive?false:null, status: definitive?'failed':'unknown', reasonCode: reasonCode(error)};
        dispatchStore.acknowledgeResponse(task.taskId, response.responseId, ack);
        throw error;
      }
    },
    getResponse(authContext, taskId, responseId) {
      const task = ownedTask(authContext, taskId);
      const response = dispatchStore.getResponse(task.taskId, responseId);
      if (!response) throw dispatchError('response_not_found', 'Unknown response receipt');
      return structuredClone(response);
    },
    async stop(authContext, controllerWorkId) {
      const owner = ownerId(authContext);
      const tasks = dispatchStore.list().filter(task => task.controllerWorkId === controllerWorkId);
      if (!tasks.length || tasks.some(task => task.ownerId !== owner))
        throw dispatchError('task_not_found', 'Unknown dispatch controller');
      const result = leases.requestStop(controllerWorkId, {reason: 'user_stopped'});
      for (const task of dispatchStore.list()) {
        if (task.controllerWorkId !== controllerWorkId || TERMINAL_STATUSES.has(task.status)) continue;
        if (task.ownerId !== authContext.userId) continue;
        const handle = handles.get(task.taskId);
        if (!handle) {
          if (!task.attempt) {
            finishIfOpen(task.taskId, stored => {
              stored.status = 'cancelled';
              stored.reasonCode = 'user_stopped';
              stored.finishedAt = new Date(now()).toISOString();
              settleBudget(stored);
            });
            releaseTaskLease(task.taskId, {
              reasonCode: 'user_stopped_before_attempt',
            });
          } else {
            try {
              leases.reconcile({
                leaseId: `dispatch:${task.taskId}`,
                controllerId: controllerWorkId,
                processReleased: false,
                evidence: {reasonCode: 'user_stopped_without_handle'},
              });
            } catch (error) {
              if (error?.code !== 'lease_not_found') throw error;
            }
            finishIfOpen(task.taskId, stored => {
              stored.status = 'execution_unknown';
              stored.reasonCode = 'user_stopped_unconfirmed';
              stored.finishedAt = new Date(now()).toISOString();
              if (stored.attempt) {
                stored.attempt.status = 'execution_unknown';
                stored.attempt.finishedAt = stored.finishedAt;
              }
              chargeInterruptedBudget(stored);
            });
          }
          continue;
        }
        try {
          const driver = drivers.resolveDriver(task.snapshot.driverId);
          const receipt = await driver.cancel(handle, {
            sessionId: task.binding?.nativeSessionId,
            threadId: task.binding?.nativeSessionId,
            turnId: task.binding?.nativeTurnId,
          });
          await driver.close(handle);
          handles.delete(task.taskId);
          if (receipt?.confirmed === true) {
            leases.reconcile({
              leaseId: `dispatch:${task.taskId}`,
              controllerId: controllerWorkId,
              processReleased: true,
              evidence: {reasonCode: 'user_stopped', cancel: receipt},
            });
            finishIfOpen(task.taskId, stored => {
              stored.status = 'cancelled';
              stored.reasonCode = 'user_stopped';
              stored.finishedAt = new Date(now()).toISOString();
              if (stored.attempt) {
                stored.attempt.status = 'cancelled';
                stored.attempt.finishedAt = stored.finishedAt;
              }
              settleBudget(stored, {
                usedMs: Math.max(0, now() - Date.parse(stored.budget?.startedAt ?? stored.startedAt)),
              });
            });
            const reservation = taskReservations.get(task.taskId);
            if (reservation) {
              try {
                controllerBudget(controllerWorkId).settle(reservation.reservationId, {
                  usedMs: Math.max(0, now() - Date.parse(task.budget?.startedAt ?? task.startedAt)),
                });
              } catch {}
            }
          } else {
            leases.reconcile({
              leaseId: `dispatch:${task.taskId}`,
              controllerId: controllerWorkId,
              processReleased: false,
              evidence: {reasonCode: 'user_stopped', cancel: receipt},
            });
            finishIfOpen(task.taskId, stored => {
              stored.status = 'execution_unknown';
              stored.reasonCode = 'user_stopped_unconfirmed';
              stored.finishedAt = new Date(now()).toISOString();
              if (stored.attempt) {
                stored.attempt.status = 'execution_unknown';
                stored.attempt.finishedAt = stored.finishedAt;
              }
              chargeInterruptedBudget(stored);
            });
          }
        } catch (error) {
          leases.reconcile({
            leaseId: `dispatch:${task.taskId}`,
            controllerId: controllerWorkId,
            processReleased: false,
            evidence: {reasonCode: 'user_stopped', error: reasonCode(error)},
          });
          finishIfOpen(task.taskId, stored => {
            stored.status = 'execution_unknown';
            stored.reasonCode = 'user_stopped_unconfirmed';
            stored.finishedAt = new Date(now()).toISOString();
            if (stored.attempt) {
              stored.attempt.status = 'execution_unknown';
              stored.attempt.finishedAt = stored.finishedAt;
            }
            chargeInterruptedBudget(stored);
          });
        }
      }
      return result;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const task of dispatchStore.list()) {
        if (TERMINAL_STATUSES.has(task.status)) continue;
        const status = task.attempt ? 'execution_unknown' : 'cancelled';
        finishIfOpen(task.taskId, stored => {
          stored.status = status;
          stored.reasonCode = 'service_closed';
          stored.finishedAt = new Date(now()).toISOString();
          if (stored.attempt) {
            stored.attempt.status = status;
            stored.attempt.finishedAt = stored.finishedAt;
            chargeInterruptedBudget(stored);
          } else settleBudget(stored);
        });
        const leaseId = `dispatch:${task.taskId}`;
        if (leases.state(leaseId)) {
          if (task.attempt) leases.reconcile({leaseId,
            controllerId: task.controllerWorkId, processReleased: false,
            evidence: {reasonCode: 'service_closed'}});
          else releaseTaskLease(task.taskId, {reasonCode: 'service_closed_before_start'});
        }
        const reservation = taskReservations.get(task.taskId);
        if (reservation) controllerBudget(task.controllerWorkId).chargeUnknown(reservation.reservationId);
      }
      for (const [taskId, handle] of handles) {
        const task = dispatchStore.get(taskId);
        if (!task) continue;
        try {
          const driver = drivers.resolveDriver(task.snapshot.driverId);
          await driver.cancel(handle, {
            sessionId: task.binding?.nativeSessionId,
            threadId: task.binding?.nativeSessionId,
            turnId: task.binding?.nativeTurnId,
          });
        } catch {}
      }
      leases.close();
      await Promise.allSettled([...active.values()]);
      for (const [taskId, handle] of handles) {
        try {
          const task = dispatchStore.get(taskId);
          if (task) await closeTaskHandle(taskId, drivers.resolveDriver(task.snapshot.driverId), handle,
            {reasonCode: 'service_closed'});
        } catch {}
      }
      handles.clear();
      for (const taskId of taskReservations.keys()) releaseTaskLease(taskId, {status: 'released'});
      leases.close();
    },
  });
}
