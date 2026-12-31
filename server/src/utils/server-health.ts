export type ServerIndicator = 'ok' | 'warn' | 'bad' | 'idle' | 'installing';

export interface DiskMetricsLike {
  disk_total: number | null;
  disk_free: number | null;
  disk_percent: number | null;
}

/** Меньше 10% свободного места. Точное отношение free/total важнее округлённого процента заполнения. */
export function diskNearlyFull(metrics: DiskMetricsLike | null | undefined): boolean {
  if (!metrics) return false;
  if (metrics.disk_total !== null && metrics.disk_total > 0 && metrics.disk_free !== null) {
    return metrics.disk_free / metrics.disk_total < 0.1;
  }
  return metrics.disk_percent !== null && metrics.disk_percent > 90;
}

type ConnectionState = 'pending' | 'online' | 'offline' | 'error';

function legacyConnection(status: string): ConnectionState {
  if (status === 'online') return 'online';
  if (status === 'offline' || status === 'error') return status;
  return 'pending';
}

/**
 * Цветовое состояние сервера для интерфейса. Оно зависит от базового мониторинга хоста (`monitor_status`),
 * независимо от установленных плагинов. У партнёрской ноды SSH нет, поэтому используется
 * состояние, присланное панелью владельца. Потеря связи имеет приоритет над старыми метриками диска.
 */
export function serverIndicator(
  server: {
    status: string;
    installing?: boolean;
    remote_panel_id: number | null;
    monitor_status?: string | null;
  },
  metrics: DiskMetricsLike | null | undefined,
): ServerIndicator {
  if (server.installing || server.status === 'installing') return 'installing';
  const connection = server.remote_panel_id
    ? legacyConnection(server.status)
    : ((server.monitor_status as ConnectionState | undefined) ?? legacyConnection(server.status));
  if (connection === 'offline' || connection === 'error') return 'bad';
  if (connection !== 'online') return 'idle';
  return diskNearlyFull(metrics) ? 'warn' : 'ok';
}
