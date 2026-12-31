import { db } from '../db/index.js';
import { EventService } from '../services/event.service.js';
import { ServerMetricsService } from '../services/server-metrics.service.js';
import { HttpError } from '../utils/http.js';
import { heartbeatOnline } from './heartbeat.js';
import type { ServerMetricsPoint } from './metrics.js';

const percent = (raw: unknown) => typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 100;
const count = (raw: unknown): raw is number => typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0;
const text = (raw: unknown) => typeof raw === 'string' && raw.length <= 96 && /^[\p{L}\p{N} ()+.,:\-_/~]+$/u.test(raw);

// Ignore malformed optional sensors. Old agents still send a complete base heartbeat.
export function extraMetrics(input: Record<string, unknown>) {
  const { cpuPercent, cpuCores, swapTotalBytes, swapFreeBytes, rxBytesPerSecond, txBytesPerSecond } = input;
  const volumes = Array.isArray(input.volumes) ? input.volumes.slice(0, 16).flatMap(v => {
    const { id, totalBytes, freeBytes } = v ?? {};
    if (typeof id !== 'string' || !/^(?:[A-Z]:|\d{1,8}:\d{1,8})$/.test(id) ||
        !count(totalBytes) || !totalBytes || !count(freeBytes) || freeBytes > totalBytes) return [];
    return [{ id, totalBytes, freeBytes }];
  }) : [];
  return {
    ...(typeof cpuPercent === 'number' && percent(cpuPercent) ? { cpuPercent } : {}),
    ...(count(cpuCores) && cpuCores > 0 && cpuCores <= 65536 ? { cpuCores } : {}),
    ...(count(swapTotalBytes) && count(swapFreeBytes) && swapFreeBytes <= swapTotalBytes ? { swapTotalBytes, swapFreeBytes } : {}),
    ...(count(rxBytesPerSecond) && count(txBytesPerSecond) ? { rxBytesPerSecond, txBytesPerSecond } : {}),
    ...(volumes.length ? { volumes } : {}),
    ...Object.fromEntries(['system', 'kernel', 'dockerVersion'].filter(key => text(input[key])).map(key => [key, input[key]])),
  };
}

export interface AgentLimits {
  cpu_alert: number;
  ram_alert: number;
  disk_alert: number;
}

export function setLimits(hostId: number, body: Record<string, unknown>) {
  const entries = [body?.cpu, body?.ram, body?.disk];
  if (!entries.every(n => count(n) && n >= 10 && n <= 100)) throw new HttpError(400, 'Укажите пороги от 10 до 100%');
  const result = db.prepare('UPDATE hosts SET cpu_alert=?,ram_alert=?,disk_alert=? WHERE id=? AND revoked_at IS NULL')
    .run(...entries as number[], hostId);
  if (!result.changes) throw new HttpError(404, 'Агент не найден');
}

export function recordHostPoint(host: AgentLimits & {id: number; name: string},
    snapshot: Omit<ServerMetricsPoint, 'recorded_at'>, extra: ReturnType<typeof extraMetrics>) {
  const now = Math.floor(Date.now() / 1000);
  const recent = db.prepare('SELECT sampled_at FROM host_metrics WHERE host_id=? ORDER BY sampled_at DESC LIMIT 1')
    .get(host.id);
  if (recent && now - Number(recent.sampled_at) < 55 && now >= Number(recent.sampled_at)) return;
  db.prepare(`INSERT OR IGNORE INTO host_metrics(host_id,sampled_at,cpu,ram,disk,swap,rx,tx,uptime)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(host.id, now, snapshot.cpu_percent, snapshot.ram_percent, snapshot.disk_percent,
      snapshot.swap_percent ?? null, extra.rxBytesPerSecond ?? null, extra.txBytesPerSecond ?? null, snapshot.uptime_seconds ?? null);
  ServerMetricsService.evaluateAlerts(host.id, host.name, snapshot, Date.now(),
    { cpu: host.cpu_alert, ram: host.ram_alert, disk: host.disk_alert });
}

export function hostHistory(id: number, range: unknown) {
  if (!db.prepare('SELECT 1 FROM hosts WHERE id=? AND revoked_at IS NULL').get(id)) throw new HttpError(404, 'Агент не найден');
  const hours = range === '1h' ? 1 : range === '6h' ? 6 : range === '24h' ? 24 : range === '7d' ? 168 : 0;
  if (!hours) throw new HttpError(400, 'Выберите период 1h, 6h, 24h или 7d');
  const bucket = Math.max(60, hours * 10);
  return db.prepare(`SELECT max(sampled_at)*1000 AS at, round(avg(cpu),1) AS cpu, round(avg(ram),1) AS ram,
      round(avg(disk),1) AS disk, round(avg(swap),1) AS swap, round(avg(rx)) AS rx, round(avg(tx)) AS tx, max(uptime) AS uptime
    FROM host_metrics WHERE host_id=? AND sampled_at>=? GROUP BY sampled_at / ? ORDER BY at`)
    .all(id, Math.floor(Date.now() / 1000) - hours * 3600, bucket);
}

export function checkAgentConnections(now = Date.now()) {
  const rows = db.prepare(`SELECT id,interval_seconds,last_seen,desired_revision,applied_revision FROM hosts
    WHERE revoked_at IS NULL AND agent_online=1`).all();
  for (const row of rows) {
    if (heartbeatOnline(row, now)) continue;
    db.prepare('UPDATE hosts SET agent_online=0 WHERE id=?').run(row.id);
    EventService.log('warning','agent.offline','Агент №' + row.id + ' перестал передавать метрики', { kind:'host',id:Number(row.id) });
  }
}
