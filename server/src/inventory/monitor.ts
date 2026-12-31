import { features } from '../features/index.js';
import { db } from '../db/index.js';
import type { MachineRow } from '../db/types.js';
import { heartbeatOnline } from '../monitoring/heartbeat.js';
import { MigrationService } from '../services/migration.service.js';
import { LiveService } from '../services/live.service.js';
import { HostKeyMismatchError } from '../services/ssh.service.js';
import { getServerCredentials } from '../services/server-credentials.js';
import { isExclusiveBusy, runExclusive } from '../services/provision-queue.js';
import { ServerMetricsService } from '../services/server-metrics.service.js';

async function sample(id: number) {
  const server = db.prepare('SELECT * FROM servers WHERE id=? AND remote_panel_id IS NULL').get(id) as MachineRow | undefined;
  if (!server || server.status === 'installing') return;
  let result: { ok: boolean; cause?: unknown; error?: string | null };
  if (server.ssh_key || server.ssh_password) {
    result = await ServerMetricsService.collectDetailed(id, server.name, getServerCredentials(server));
  } else {
    const host = db.prepare(`SELECT last_seen,interval_seconds,desired_revision,applied_revision FROM hosts
      WHERE id=? AND kind='agent' AND metrics_json IS NOT NULL AND revoked_at IS NULL`).get(server.host_id ?? null);
    result = { ok: !!host && heartbeatOnline(host), error: 'Агент не передал свежие метрики' };
  }
  if (result.ok) {
    db.prepare(`UPDATE servers SET monitor_status='online',monitor_fail_count=0,monitor_error=NULL,
      last_seen=datetime('now') WHERE id=?`).run(id);
  } else if (result.cause instanceof HostKeyMismatchError) {
    db.prepare("UPDATE servers SET monitor_status='error',monitor_fail_count=0,monitor_error=? WHERE id=?")
      .run(result.error ?? 'Изменился ключ SSH', id);
  } else {
    db.prepare(`UPDATE servers SET monitor_fail_count=monitor_fail_count+1,monitor_error=?,
      monitor_status=CASE WHEN monitor_fail_count>=2 THEN 'offline' ELSE monitor_status END WHERE id=?`)
      .run(result.error ?? 'Нет связи с сервером', id);
  }
}

export async function monitorMachines(stopped: () => boolean) {
  const rows = db.prepare(features.background
    ? "SELECT id FROM server_records WHERE remote_panel_id IS NULL AND protocol=''"
    : 'SELECT id FROM servers WHERE remote_panel_id IS NULL').all();
  let next = 0;
  const poll = async () => {
    while (next < rows.length && !stopped() && !MigrationService.isBackgroundPaused()) {
      const id = Number(rows[next++].id);
      if (isExclusiveBusy(id)) continue;
      try { await runExclusive(id, () => sample(id)); }
      catch { console.warn('[MONITOR] Не удалось получить метрики сервера №' + id); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, rows.length) }, poll));
  if (rows.length && !stopped()) LiveService.notify('servers');
}
