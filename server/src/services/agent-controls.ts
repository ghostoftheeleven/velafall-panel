import { features } from '../features/index.js';
import { heartbeatOnline } from '../monitoring/heartbeat.js';
import { AgentJobs } from './agent-jobs.js';
import { upgradingViaSsh } from './agent-upgrade-state.js';
import { randomInt, randomUUID } from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import { getAgentRelease, isSupportedAgentRelease } from './agent-assets.js';
import { compareVersions } from './version.service.js';
import { MigrationService } from './migration.service.js';
import { EventService } from './event.service.js';

const terminal = ['succeeded','failed','unknown','denied'];
const fields = 'id,action,target,state,created_at AS createdAt,expires_at AS expiresAt,finished_at AS finishedAt';
interface Control {
  id: string;
  action: string;
  target: string | null;
  state: string;
  createdAt: number;
  expiresAt: number;
  finishedAt: number | null;
}

function finish(hostId: number, job: Control, state: string) {
  const result = db.prepare('UPDATE agent_controls SET state=?,finished_at=? WHERE host_id=? AND id=? AND finished_at IS NULL')
    .run(state, Date.now(), hostId, job.id);
  if (!result.changes) return;
  const labels: Record<string,string> = {succeeded:'подтверждено',failed:'ошибка',unknown:'результат неизвестен',
    cancelled:'отменено',denied:'отказано',expired:'истёк срок ожидания'};
  const task = job.action === 'update' ? 'Обновление агента ' + job.target?.split(':')[0] : (features.sensor?.pluginId ?? 'Плагин') + ' · ' + job.action;
  EventService.log(state === 'succeeded' ? 'info' : 'warning', 'agent.control',
    task + ' · хост №' + hostId + ' · ' + labels[state], {kind:'host',id:hostId});
}

function expire(hostId: number, job: Control) {
  finish(hostId, job, job.state === 'queued' ? 'expired' : 'unknown');
}

function active(hostId: number) {
  const job = db.prepare(`SELECT ${fields} FROM agent_controls WHERE host_id=? AND finished_at IS NULL`)
    .get(hostId) as unknown as Control | undefined;
  if (job && job.expiresAt <= Date.now()) {
    expire(hostId, job);
    return;
  }
  return job;
}

export function expireControls() {
  const expired = db.prepare(`SELECT host_id, ${fields} FROM agent_controls WHERE finished_at IS NULL AND expires_at<=?`)
    .all(Date.now()) as unknown as (Control & { host_id: number })[];
  for (const job of expired) expire(job.host_id, job);
}

export function cancelControls(hostId: number, sensorOnly = false) {
  const job = active(hostId);
  if (job && (!sensorOnly || job.action !== 'update')) finish(hostId, job, job.state === 'running' ? 'unknown' : 'cancelled');
}

// Две выборки для всего списка. Каждая история ограничена по host_id до объединения,
// без перебора старых записей других хостов. Сначала фиксируем истёкшие задания.
function history(hostIds: number[], kind: 'update' | 'windows', limit: number) {
  const result = new Map<number, Control[]>();
  if (!hostIds.length) return result;
  const ids = JSON.stringify(hostIds);
  type Row = Control & { host_id: number };
  const expired = db.prepare(`
    SELECT host_id, ${fields} FROM agent_controls
    WHERE finished_at IS NULL AND expires_at <= ? AND host_id IN (SELECT value FROM json_each(?))
    ORDER BY host_id
  `).all(Date.now(), ids) as unknown as Row[];
  for (const job of expired) expire(job.host_id, job);

  const actionFilter = kind === 'update' ? "action='update'" : "action<>'update'";
  const rows = db.prepare(`
    SELECT host_id, ${fields}
    FROM (SELECT value AS host FROM json_each(?)) AS requested CROSS JOIN agent_controls AS c
    WHERE c.rowid IN (
      SELECT rowid FROM agent_controls WHERE host_id=requested.host AND ${actionFilter}
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    )
    ORDER BY c.created_at DESC, c.rowid DESC
  `).all(ids, limit) as unknown as Row[];
  for (const { host_id, ...job } of rows) {
    const items = result.get(host_id) ?? [];
    items.push(job);
    result.set(host_id, items);
  }
  return result;
}

export function windowsJobHistory(hostIds: number[], limit = 10) {
  return history(hostIds, 'windows', limit);
}

export function windowsJobs(hostId: number) {
  return windowsJobHistory([hostId], 25).get(hostId) ?? [];
}

export function hostUpdates(hosts: { id: number; agent_release: string | null; agent_updating: number }[]) {
  const supported = hosts.flatMap(({ id, agent_release, agent_updating }) =>
    isSupportedAgentRelease(agent_release) ? [{ id, release: agent_release, pending: agent_updating }] : []);
  const jobs = history(supported.map(host => host.id), 'update', 1);
  let latest: string | undefined;
  return new Map(supported.map(({ id, release, pending }) => {
    latest ??= getAgentRelease();
    const last = jobs.get(id)?.[0];
    return [id, {
      release, available: compareVersions(latest, release) > 0, latest,
      state: pending ? 'running' : last?.state ?? 'idle', requested: last?.target?.split(':')[0],
    }];
  }));
}

// Source, release, OS and architecture are never accepted from an administrator request.
export function enqueueControl(hostId: number, action: string, wake = true) {
  if (MigrationService.isBackgroundPaused()) throw new HttpError(423, 'Панель переносится');
  const update = action === 'update';
  if (!Number.isSafeInteger(hostId) || (!update && !features.sensor?.actions.includes(action))) throw new HttpError(400, 'Неизвестное действие агента');
  const host = db.prepare(`SELECT last_seen,interval_seconds,desired_revision,applied_revision,agent_release,agent_updating FROM hosts
    WHERE id=? AND kind='agent' AND revoked_at IS NULL`).get(hostId);
  if (!host) throw new HttpError(404,'Агент не найден');
  const now = Date.now();
  if (!heartbeatOnline(host, now)) {
    throw new HttpError(409,'Дождитесь подключения агента');
  }
  if (upgradingViaSsh(hostId) || host.agent_updating || active(hostId) || db.prepare(`SELECT 1 FROM agent_jobs WHERE host_id=?
    AND (state IN ('running','queued') OR (state='unknown' AND expires_at>?))`).get(hostId,now)) {
    throw new HttpError(409,'Дождитесь завершения задания на машине');
  }
  const latest = getAgentRelease();
  if (update) {
    if (!host.agent_release) throw new HttpError(409,'Сначала установите агент с поддержкой обновления');
    if (!isSupportedAgentRelease(host.agent_release)) throw new HttpError(409,'Обновите агент до выпуска velafall-agent по SSH или командой установщика');
    if (compareVersions(latest,String(host.agent_release)) <= 0) throw new HttpError(409,'Нет более новой сборки агента');
  } else {
    if (!features.sensor) throw new HttpError(409, 'Компонент управления недоступен');
    features.sensor.check(hostId, action);
  }
  const id = randomUUID();
  const target = update ? latest + ':' + randomInt(1,2147483647) : null;
  db.prepare(`INSERT INTO agent_controls(id,host_id,action,target,state,created_at,expires_at)
    VALUES(?,?,?,?,'queued',?,?)`).run(id, hostId, action, target, now, now + (update ? 30 : 15) * 60000);
  db.prepare(`DELETE FROM agent_controls WHERE id IN (SELECT id FROM agent_controls WHERE host_id=?
    AND finished_at IS NOT NULL ORDER BY created_at DESC LIMIT -1 OFFSET 100)`).run(hostId);
  if (wake) AgentJobs.wake(hostId);
  return active(hostId)!;
}

export function receiveControl(hostId: number, update: unknown, enabled: boolean, sensor: unknown) {
  const info = update as Record<string,unknown> | undefined;
  const release = typeof info?.release === 'string' && /^v\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(info.release) &&
    ['idle','pending','failed'].includes(String(info.state)) ? info.release : null;
  db.prepare('UPDATE hosts SET agent_release=?,agent_updating=? WHERE id=?')
    .run(release, Number(!!release && info?.state === 'pending'), hostId);
  const job = active(hostId);
  if (!job) return {};
  const queued = job.state === 'queued';
  if (job.action === 'update') {
    const target = job.target!.split(':')[0];
    const latest = getAgentRelease();
    if (release === target && info?.state === 'idle') finish(hostId,job,'succeeded');
    else if (info?.state === 'failed' && info.target === job.target) finish(hostId,job,'failed');
    else if (queued && (!release || !isSupportedAgentRelease(release) || target !== latest || compareVersions(target,release) <= 0)) finish(hostId,job,'cancelled');
    // The local scheduler reads the same request until the release changes. Keep
    // its nonce stable across heartbeats. Only an administrator can create a retry.
    else if (release && compareVersions(target,release) > 0 && !MigrationService.isBackgroundPaused()) {
      if (queued) db.prepare("UPDATE agent_controls SET state='running' WHERE id=?").run(job.id);
      return {update: job.target};
    }
    return {};
  }
  if (!features.sensor || !enabled) {
    cancelControls(hostId,true);
    return {};
  }
  const report = sensor as {enabled?:boolean; response?:boolean; job?:{id:string;action:string;state:string}} | undefined;
  if (!queued) {
    const ack = report?.job;
    if (ack?.id === job.id && ack.action === job.action) {
      if (terminal.includes(ack.state)) finish(hostId,job,ack.state);
      else if (ack.state === 'running' && job.action !== 'audit') {
        db.prepare('UPDATE agent_controls SET expires_at=? WHERE id=?').run(job.createdAt + 365 * 60000,job.id);
      }
    }
    return {};
  }
  if (MigrationService.isBackgroundPaused()) return {};
  if (!report?.enabled || (job.action !== 'audit' && report.response !== true)) {
    finish(hostId,job,'denied');
    return {};
  }
  db.prepare("UPDATE agent_controls SET state='running' WHERE id=?").run(job.id);
  return {[features.sensor.commandKey]: {id:job.id,action:job.action,expiresAt:job.expiresAt}};
}
