import { db } from '../db/index.js';
import type { UptimeMonitorRow, UptimeMonitorView, StatusAnnouncement, PublicDailyHistoryItem, PublicMonitorStatus, PublicStatusGroup, PublicStatus } from './uptime.js';
import { DAY_MS } from './uptime.js';

export function enrichMonitor(row: UptimeMonitorRow): UptimeMonitorView {
  const nowMs = Date.now();
  const cutoff = (days: number) => new Date(nowMs - days * DAY_MS).toISOString();
  const stats = db.prepare(`
    SELECT AVG(status='up') FILTER (WHERE checked_at >= $day) AS day,
           AVG(status='up') FILTER (WHERE checked_at >= $week) AS week,
           AVG(status='up') AS month,
           AVG(latency_ms) FILTER (WHERE checked_at >= $day AND status='up') AS latency
    FROM uptime_checks WHERE monitor_id=$id AND id > $after AND checked_at >= $month
  `).get({ $id: row.id, $after: row.history_after_id, $day: cutoff(1), $week: cutoff(7), $month: cutoff(30) }) as Record<string, number | null>;
  const pct = (fraction: number | null) => fraction === null ? null : Math.round(fraction * 10000) / 100;
  const recent = db
    .prepare(
      `SELECT status, latency_ms, checked_at
       FROM uptime_checks
       WHERE monitor_id = ? AND id > ?
       ORDER BY id DESC
       LIMIT 30`,
    )
    .all(row.id, row.history_after_id) as Array<{ status: 'up' | 'down'; latency_ms: number | null; checked_at: string }>;

  // Скрываем устаревший срок SSL у записей, где проверка SSL отключена, монитор на паузе или тип не HTTP
  const sslVisible = row.type === 'http' && row.check_ssl === 1 && row.enabled === 1;
  const sslExpiresAt = sslVisible ? row.ssl_expires_at : null;

  let sslDaysRemaining: number | null = null;
  if (sslExpiresAt) {
    const exp = Date.parse(sslExpiresAt);
    if (Number.isFinite(exp)) {
      sslDaysRemaining = Math.floor((exp - nowMs) / DAY_MS);
    }
  }

  return {
    ...row,
    ssl_expires_at: sslExpiresAt,
    uptime_24h: pct(stats.day),
    uptime_7d: pct(stats.week),
    uptime_30d: pct(stats.month),
    avg_latency_24h: stats.latency === null ? null : Math.round(stats.latency),
    ssl_days_remaining: sslDaysRemaining,
    recent_checks: recent.reverse(),
  };
}

function monitorInMaintenance(monitor: UptimeMonitorRow, nowMs: number): boolean {
  if (!monitor.maintenance_start || !monitor.maintenance_end) return false;
  const start = Date.parse(monitor.maintenance_start);
  const end = Date.parse(monitor.maintenance_end);
  return Number.isFinite(start) && Number.isFinite(end) && start <= nowMs && end > nowMs;
}

function dailyHistory(monitorId: number, afterId: number, nowMs = Date.now()): PublicDailyHistoryItem[] {
  const today = new Date(nowMs);
  today.setUTCHours(0, 0, 0, 0);
  const firstMs = today.getTime() - 29 * DAY_MS;
  const firstDate = new Date(firstMs).toISOString().slice(0, 10);
  const rows = db.prepare(`
    SELECT substr(checked_at, 1, 10) AS date,
           COUNT(*) AS checks,
           SUM(CASE WHEN status = 'down' THEN 1 ELSE 0 END) AS down_checks
    FROM uptime_checks
    WHERE monitor_id = ? AND id > ? AND substr(checked_at, 1, 10) >= ?
    GROUP BY substr(checked_at, 1, 10)
  `).all(monitorId, afterId, firstDate) as Array<{ date: string; checks: number; down_checks: number | null }>;
  const byDate = new Map(rows.map((row) => [row.date, row]));

  return Array.from({ length: 30 }, (_, index) => {
    const date = new Date(firstMs + index * DAY_MS).toISOString().slice(0, 10);
    const row = byDate.get(date);
    const checks = row?.checks ?? 0;
    const downChecks = row?.down_checks ?? 0;
    return {
      date,
      uptime_percent: checks ? Math.round(((checks - downChecks) / checks) * 10000) / 100 : null,
      checks,
      down_checks: downChecks,
    };
  });
}

function publicGroupStatus(monitors: PublicMonitorStatus[]): PublicStatusGroup['status'] {
  if (monitors.some((monitor) => monitor.status === 'down' && !monitor.in_maintenance)) return 'degraded';
  if (monitors.some((monitor) => monitor.in_maintenance)) return 'maintenance';
  if (monitors.every((monitor) => monitor.status === 'pending')) return 'pending';
  return 'operational';
}

/** Публичная статус-страница без утечки внутренних URL, IP, ключевых слов и текстов ошибок */
export function publicStatus(title: string): PublicStatus {
  const nowMs = Date.now();
  const active = db.prepare('SELECT * FROM uptime_monitors WHERE enabled = 1 ORDER BY id ASC').all() as unknown as UptimeMonitorRow[];
  const rows = active.map(enrichMonitor);
  const hasDown = rows.some((m) => m.status === 'down');
  const allPending = rows.length > 0 && rows.every((m) => m.status === 'pending');
  const monitors: PublicMonitorStatus[] = rows.map((m) => ({
    id: m.id,
    name: m.name,
    type: m.type,
    status: m.status,
    uptime_24h: m.uptime_24h,
    uptime_30d: m.uptime_30d,
    last_latency_ms: m.last_latency_ms,
    last_checked_at: m.last_checked_at,
    recent_checks: m.recent_checks,
    group: m.component_group ?? null,
    in_maintenance: monitorInMaintenance(m, nowMs),
    daily_history: dailyHistory(m.id, m.history_after_id, nowMs),
  }));

  const grouped = new Map<string, PublicMonitorStatus[]>();
  for (const monitor of monitors) {
    const name = monitor.group ?? 'Основные сервисы';
    const list = grouped.get(name) ?? [];
    list.push(monitor);
    grouped.set(name, list);
  }
  const groups = Array.from(grouped, ([name, items]) => ({
    name,
    status: publicGroupStatus(items),
    monitor_ids: items.map((monitor) => monitor.id),
  }));

  const activeRows = (db.prepare(`
    SELECT * FROM status_announcements
    WHERE active = 1
    ORDER BY id DESC
  `).all() as unknown as StatusAnnouncement[]).filter((row) => {
    if (!row.ends_at) return true;
    const end = Date.parse(row.ends_at);
    return !Number.isFinite(end) || end >= nowMs;
  });

  return {
    title,
    updated_at: new Date(nowMs).toISOString(),
    overall_status: hasDown ? 'degraded' : allPending ? 'pending' : 'operational',
    monitors,
    groups,
    announcements: activeRows
      .filter((row) => row.kind === 'announcement')
      .map((row) => ({
        id: row.id,
        severity: row.severity,
        title: row.title,
        body: row.body,
        created_at: row.created_at,
      })),
    maintenances: activeRows
      .filter((row) => row.kind === 'maintenance')
      .map((row) => ({
        id: row.id,
        title: row.title,
        body: row.body,
        starts_at: row.starts_at,
        ends_at: row.ends_at,
        status: row.starts_at && Date.parse(row.starts_at) > nowMs ? 'scheduled' as const : 'active' as const,
      })),
  };
}
