import { db, transaction } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import { SshService, type SshCredentials } from './ssh.service.js';
import { EventService } from './event.service.js';
import type { MetricsRange, MetricsGranularity, ServerMetricsPoint, ServerResourceForecast, MetricsSummary, ServerMetricsHistory, CpuSample } from '../monitoring/metrics.js';
import { ranges, parseMetricTime } from '../monitoring/metrics.js';
import { parseServerMetrics, METRICS_COMMAND } from '../monitoring/ssh-metrics.js';
import { downsamplePoints, computeResourceForecast, computeSummary, emptyResourceForecast } from '../monitoring/forecast.js';

export type * from '../monitoring/metrics.js';
export { parseServerMetrics, METRICS_COMMAND } from '../monitoring/ssh-metrics.js';
export { downsamplePoints, computeResourceForecast } from '../monitoring/forecast.js';

type ResourceKey = 'cpu' | 'ram' | 'disk';

interface AlertState {
  active: boolean;
  /** Счётчик подряд идущих замеров выше порога (для ЦП сглаживает секундные всплески) */
  streak: number;
  lastAlertAt: number;
}

const ROLLUP_BUCKETS = [300, 3600, 21600, 86400] as const;
const RETENTION_SQL = '-2 days';
const PRUNE_EVERY = 50;

export const HIGH_THRESHOLD = 90;
export const RECOVER_THRESHOLD = 80;
const REMIND_AFTER_MS = 6 * 60 * 60 * 1000;
const CPU_ALERT_STREAK = 2;
function formatSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function epochSecondsFor(recordedAt?: string): number {
  if (recordedAt) {
    const parsed = parseMetricTime(recordedAt);
    if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  }
  return Math.floor(Date.now() / 1000);
}

const RAW_METRICS_SELECT = `
  SELECT cpu_percent, cpu_percent AS cpu_max, load_1m, cpu_cores,
         ram_total, ram_used, ram_free, ram_percent, ram_percent AS ram_max,
         disk_total, disk_used, disk_free, disk_percent, disk_percent AS disk_max,
         swap_total, swap_used, swap_free, swap_percent, uptime_seconds,
         recorded_at
  FROM server_metrics
`;

const ROLLUP_METRICS_SELECT = `
  SELECT cpu_avg AS cpu_percent, cpu_max, load_avg AS load_1m, cpu_cores,
         ram_total, ram_used_avg AS ram_used, ram_free_avg AS ram_free, ram_avg AS ram_percent, ram_max,
         disk_total, disk_used_avg AS disk_used, disk_free_avg AS disk_free, disk_avg AS disk_percent, disk_max,
         swap_total, swap_used_avg AS swap_used, swap_free_avg AS swap_free, swap_avg AS swap_percent,
         uptime_max AS uptime_seconds,
         datetime(bucket_start, 'unixepoch') AS recorded_at
  FROM server_metrics_rollups
`;

function rollupUpsertSql(): string {
  const runningAvg = (column: string) => `
    ${column} = CASE
      WHEN excluded.${column} IS NULL THEN server_metrics_rollups.${column}
      WHEN server_metrics_rollups.${column} IS NULL THEN excluded.${column}
      ELSE (server_metrics_rollups.${column} * server_metrics_rollups.samples + excluded.${column}) / (server_metrics_rollups.samples + 1)
    END`;
  const runningMax = (column: string) => `
    ${column} = CASE
      WHEN excluded.${column} IS NULL THEN server_metrics_rollups.${column}
      WHEN server_metrics_rollups.${column} IS NULL THEN excluded.${column}
      ELSE MAX(server_metrics_rollups.${column}, excluded.${column})
    END`;
  const fresh = (column: string) => `${column} = COALESCE(excluded.${column}, server_metrics_rollups.${column})`;

  return `
    INSERT INTO server_metrics_rollups (
      server_id, bucket_sec, bucket_start, samples,
      cpu_avg, cpu_max, load_avg, cpu_cores,
      ram_total, ram_used_avg, ram_free_avg, ram_avg, ram_max,
      disk_total, disk_used_avg, disk_free_avg, disk_avg, disk_max,
      swap_total, swap_used_avg, swap_free_avg, swap_avg, uptime_max
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(server_id, bucket_sec, bucket_start) DO UPDATE SET
      samples = server_metrics_rollups.samples + 1,
      ${[
        runningAvg('cpu_avg'),
        runningMax('cpu_max'),
        runningAvg('load_avg'),
        fresh('cpu_cores'),
        fresh('ram_total'),
        runningAvg('ram_used_avg'),
        runningAvg('ram_free_avg'),
        runningAvg('ram_avg'),
        runningMax('ram_max'),
        fresh('disk_total'),
        runningAvg('disk_used_avg'),
        runningAvg('disk_free_avg'),
        runningAvg('disk_avg'),
        runningMax('disk_max'),
        fresh('swap_total'),
        runningAvg('swap_used_avg'),
        runningAvg('swap_free_avg'),
        runningAvg('swap_avg'),
        runningMax('uptime_max'),
      ].join(',\n      ')}
  `;
}

export class ServerMetricsService {
  private static prevCpu = new Map<number, CpuSample>();
  private static alerts = new Map<string, AlertState>();
  private static insertsSincePrune = 0;

  static resetState(): void {
    this.prevCpu.clear();
    this.alerts.clear();
    this.insertsSincePrune = 0;
  }

  static isValidRange(value: unknown): value is MetricsRange {
    return typeof value === 'string' && Object.hasOwn(ranges, value);
  }

  static granularityFor(range: MetricsRange): MetricsGranularity {
    return ranges[range].granularity;
  }

  static emptySummary(): MetricsSummary {
    return { cpu_avg: null, cpu_max: null, ram_avg: null, ram_max: null, disk_avg: null, disk_max: null };
  }

  static emptyForecast(): ServerResourceForecast {
    return { disk: emptyResourceForecast(), ram: emptyResourceForecast(), cpu: emptyResourceForecast() };
  }

  static prune(): void {
    db.prepare(`DELETE FROM server_metrics WHERE recorded_at < datetime('now', ?)`).run(RETENTION_SQL);
    const deleteRollups = db.prepare(`
      DELETE FROM server_metrics_rollups
      WHERE bucket_sec = ? AND bucket_start < unixepoch('now', ?)
    `);
    deleteRollups.run(300, '-8 days');
    deleteRollups.run(3600, '-35 days');
    deleteRollups.run(21600, '-370 days');
    deleteRollups.run(86400, '-1100 days');
    this.insertsSincePrune = 0;
  }

  /**
   * Записывает снимок метрик в БД и проверяет пороги уведомлений.
   */
  static record(serverId: number, serverName: string, snapshot: Omit<ServerMetricsPoint, 'recorded_at'>, nowMs = Date.now(), recordedAt?: string, notify = true): void {
    const epochSec = epochSecondsFor(recordedAt);
    transaction(() => {
      db.prepare(`
        INSERT INTO server_metrics (
          server_id, cpu_percent, load_1m, cpu_cores,
          ram_total, ram_used, ram_free, ram_percent,
          disk_total, disk_used, disk_free, disk_percent,
          swap_total, swap_used, swap_free, swap_percent, uptime_seconds,
          recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
      `).run(
        serverId,
        snapshot.cpu_percent,
        snapshot.load_1m,
        snapshot.cpu_cores,
        snapshot.ram_total,
        snapshot.ram_used,
        snapshot.ram_free,
        snapshot.ram_percent,
        snapshot.disk_total,
        snapshot.disk_used,
        snapshot.disk_free,
        snapshot.disk_percent,
        snapshot.swap_total ?? null,
        snapshot.swap_used ?? null,
        snapshot.swap_free ?? null,
        snapshot.swap_percent ?? null,
        snapshot.uptime_seconds ?? null,
        recordedAt ?? null,
      );

      const upsert = db.prepare(rollupUpsertSql());
      for (const bucketSec of ROLLUP_BUCKETS) {
        const bucketStart = Math.floor(epochSec / bucketSec) * bucketSec;
        upsert.run(
          serverId,
          bucketSec,
          bucketStart,
          snapshot.cpu_percent,
          snapshot.cpu_percent,
          snapshot.load_1m,
          snapshot.cpu_cores,
          snapshot.ram_total,
          snapshot.ram_used,
          snapshot.ram_free,
          snapshot.ram_percent,
          snapshot.ram_percent,
          snapshot.disk_total,
          snapshot.disk_used,
          snapshot.disk_free,
          snapshot.disk_percent,
          snapshot.disk_percent,
          snapshot.swap_total ?? null,
          snapshot.swap_used ?? null,
          snapshot.swap_free ?? null,
          snapshot.swap_percent ?? null,
          snapshot.uptime_seconds ?? null,
        );
      }
    });

    this.insertsSincePrune++;
    if (this.insertsSincePrune >= PRUNE_EVERY) {
      this.prune();
    }

    if (notify) this.evaluateAlerts(serverId, serverName, snapshot, nowMs);
  }

  /**
   * Собирает системные метрики с ноды по SSH и возвращает результат проверки.
   * Сам вызов не меняет статус ноды: решение принимает ProvisionService, потому что для чистого сервера
   * без VPN этот же запрос является базовой проверкой связи.
   */
  static async collectDetailed(serverId: number, serverName: string, credentials: SshCredentials): Promise<{ ok: boolean; error: string | null; cause?: unknown }> {
    try {
      const result = await SshService.executeCommand(credentials, METRICS_COMMAND, { timeoutMs: 15000 });
      if (result.code !== 0) {
        return { ok: false, error: `Не удалось прочитать системные метрики: ${result.stderr.trim() || `код ${result.code}`}` };
      }
      if (!result.stdout.trim()) return { ok: false, error: 'Нода не вернула системные метрики' };
      const parsed = parseServerMetrics(result.stdout, this.prevCpu.get(serverId));
      if (!parsed) return { ok: false, error: 'Нода вернула системные метрики в неизвестном формате' };
      if (parsed.cpuSample) this.prevCpu.set(serverId, parsed.cpuSample);
      this.record(serverId, serverName, parsed.snapshot);
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), cause: err };
    }
  }

  /**
   * Собирает системные метрики с ноды по SSH. Ошибка не влияет на статус ноды.
   */
  static async collect(serverId: number, serverName: string, credentials: SshCredentials): Promise<void> {
    await this.collectDetailed(serverId, serverName, credentials);
  }

  static latest(serverId: number): ServerMetricsPoint | null {
    const row = db.prepare(`
      ${RAW_METRICS_SELECT}
      WHERE server_id = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(serverId) as ServerMetricsPoint | undefined;
    return row ?? null;
  }

  private static rawRows(serverId: number, modifier: string): ServerMetricsPoint[] {
    return db.prepare(`
      ${RAW_METRICS_SELECT}
      WHERE server_id = ? AND recorded_at >= datetime('now', ?)
      ORDER BY id ASC
    `).all(serverId, modifier) as unknown as ServerMetricsPoint[];
  }

  private static rollupRows(serverId: number, bucketSec: number, modifier: string): ServerMetricsPoint[] {
    return db.prepare(`
      ${ROLLUP_METRICS_SELECT}
      WHERE server_id = ? AND bucket_sec = ? AND bucket_start >= unixepoch('now', ?)
      ORDER BY bucket_start ASC
    `).all(serverId, bucketSec, modifier) as unknown as ServerMetricsPoint[];
  }

  static history(serverId: number, range: MetricsRange = '24h'): ServerMetricsHistory {
    const { since, granularity, bucket } = ranges[range];
    const rollups = bucket ? this.rollupRows(serverId, bucket, since) : [];
    const rows = rollups.length ? rollups : this.rawRows(serverId, since);
    return {
      range,
      granularity: rollups.length ? granularity : 'raw',
      latest: this.latest(serverId),
      points: downsamplePoints(rows),
      summary: computeSummary(rows),
      forecast: this.forecast(serverId),
    };
  }

  static forecast(serverId: number): ServerResourceForecast {
    let rows: ServerMetricsPoint[] = [];
    const sources: Array<() => ServerMetricsPoint[]> = [
      () => this.rollupRows(serverId, 3600, '-30 days'),
      () => this.rollupRows(serverId, 300, '-7 days'),
      () => this.rawRows(serverId, '-30 days'),
    ];
    for (const source of sources) {
      const candidate = source();
      if (candidate.length >= 4) {
        rows = candidate;
        break;
      }
      if (candidate.length > rows.length) rows = candidate;
    }

    const forecast = (key: 'disk_percent' | 'ram_percent' | 'cpu_percent') =>
      computeResourceForecast(rows.map(point => ({ recorded_at: point.recorded_at, value: point[key] })));
    return { disk: forecast('disk_percent'), ram: forecast('ram_percent'), cpu: forecast('cpu_percent') };
  }

  static compare(serverIds: number[] = [], range: MetricsRange = '24h'): {
    range: MetricsRange;
    granularity: MetricsGranularity;
    servers: Array<{
      server_id: number;
      server_name: string;
      country: string | null;
      latest: ServerMetricsPoint | null;
      summary: MetricsSummary;
      forecast: ServerResourceForecast;
      points: ServerMetricsPoint[];
    }>;
  } {
    const uniqueIds = [...new Set(serverIds)].filter((id) => Number.isInteger(id) && id > 0);
    const localServers = db.prepare(`
      SELECT id, name, country FROM servers
      WHERE remote_panel_id IS NULL
      ORDER BY id ASC
    `).all() as unknown as Array<Pick<ServerRow, 'id' | 'name' | 'country'>>;
    let rows: Array<Pick<ServerRow, 'id' | 'name' | 'country'>>;
    if (uniqueIds.length > 0) {
      const byId = new Map(localServers.map((row) => [row.id, row]));
      rows = uniqueIds
        .map((id) => byId.get(id))
        .filter((row): row is Pick<ServerRow, 'id' | 'name' | 'country'> => Boolean(row))
        .slice(0, 8);
    } else {
      rows = localServers.slice(0, 6);
    }

    return {
      range,
      granularity: this.granularityFor(range),
      servers: rows.map((server) => {
        const history = this.history(server.id, range);
        return {
          server_id: server.id,
          server_name: server.name,
          country: server.country,
          latest: history.latest,
          summary: history.summary,
          forecast: history.forecast,
          points: history.points,
        };
      }),
    };
  }

  /**
   * Гистерезис + антиспам для уведомлений о перегрузке (попадают в журнал и Telegram).
   */
  static evaluateAlerts(
    serverId: number,
    serverName: string,
    snapshot: Omit<ServerMetricsPoint, 'recorded_at'>,
    nowMs = Date.now(),
    hostLimits?: Record<ResourceKey, number>,
  ): void {
    const checks: Array<{
      key: ResourceKey;
      percent: number | null;
      minStreak: number;
      highMessage: () => string;
      okMessage: () => string;
    }> = [
      {
        key: 'cpu',
        percent: snapshot.cpu_percent,
        minStreak: CPU_ALERT_STREAK,
        highMessage: () =>
          `Нода «${serverName}»: высокая нагрузка на ЦП — ${snapshot.cpu_percent}%` +
          (snapshot.cpu_cores ? ` (${snapshot.cpu_cores} яд.` + (snapshot.load_1m !== null ? `, load ${snapshot.load_1m}` : '') + ')' : ''),
        okMessage: () => `Нода «${serverName}»: нагрузка на ЦП вернулась в норму (${snapshot.cpu_percent}%)`,
      },
      {
        key: 'ram',
        percent: snapshot.ram_percent,
        minStreak: 1,
        highMessage: () =>
          `Нода «${serverName}»: высокое потребление ОЗУ — ${snapshot.ram_percent}% (свободно ${formatSize(snapshot.ram_free)} из ${formatSize(snapshot.ram_total)})`,
        okMessage: () =>
          `Нода «${serverName}»: потребление ОЗУ вернулось в норму (${snapshot.ram_percent}%, свободно ${formatSize(snapshot.ram_free)})`,
      },
      {
        key: 'disk',
        percent: snapshot.disk_percent,
        minStreak: 1,
        highMessage: () =>
          `Нода «${serverName}»: диск заполнен на ${snapshot.disk_percent}% (свободно ${formatSize(snapshot.disk_free)} из ${formatSize(snapshot.disk_total)})`,
        okMessage: () =>
          `Нода «${serverName}»: место на диске вернулось в норму (${snapshot.disk_percent}%, свободно ${formatSize(snapshot.disk_free)})`,
      },
    ];

    for (const check of checks) {
      if (check.percent === null) continue;
      const threshold = hostLimits?.[check.key] ?? HIGH_THRESHOLD;
      const entity = { kind: hostLimits ? 'host' : 'server', id: serverId };
      const mapKey = entity.kind + ':' + serverId + ':' + check.key;
      const state = this.alerts.get(mapKey) ?? { active: false, streak: 0, lastAlertAt: 0 };

      if (check.percent >= threshold) {
        state.streak++;
        const dueRemind = state.active && nowMs - state.lastAlertAt >= REMIND_AFTER_MS;
        if ((!state.active && state.streak >= check.minStreak) || dueRemind) {
          state.active = true;
          state.lastAlertAt = nowMs;
          EventService.log('warning', `server.resource.${check.key}`, check.highMessage(), entity);
        }
      } else if (check.percent < (hostLimits ? Math.max(1, threshold - 10) : RECOVER_THRESHOLD)) {
        if (state.active) {
          state.active = false;
          state.lastAlertAt = 0;
          EventService.log('info', `server.resource.${check.key}.ok`, check.okMessage(), entity);
        }
        state.streak = 0;
      } else {
        // В зоне 80–90%: серию превышений сбрасываем, но активную тревогу держим до < 80%
        state.streak = 0;
      }

      this.alerts.set(mapKey, state);
    }
  }
}
