import { features } from '../features/index.js';
import { randomUUID } from 'node:crypto';
import { db, transaction } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import { enqueueControl, expireControls } from './agent-controls.js';
import { getAgentRelease, isSupportedAgentRelease } from './agent-assets.js';
import { MigrationService } from './migration.service.js';
import { compareVersions } from './version.service.js';
import { heartbeatOnline } from '../monitoring/heartbeat.js';
import { AgentJobs } from './agent-jobs.js';
import { EventService } from './event.service.js';

interface Member {
  id: number;
  name: string;
  platform: 'linux' | 'windows';
  agent_release: string;
  agent_updating: number;
  interval_seconds: number;
  desired_revision: number;
  applied_revision: number;
  last_seen: string;
}

function selected(input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > 100 ||
      !input.every(id => Number.isSafeInteger(id) && id > 0) || new Set(input).size !== input.length) {
    throw new HttpError(400, 'Выберите от 1 до 100 разных агентов');
  }
  const members = db.prepare(`SELECT h.id,h.name,h.agent_release,h.agent_updating,h.last_seen,
    h.desired_revision,h.applied_revision,h.interval_seconds,
    coalesce(json_extract(h.metrics_json,'$.platform'),'linux') AS platform
    FROM json_each(?) j JOIN hosts h ON j.value=h.id WHERE h.kind='agent' AND h.revoked_at IS NULL
    ORDER BY j.key`).all(JSON.stringify(input)) as unknown as Member[];
  if (members.length !== input.length) throw new HttpError(409, 'Список машин изменился. Обновите его');
  return members;
}

export function changeGroupInterval(ids: unknown, seconds: unknown) {
  if (![10,20,60].some(n => n === seconds)) throw new HttpError(400, 'Выберите интервал 10, 20 или 60 секунд');
  if (MigrationService.isBackgroundPaused()) throw new HttpError(423, 'Панель переносится');
  const changed = transaction(() => {
    const members = selected(ids).filter(m => m.interval_seconds !== seconds);
    const write = db.prepare('UPDATE hosts SET interval_seconds=?, desired_revision=desired_revision+1 WHERE id=?');
    for (const m of members) write.run(Number(seconds), m.id);
    return members;
  });
  for (const m of changed) AgentJobs.wake(m.id);
  if (changed.length) EventService.log('info', 'agent.interval', 'Интервал опроса ' + seconds + ' с · изменено машин ' + changed.length);
  return { changed: changed.length };
}

interface Rollout {
  id: string;
  release: string;
  startedAt: number;
  groups: number[][];
  issued: { host: number; job: string }[];
  finished?: 'done' | 'stopped';
}

// Only the immutable selection and issued job IDs live in memory. Restarting the
// panel, migration or a dropped response cannot issue a subsequent batch.
let plan: Rollout | undefined;

export function rolloutStatus() {
  if (!plan) return null;
  expireControls();
  const result = db.prepare(`SELECT c.id,c.state,h.agent_release,h.revoked_at,h.agent_updating,h.last_seen,
    h.interval_seconds,h.desired_revision,h.applied_revision FROM agent_controls c JOIN hosts h ON h.id=c.host_id
    WHERE c.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(plan.issued.map(item => item.job)));
  const waiting = result.some(r => r.state === 'queued' || r.state === 'running');
  const failed = result.length !== plan.issued.length || result.some(r => r.revoked_at !== null ||
    !['succeeded','queued','running'].includes(String(r.state)) ||
    (r.state === 'succeeded' && (r.agent_release !== plan?.release || r.agent_updating || !heartbeatOnline(r))));
  const total = plan.groups.flat().length;
  const stale = getAgentRelease() !== plan.release || Date.now() - plan.startedAt > 6 * 3600000;
  const state = plan.finished ?? (failed || stale ? 'stopped' : waiting ? 'waiting' : plan.issued.length === total ? 'done' : 'ready');
  if (state === 'stopped' || state === 'done') plan.finished = state;
  const issued = new Set(plan.issued.map(item => item.host));
  const next = plan.groups.find(group => group.some(id => !issued.has(id))) ?? [];
  return { id: plan.id, release: plan.release, total, state, issued: plan.issued.length, next,
    succeeded: result.filter(row => row.state === 'succeeded').length };
}

function issueGroup(target: Rollout, group: number[]) {
  if (MigrationService.isBackgroundPaused()) throw new HttpError(423, 'Панель переносится');
  const issued = transaction(() =>
    group.map(host => ({ host, job: enqueueControl(host, 'update', false).id })));
  target.issued.push(...issued);
  for (const { host } of issued) AgentJobs.wake(host);
  EventService.log('info', 'agent.rollout', 'Обновление ' + target.release + ' · запущено ' + issued.length +
    ' · всего ' + target.issued.length + ' из ' + target.groups.flat().length);
}

export function beginRollout(ids: unknown) {
  const prior = rolloutStatus();
  if (prior && ['waiting','ready'].includes(prior.state)) throw new HttpError(409, 'Завершите предыдущую группу обновления');
  const members = selected(ids);
  const release = getAgentRelease();
  for (const host of members) {
    if (!isSupportedAgentRelease(host.agent_release) || compareVersions(release,host.agent_release) <= 0 ||
        !heartbeatOnline(host) || host.agent_updating) throw new HttpError(409, 'Обновите список. Машина №' + host.id + ' не готова');
  }
  const tested = new Set<string>();
  const pilot: number[] = [];
  const rest: number[] = [];
  for (const m of members) {
    (tested.has(m.platform) ? rest : pilot).push(m.id);
    tested.add(m.platform);
  }
  const groups = [pilot];
  while (rest.length) groups.push(rest.splice(0, 5));
  const next = { id: randomUUID(), release, startedAt: Date.now(), groups, issued: [] };
  issueGroup(next, pilot);
  plan = next;
  return rolloutStatus();
}

export function changeRollout(id: unknown, expected: unknown, action: unknown) {
  const status = rolloutStatus();
  if (!plan || !status || plan.id !== id || expected !== status.issued) throw new HttpError(409, 'Группа изменилась');
  if (action === 'stop') {
    plan = undefined;
    EventService.log('info', 'agent.rollout.stop', 'Следующие группы отменены. Выданные задания продолжают выполняться');
    return null;
  }
  if (action !== 'next' || status.state !== 'ready' || !status.next.length) {
    throw new HttpError(409,'Следующая группа доступна только после успешной проверки предыдущей');
  }
  issueGroup(plan, status.next);
  return rolloutStatus();
}

export function agentOperations() {
  expireControls();
  // Never project the update nonce, target container, configuration or worker output.
  return db.prepare(`SELECT j.*,h.name AS host FROM (
      SELECT id,host_id AS hostId,server_id AS serverId,plugin_id AS pluginId,action,state,
        created_at AS createdAt,finished_at AS finishedAt,'job' AS source FROM agent_jobs
      UNION ALL
      SELECT id,host_id,NULL,CASE WHEN action='update' THEN NULL ELSE ? END,action,state,
        created_at,finished_at,'control' FROM agent_controls
    ) AS j JOIN hosts h ON h.id=j.hostId
    ORDER BY j.state IN ('queued','running') DESC, j.createdAt DESC, j.id DESC LIMIT 200`).all(features.sensor?.pluginId ?? null);
}
