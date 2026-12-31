import { features } from '../features/index.js';
import { Router } from 'express';
import { db, getSetting } from '../db/index.js';
import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { getDatabaseStats } from '../services/diagnostics.service.js';
import { PANEL_VERSION } from '../services/version.service.js';
import { HttpError } from '../utils/http.js';

export const metricsRouter = Router();

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

type Sample = [Record<string, string | number> | null, number];

/** Текстовый формат Prometheus 0.0.4: HELP и TYPE перед выборкой */
function metric(name: string, help: string, type: 'gauge' | 'counter', samples: Sample[]): string {
  const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
  for (const [labels, value] of samples) {
    const text = labels
      ? `{${Object.entries(labels).map(([key, item]) => `${key}="${escapeLabel(String(item))}"`).join(',')}}`
      : '';
    lines.push(`${name}${text} ${Number.isFinite(value) ? value : 0}`);
  }
  return lines.join('\n');
}

function grouped(sql: string): Array<{ label: string; count: number }> {
  return (db.prepare(sql).all() as Array<{ label: string | null; count: number | bigint }>)
    .map((row) => ({ label: row.label ?? 'unknown', count: Number(row.count) }));
}

/**
 * GET /api/metrics - сводные показатели панели в формате Prometheus.
 * Только агрегаты: без адресов, имён серверов, секретов и конфигураций.
 */
metricsRouter.get('/', (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin') throw new HttpError(403, 'Метрики доступны администратору');
  const stats = getDatabaseStats();
  const lastBackup = Date.parse(getSetting('backup_last_run') ?? '');
  const blocks = [
    metric('velafall_up', 'Процесс панели запущен', 'gauge', [[null, 1]]),
    metric('velafall_panel_info', 'Версия панели', 'gauge', [[{ version: PANEL_VERSION }, 1]]),
    metric('velafall_uptime_seconds', 'Время работы процесса панели, секунды', 'counter', [[null, Math.floor(process.uptime())]]),
    metric('velafall_db_bytes', 'Размер файлов базы SQLite', 'gauge', [
      [{ file: 'main' }, stats.db_size_bytes ?? 0],
      [{ file: 'wal' }, stats.wal_size_bytes ?? 0],
    ]),
    metric('velafall_servers', 'Состояние машин и активных профилей', 'gauge',
      grouped('SELECT CASE WHEN protocol=\'\' THEN monitor_status ELSE status END AS label, COUNT(*) AS count FROM server_records GROUP BY label').map(({ label, count }) => [{ status: label }, count])),
    ...(features.gauges?.() ?? []).map(item => metric(item.name,item.help,'gauge',item.samples)),
    metric('velafall_uptime_monitors', 'Включённые мониторы Uptime по состоянию', 'gauge',
      grouped("SELECT COALESCE(status, 'pending') AS label, COUNT(*) AS count FROM uptime_monitors WHERE enabled = 1 GROUP BY label")
        .map(({ label, count }) => [{ status: label }, count])),
    metric('velafall_uptime_incidents_open', 'Открытые инциденты Uptime', 'gauge', [
      [null, Number((db.prepare('SELECT COUNT(*) AS count FROM uptime_incidents WHERE closed_at IS NULL').get() as { count: number }).count)],
    ]),
    metric('velafall_agent_jobs', 'Задания агента в очереди и выполнении', 'gauge',
      grouped("SELECT state AS label, COUNT(*) AS count FROM agent_jobs WHERE state IN ('queued','running') GROUP BY state")
        .map(({ label, count }) => [{ state: label }, count])),
    metric('velafall_plugins_installed', 'Установленные плагины', 'gauge', [
      [null, Number((db.prepare('SELECT COUNT(*) AS count FROM installed_plugins').get() as { count: number }).count)],
    ]),
    metric('velafall_backup_last_success_timestamp_seconds', 'Unix-время последней успешной резервной копии', 'gauge', [
      [null, Number.isFinite(lastBackup) ? Math.floor(lastBackup / 1000) : 0],
    ]),
  ];
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(blocks.join('\n') + '\n');
});
