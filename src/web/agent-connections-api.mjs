import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createConnectionStore} from '../agents/connection-store.mjs';
import {discoverCandidates} from '../agents/discovery.mjs';
import {planProbe, runProbe, cancelProbe, createProbeCache} from '../agents/probe.mjs';
import {guardErrorPayload} from './request-guard.mjs';

const PROBE_ID = /^[a-f0-9]{32}$/;
const CONNECTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function apiError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), {code, statusCode});
}
function statusFor(error) {
  if (error?.statusCode) return error.statusCode;
  if (error?.code === 'inline_credential') return 400;
  if (['invalid_connection', 'invalid_catalog', 'invalid_probe', 'unsupported_schema',
    'unsupported_transport', 'unsafe_probe_launch', 'invalid_json', 'invalid_request_url'].includes(error?.code)) return 400;
  if (['connection_not_found', 'probe_not_found'].includes(error?.code)) return 404;
  if (error?.code === 'probe_owner_mismatch') return 403;
  if (error?.code === 'request_too_large') return 413;
  return 409;
}
function errorPayload(error) {
  return {
    error: error?.message || 'Agent 连接操作未完成',
    reason: error?.reasonCode || error?.code || 'operation_failed',
  };
}
function publicConnection(entry, {includeDeleted = false} = {}) {
  if (!entry || (!includeDeleted && entry.deletedAt)) return null;
  const result = {
    id: entry.id,
    revision: entry.revision,
    displayName: entry.displayName,
    kind: entry.kind,
    enabled: entry.enabled,
    deleted: Boolean(entry.deletedAt),
    allowedRoles: [...entry.allowedRoles],
    driverId: entry.driverId,
    transport: entry.transport,
    capabilities: structuredClone(entry.capabilities ?? {}),
    probeEvidence: entry.probeEvidence ? publicProbeReport(entry.probeEvidence) : null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    deletedAt: entry.deletedAt ?? null,
  };
  if (entry.driverVersion !== undefined) result.driverVersion = entry.driverVersion;
  if (entry.transport === 'stdio') {
    result.launch = {
      executable: entry.launch.executable,
      args: [...entry.launch.args],
      envRefNames: Object.keys(entry.launch.envRefs ?? {}),
    };
  } else {
    result.endpoint = entry.endpoint;
  }
  if (entry.profileRef !== undefined) result.profileRef = entry.profileRef;
  result.credentialPresent = Boolean(entry.credentialRef || Object.keys(entry.launch?.envRefs ?? {}).length);
  return result;
}
function publicProbeReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  const copy = structuredClone(report);
  delete copy.owner;
  return copy;
}
function descriptorFromProbe(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor))
    throw apiError('invalid_probe', '探测必须包含连接描述', 400);
  return descriptor;
}
function mergeStoredEnvRefs(descriptor, existing) {
  if (!existing || descriptor?.transport !== 'stdio' || !descriptor.launch) return descriptor;
  if (Object.hasOwn(descriptor.launch, 'envRefs')) return descriptor;
  if (!Object.keys(existing.launch?.envRefs ?? {}).length) return descriptor;
  return {
    ...descriptor,
    launch: {...descriptor.launch, envRefs: structuredClone(existing.launch.envRefs)},
  };
}
function storedDescriptor(store, id) {
  if (typeof id !== 'string') return null;
  try {return store.getConnection(id);}
  catch {return null;}
}
function saveProbeRecord(cwd, probe) {
  const file = path.join(path.resolve(cwd), '.agis', 'agent-connections', 'probes', `${probe.probeId}.api.json`);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(probe), {encoding: 'utf8', mode: 0o600});
    fs.renameSync(temporary, file);
  } finally {
    try {fs.unlinkSync(temporary);} catch {}
  }
}
function loadProbeRecord(cwd, probeId) {
  if (!PROBE_ID.test(String(probeId ?? ''))) throw apiError('probe_not_found', '未知探测', 404);
  const file = path.join(path.resolve(cwd), '.agis', 'agent-connections', 'probes', `${probeId}.api.json`);
  try {
    const record=JSON.parse(fs.readFileSync(file, 'utf8'));
    if(record.schemaVersion!==1||record.probeId!==probeId)throw new Error('Invalid probe record');
    if(!record.finishedAt&&['queued','probing','cancelling'].includes(record.status)) {
      record.status='unknown';
      record.report={...(record.report??{}),status:'unknown',reasonCode:'probe_execution_unknown',processReleased:false};
    }
    return record;
  } catch {throw apiError('probe_not_found', '未知探测', 404);}
}
function probeSnapshot(probe) {
  const {descriptor, report, ...publicFields} = probe;
  return structuredClone({...publicFields, ...(report ?? {})});
}
function persistedProbe(probe) {
  return {...probeSnapshot(probe), descriptor: structuredClone(probe.descriptor)};
}
function readConnectionList(store, includeDeleted) {
  return store.listConnections({includeDeleted})
    .map(entry => publicConnection(entry, {includeDeleted}))
    .filter(Boolean);
}
function probeEvidenceForSave(body, record, plan, cwd) {
  const descriptor = descriptorFromProbe(body?.connection);
  if (!body?.probeId && !body?.descriptorFingerprint) {
    return {descriptor, probeEvidence: null};
  }
  if (typeof body.probeId !== 'string' || !PROBE_ID.test(body.probeId) ||
    typeof body.descriptorFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.descriptorFingerprint))
    throw apiError('invalid_probe', '保存连接必须同时提供有效的 probeId 和描述指纹', 400);
  if (!record) throw apiError('probe_not_found', '探测证据不存在', 404);
  if (record.probeId !== body.probeId || record.owner !== record.owner)
    throw apiError('probe_not_found', '探测证据不存在', 404);
  if (record.descriptorFingerprint !== body.descriptorFingerprint)
    throw apiError('probe_descriptor_changed', '连接描述已改变，请重新检测');
  if (['queued', 'probing', 'cancelling'].includes(record.status))
    throw apiError('probe_not_finished', '探测尚未结束', 409);
  const candidatePlan = plan({...descriptor, id: record.descriptor.id, revision: record.descriptor.revision}, {cwd});
  if (candidatePlan.descriptorFingerprint !== body.descriptorFingerprint)
    throw apiError('probe_descriptor_changed', '连接描述已改变，请重新检测');
  const planned = plan(record.descriptor, {owner: record.owner,cwd});
  if (planned.descriptorFingerprint !== body.descriptorFingerprint)
    throw apiError('probe_descriptor_changed', '连接描述已改变，请重新检测');
  return {
    descriptor,
    probeEvidence: publicProbeReport({...probeSnapshot(record),runtimeBinding:planned.runtimeBinding}),
  };
}
export function createAgentConnectionsApi({
  cwd = process.cwd(),
  store = createConnectionStore({cwd}),
  discover = discoverCandidates,
  plan = planProbe,
  run = runProbe,
  cancel = cancelProbe,
} = {}) {
  const cache=createProbeCache({cwd});
  const probes = new Map();
  const running = new Map();
  let closed = false;

  function finishProbe(probeId, report) {
    const record = probes.get(probeId);
    if (!record) return;
    const processReleased = report?.processReleased === true;
    if (record.cancelledAt && processReleased) {
      const confirmed = report.processReleased === true;
      record.cancelReceipt = {
        ...(record.cancelReceipt ?? {}),
        requested: true,
        acknowledged: true,
        confirmed,
        evidence: confirmed ? 'process_tree_closed' : 'process_exit_unconfirmed',
      };
      record.report = {
        ...report,
        status: 'cancelled',
        reasonCode: 'cancelled',
        cancelReceipt: record.cancelReceipt,
      };
    } else if (record.cancelledAt) {
      record.report = {
        ...report,
        status: 'unknown',
        reasonCode: 'process_release_unconfirmed',
        cancelReceipt: {
          ...(record.cancelReceipt ?? {}),
          requested: true,
          acknowledged: true,
          confirmed: false,
          evidence: 'process_exit_unconfirmed',
        },
      };
    } else {
      record.report = report;
    }
    record.report.runtimeBinding??=record.runtimeBinding;
    record.status = record.report.status;
    if (record.cancelledAt && record.report.status === 'unknown')
      record.cancelReceipt = structuredClone(record.report.cancelReceipt);
    record.finishedAt = new Date().toISOString();
    try {saveProbeRecord(cwd, persistedProbe(record));} catch {}
    try {cache.put({...record,transport:record.descriptor.transport},record.report);} catch {}
    running.delete(probeId);
  }

  async function startProbe(body) {
    const inputDescriptor = descriptorFromProbe(body?.descriptor);
    const descriptor = mergeStoredEnvRefs(inputDescriptor, storedDescriptor(store, inputDescriptor.id));
    let planValue;
    try {planValue = plan(descriptor,{cwd});}
    catch (error) {
      if (['inline_credential', 'invalid_probe', 'unsupported_transport', 'unsafe_probe_launch',
        'invalid_connection', 'unsupported_schema'].includes(error?.code))
        throw apiError(error.code, error.message, 400);
      throw error;
    }
    if (body.descriptorFingerprint !== undefined && body.descriptorFingerprint !== planValue.descriptorFingerprint)
      throw apiError('probe_descriptor_changed', '连接描述已改变，请重新检测');
    const existing = [...probes.values()].find(record =>
      !record.finishedAt && record.descriptorFingerprint === planValue.descriptorFingerprint);
    if (existing) {
      return {probe: probeSnapshot(existing), reused: true};
    }
    const record = {
      schemaVersion: 1,
      probeId: planValue.probeId,
      owner: planValue.owner,
      connectionId: planValue.connectionId,
      descriptorRevision: planValue.descriptorRevision,
      descriptorFingerprint: planValue.descriptorFingerprint,
      driverId: planValue.driverId,
      driverVersion: planValue.driverVersion,
      runtimeBinding: planValue.runtimeBinding,
      status: 'probing',
      startedAt: new Date().toISOString(),
      descriptor: structuredClone(planValue.fingerprintInput),
      report: null,
      cancelReceipt: null,
    };
    probes.set(record.probeId, record);
    saveProbeRecord(cwd, persistedProbe(record));
    const promise = Promise.resolve().then(() => run(planValue, {cwd}))
      .then(report => finishProbe(record.probeId, report))
      .catch(error => finishProbe(record.probeId, {
        probeId: record.probeId,
        connectionId: record.connectionId,
        descriptorRevision: record.descriptorRevision,
        descriptorFingerprint: record.descriptorFingerprint,
        status: 'unknown',
        reasonCode: error?.code || 'probe_failed',
        checkedAt: new Date().toISOString(),
        agentCallCount: 0,
        installCount: 0,
        processReleased: true,
      }));
    running.set(record.probeId, promise);
    return {probe: probeSnapshot(record), reused: false};
  }

  async function cancelProbeRequest(probeId, body) {
    const record = probes.get(String(probeId)) ?? (() => {
      try {return loadProbeRecord(cwd, probeId);}
      catch {return null;}
    })();
    if (!record) throw apiError('probe_not_found', '未知探测', 404);
    if (!body || typeof body.owner !== 'string' || body.owner !== record.owner)
      throw apiError('probe_owner_mismatch', '取消请求不属于本次探测', 403);
    if (record.cancelReceipt) return {cancel: structuredClone(record.cancelReceipt)};
    let planValue;
    try {planValue = plan(record.descriptor, {owner: record.owner,cwd});}
    catch (error) {
      throw apiError(error?.code || 'probe_cancel_unavailable',
        error?.message || '无法核验探测取消归属', 409);
    }
    const receipt = await cancel(planValue, {cwd, owner: record.owner});
    record.cancelledAt = new Date().toISOString();
    record.cancelReceipt = {
      requested: receipt.requested === true,
      acknowledged: receipt.acknowledged === true,
      confirmed: false,
      evidence: receipt.evidence || 'process_exit_unconfirmed',
    };
    record.status = 'cancelling';
    saveProbeRecord(cwd, persistedProbe(record));
    const pending = running.get(record.probeId);
    if (pending) await Promise.race([pending, new Promise(resolve => setTimeout(resolve, 8000))]);
    return {cancel: structuredClone(record.cancelReceipt)};
  }

  return Object.freeze({
    async handle({url, req, readJson, json}) {
      if (url.pathname === '/api/agent-connections') {
        if (req.method === 'GET') {
          const includeDeleted = url.searchParams.get('includeDeleted') === 'true';
          return json(200, {connections: readConnectionList(store, includeDeleted),
            ...(store.getRecoveryDiagnostics?{recovery:store.getRecoveryDiagnostics()}:{} )});
        }
        if (req.method === 'POST') {
          const body = await readJson();
          if (body?.connection !== undefined) {
            const record = body.probeId
              ? probes.get(String(body.probeId)) ?? (() => {
                try {return loadProbeRecord(cwd, body.probeId);}
                catch {return null;}
              })()
              : null;
            const evidence = probeEvidenceForSave(body, record, plan, cwd);
            const {
              id: ignoredId,
              revision: ignoredRevision,
              capabilities: ignoredCapabilities,
              probeEvidence: ignoredProbeEvidence,
              createdAt: ignoredCreatedAt,
              updatedAt: ignoredUpdatedAt,
              deletedAt: ignoredDeletedAt,
              ...candidate
            } = evidence.descriptor;
            const created = evidence.probeEvidence
              ? store.createConnectionWithProbe(candidate, evidence.probeEvidence)
              : store.createConnection(candidate);
            return json(201, {connection: publicConnection(created)});
          }
          const created = store.createConnection(body);
          return json(201, {connection: publicConnection(created)});
        }
        return json(405, {error: '仅支持 GET 或 POST'});
      }
      if (url.pathname === '/api/agent-connections/probe') {
        if (req.method !== 'POST') return json(405, {error: '仅支持 POST'});
        const body = await readJson();
        const result = await startProbe(body);
        return json(202, {probe: result.probe});
      }
      if (url.pathname === '/api/agent-discovery') {
        if (req.method !== 'POST') return json(405, {error: '仅支持 POST'});
        const body = await readJson();
        for (const field of ['roots', 'pathEntries']) {
          const values = body[field] ?? [];
          if (!Array.isArray(values) || values.some(value =>
            typeof value !== 'string' || !value.trim() || value.includes('\0') || !path.isAbsolute(value)))
            throw apiError('invalid_catalog', `${field} 必须由绝对本机路径组成`, 400);
        }
        const candidates = discover(body);
        return json(200, {candidates});
      }
      const connectionRoute = url.pathname.match(/^\/api\/agent-connections\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/);
      if (connectionRoute) {
        const id = connectionRoute[1];
        if (!CONNECTION_ID.test(id)) return json(404, {error: '连接不存在'});
        if (!['PATCH', 'DELETE'].includes(req.method)) return json(405, {error: '仅支持 PATCH 或 DELETE'});
        const body = await readJson();
        const expectedRevision = body?.expectedRevision;
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
          throw apiError('invalid_connection', 'expectedRevision 必须为正整数', 400);
        let updated;
        if (req.method === 'DELETE') {
          updated = store.removeConnection(id, expectedRevision);
        } else {
          const {expectedRevision: ignored, probeId, descriptorFingerprint, ...patch} = body;
          const probeEvidence = probeId || descriptorFingerprint
            ? (() => {
              const record = probeId
                ? probes.get(String(probeId)) ?? (() => {
                  try {return loadProbeRecord(cwd, probeId);}
                  catch {return null;}
                })()
                : null;
              const existing = store.getConnection(id);
              return probeEvidenceForSave({connection: {
                ...existing,
                ...patch,
                launch: patch.launch === null ? undefined
                  : mergeStoredEnvRefs({transport: existing.transport, launch: patch.launch ?? existing.launch}, existing).launch,
                endpoint: patch.endpoint === null ? undefined : patch.endpoint ?? existing.endpoint,
                profileRef: patch.profileRef === null ? undefined : patch.profileRef ?? existing.profileRef,
                credentialRef: patch.credentialRef === null ? undefined : patch.credentialRef ?? existing.credentialRef,
              }, probeId, descriptorFingerprint}, record, plan, cwd).probeEvidence;
            })()
            : null;
          updated = probeEvidence
            ? store.updateConnectionWithProbe(id, expectedRevision, patch, probeEvidence)
            : store.updateConnection(id, expectedRevision, patch);
        }
        return json(200, {connection: publicConnection(updated, {includeDeleted: true})});
      }
      const probeRoute = url.pathname.match(/^\/api\/agent-probes\/([a-f0-9]{32})$/);
      if (probeRoute) {
        if (req.method !== 'GET') return json(405, {error: '仅支持 GET'});
        const record = probes.get(probeRoute[1]) ?? (() => {
          try {return loadProbeRecord(cwd, probeRoute[1]);}
          catch {return null;}
        })();
        if (!record) return json(404, {error: '未知探测'});
        return json(200, {probe: probeSnapshot(record)});
      }
      const cancelRoute = url.pathname.match(/^\/api\/agent-probes\/([a-f0-9]{32})\/cancel$/);
      if (cancelRoute) {
        if (req.method !== 'POST') return json(405, {error: '仅支持 POST'});
        const body = await readJson();
        return json(202, await cancelProbeRequest(cancelRoute[1], body));
      }
      return false;
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([...running.values()]);
    },
  });
}

export function handleAgentConnectionsApiError(json, error) {
  if (error?.reasonCode) return json(403, guardErrorPayload(error));
  return json(statusFor(error), errorPayload(error));
}
