import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import {
  ServerMetricsService,
  computeResourceForecast,
  downsamplePoints,
  parseServerMetrics,
} from '../src/services/server-metrics.service.js';
import { ProvisionService } from '../src/services/provision.service.js';
import { TelegramService } from '../src/services/telegram.service.js';
import { AuthService } from '../src/services/auth.service.js';
import { createAdminApi } from './helpers/api.js';
import { stubSsh } from './helpers/ssh-stub.js';
import { startTestServer } from './test-app.js';

let env: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof createAdminApi>;

beforeAll(async () => {
  initDatabase();
  env = await startTestServer();
  admin = createAdminApi(env, 'metrics');
});

afterAll(async () => {
  await env.close();
});

afterEach(() => {
  vi.restoreAllMocks();
  ServerMetricsService.resetState();
});

let counter = 0;
async function addServer(name?: string) {
  const n = ++counter;
  const res = await admin.api('/api/servers', 'POST', {
    name: name ?? `metrics-node-${n}`,
    host: `metrics-${n}.example.com`,
    protocol: 'awg', ssh_password: 'metrics-password',
  });
  expect(res.status).toBe(201);
  return res.body as { id: number; name: string };
}

function sampleStdout(opts: {
  cpuLine?: string;
  load?: string;
  cores?: number;
  memTotalKiB?: number;
  memAvailKiB?: number;
  diskTotal?: number;
  diskUsed?: number;
  diskFree?: number;
  swapTotalKiB?: number;
  swapFreeKiB?: number;
  uptimeSeconds?: number;
} = {}) {
  const {
    cpuLine = '100 0 50 850 0 0 0 0',
    load = '0.50',
    cores = 2,
    memTotalKiB = 2 * 1024 * 1024, // 2 GiB
    memAvailKiB = 1024 * 1024,     // 1 GiB
    diskTotal = 20_000_000_000,
    diskUsed = 6_000_000_000,
    diskFree = 14_000_000_000,
    swapTotalKiB,
    swapFreeKiB,
    uptimeSeconds,
  } = opts;
  const lines = [
    `CPU ${cpuLine}`,
    `LOAD ${load}`,
    `CORES ${cores}`,
    `MEM MemTotal ${memTotalKiB}`,
    `MEM MemAvailable ${memAvailKiB}`,
    `DISK ${diskTotal} ${diskUsed} ${diskFree}`,
  ];
  if (swapTotalKiB !== undefined) lines.push(`MEM SwapTotal ${swapTotalKiB}`);
  if (swapFreeKiB !== undefined) lines.push(`MEM SwapFree ${swapFreeKiB}`);
  if (uptimeSeconds !== undefined) lines.push(`UPTIME ${uptimeSeconds}`);
  return lines.join('\n');
}

function metricsSnapshot(overrides: Record<string, number | null> = {}) {
  return {
    cpu_percent: 20,
    load_1m: 0.4,
    cpu_cores: 2,
    ram_total: 2_000_000_000,
    ram_used: 1_000_000_000,
    ram_free: 1_000_000_000,
    ram_percent: 50,
    disk_total: 20_000_000_000,
    disk_used: 10_000_000_000,
    disk_free: 10_000_000_000,
    disk_percent: 50,
    swap_total: 1_000_000_000,
    swap_used: 250_000_000,
    swap_free: 750_000_000,
    swap_percent: 25,
    uptime_seconds: 3600,
    ...overrides,
  };
}

function sqliteTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

describe('parseServerMetrics & downsamplePoints', () => {
  it('считает ЦП по дельте /proc/stat, ОЗУ по MemAvailable и диск в байтах', () => {
    const first = parseServerMetrics(sampleStdout({ cpuLine: '100 0 50 850 0 0 0 0', load: '0.50', cores: 2 }));
    expect(first).not.toBeNull();
    // На первом замере без prevCpu используется fallback load_1m / cores (0.5 / 2 = 25%)
    expect(first!.snapshot.cpu_percent).toBe(25);
    expect(first!.snapshot.ram_percent).toBe(50);
    expect(first!.snapshot.ram_total).toBe(2 * 1024 * 1024 * 1024);
    expect(first!.snapshot.ram_free).toBe(1024 * 1024 * 1024);
    expect(first!.snapshot.ram_used).toBe(1024 * 1024 * 1024);
    expect(first!.snapshot.disk_percent).toBe(30);
    expect(first!.snapshot.disk_free).toBe(14_000_000_000);

    // Второй замер: +1000 тиков, из них +200 idle => 80% загрузка ЦП
    const second = parseServerMetrics(sampleStdout({ cpuLine: '700 0 250 1050 0 0 0 0' }), first!.cpuSample);
    expect(second!.snapshot.cpu_percent).toBe(80);
  });

  it('парсит Swap и uptime, а старый вывод без них остаётся совместимым', () => {
    const parsed = parseServerMetrics(sampleStdout({
      swapTotalKiB: 1024 * 1024,
      swapFreeKiB: 256 * 1024,
      uptimeSeconds: 123_456,
    }));
    expect(parsed).not.toBeNull();
    expect(parsed!.snapshot).toMatchObject({
      swap_total: 1024 * 1024 * 1024,
      swap_free: 256 * 1024 * 1024,
      swap_used: 768 * 1024 * 1024,
      swap_percent: 75,
      uptime_seconds: 123_456,
    });

    const legacy = parseServerMetrics(sampleStdout());
    expect(legacy!.snapshot.swap_total).toBeNull();
    expect(legacy!.snapshot.swap_percent).toBeNull();
    expect(legacy!.snapshot.uptime_seconds).toBeNull();

    const withoutSwap = parseServerMetrics(sampleStdout({ swapTotalKiB: 0, swapFreeKiB: 0 }));
    expect(withoutSwap!.snapshot.swap_total).toBeNull();
  });

  it('возвращает null на пустой или битый вывод', () => {
    expect(parseServerMetrics('')).toBeNull();
    expect(parseServerMetrics('CPU bad data\nDISK nan nan nan')).toBeNull();
  });

  it('прореживает длинную историю, сохраняя начало и конец', () => {
    const pts = Array.from({ length: 500 }, (_, i) => i);
    const sampled = downsamplePoints(pts, 120);
    expect(sampled).toHaveLength(120);
    expect(sampled[0]).toBe(0);
    expect(sampled[sampled.length - 1]).toBe(499);
  });
});

describe('ServerMetricsService: сбор, API и уведомления в Telegram', () => {
  it('собирает метрики при опросе ноды, отдаёт latest в /api/servers/:id и историю в /api/servers/:id/metrics', async () => {
    const server = await addServer('fra-metrics');
    db.prepare("UPDATE vpn_nodes SET status = 'online' WHERE id = ?").run(server.id);

    let pollCount = 0;
    stubSsh(({ command }) => {
      if (command.includes('show') && command.includes('dump')) {
        return { stdout: 'server_priv\tserver_pub\t51820\toff\n' };
      }
      if (command.includes('/proc/stat')) {
        pollCount++;
        return {
          stdout: sampleStdout({
            cpuLine: pollCount === 1 ? '100 0 50 850 0 0 0 0' : '400 0 150 1450 0 0 0 0',
            memTotalKiB: 4 * 1024 * 1024,
            memAvailKiB: 3 * 1024 * 1024,
          }),
        };
      }
      return { stdout: '' };
    });

    await ProvisionService.fetchServerStats(server.id);
    await ProvisionService.fetchServerStats(server.id);

    const srvRes = await admin.api(`/api/servers/${server.id}`);
    expect(srvRes.status).toBe(200);
    expect(srvRes.body.metrics).toMatchObject({
      cpu_percent: 40,
      cpu_cores: 2,
      ram_percent: 25,
      disk_percent: 30,
    });

    // Сводка и список используют время той же пробы, что и страница ноды.
    const fleet = await admin.api('/api/servers');
    const row = fleet.body.find((item: { id: number }) => item.id === server.id);
    expect(row.metrics.recorded_at).toEqual(expect.any(String));
    expect(row.metrics.recorded_at).toBe(srvRes.body.metrics.recorded_at);
    expect(row.indicator).toBe('ok');

    const histRes = await admin.api(`/api/servers/${server.id}/metrics?range=1h`);
    expect(histRes.status).toBe(200);
    expect(histRes.body.range).toBe('1h');
    expect(histRes.body.points).toHaveLength(2);
    expect(histRes.body.latest.cpu_percent).toBe(40);

    const badRange = await admin.api(`/api/servers/${server.id}/metrics?range=999d`);
    expect(badRange.status).toBe(400);
    expect(badRange.body.error).toBe('Недопустимый период: используйте 1h, 6h, 24h, 7d, 30d или 1y');
  });

  it('API отдаёт зелёный/жёлтый/красный indicator независимо от lifecycle-статуса VPN', async () => {
    const server = await addServer('indicator-node');
    db.prepare("UPDATE servers SET monitor_status = 'online' WHERE id = ?").run(server.id);
    ServerMetricsService.record(server.id, server.name, {
      cpu_percent: 20,
      load_1m: 0.4,
      cpu_cores: 2,
      ram_total: 2_000_000_000,
      ram_used: 500_000_000,
      ram_free: 1_500_000_000,
      ram_percent: 25,
      disk_total: 20_000_000_000,
      disk_used: 18_200_000_000,
      disk_free: 1_800_000_000,
      disk_percent: 91,
    });

    let res = await admin.api(`/api/servers/${server.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'uninstalled', monitor_status: 'online', indicator: 'warn' });

    db.prepare("UPDATE servers SET monitor_status = 'offline' WHERE id = ?").run(server.id);
    res = await admin.api(`/api/servers/${server.id}`);
    expect(res.body.indicator).toBe('bad');

    db.prepare("UPDATE servers SET monitor_status = 'online' WHERE id = ?").run(server.id);
    db.prepare('UPDATE server_metrics SET disk_free = 5_000_000_000, disk_percent = 75 WHERE server_id = ?').run(server.id);
    res = await admin.api(`/api/servers/${server.id}`);
    expect(res.body.indicator).toBe('ok');
  });

  it('отправляет уведомление в Telegram при перегрузке с антиспамом и гистерезисом восстановления', async () => {
    const server = await addServer('alert-node');
    const deliverSpy = vi.spyOn(TelegramService, 'deliverEvent').mockResolvedValue();

    const base = {
      cpu_percent: 20,
      load_1m: 0.4,
      cpu_cores: 2,
      ram_total: 2_000_000_000,
      ram_used: 500_000_000,
      ram_free: 1_500_000_000,
      ram_percent: 25,
      disk_total: 20_000_000_000,
      disk_used: 18_600_000_000,
      disk_free: 1_400_000_000,
      disk_percent: 93,
    };

    // 1. Диск 93% -> предупреждение сразу
    ServerMetricsService.record(server.id, server.name, base, 1_000);
    expect(deliverSpy).toHaveBeenCalledTimes(1);
    expect(deliverSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: 'warning', type: 'server.resource.disk' }),
    );

    // 2. Повторный замер диск 94% через минуту -> антиспам, дубль не уходит
    ServerMetricsService.record(server.id, server.name, { ...base, disk_percent: 94 }, 61_000);
    expect(deliverSpy).toHaveBeenCalledTimes(1);

    // 3. Диск опустился до 85% (зона гистерезиса 80–90%) -> восстановления ещё нет
    ServerMetricsService.record(server.id, server.name, { ...base, disk_percent: 85 }, 121_000);
    expect(deliverSpy).toHaveBeenCalledTimes(1);

    // 4. Диск опустился ниже 80% -> событие восстановления
    ServerMetricsService.record(server.id, server.name, { ...base, disk_percent: 72 }, 181_000);
    expect(deliverSpy).toHaveBeenCalledTimes(2);
    expect(deliverSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: 'info', type: 'server.resource.disk.ok' }),
    );

    // 5. ЦП 95% один раз -> тревоги нет (сглаживание всплеска); второй раз подряд -> тревога
    ServerMetricsService.record(server.id, server.name, { ...base, disk_percent: 50, cpu_percent: 95 }, 241_000);
    expect(deliverSpy).toHaveBeenCalledTimes(2);
    ServerMetricsService.record(server.id, server.name, { ...base, disk_percent: 50, cpu_percent: 96 }, 301_000);
    expect(deliverSpy).toHaveBeenCalledTimes(3);
    expect(deliverSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: 'warning', type: 'server.resource.cpu' }),
    );
  });
});

describe('долгосрочные агрегаты server_metrics_rollups', () => {
  it('инкрементально обновляет бакеты, отдаёт 7d/30d/1y с нужной детализацией и откатывается на raw при пустых rollups', async () => {
    const server = await addServer('rollup-node');
    const anchorSec = Math.floor((Date.now() - 24 * 3600 * 1000) / 1000 / 21600) * 21600;
    const firstAt = sqliteTime((anchorSec + 60) * 1000);
    const secondAt = sqliteTime((anchorSec + 120) * 1000);

    ServerMetricsService.record(server.id, server.name, metricsSnapshot({
      cpu_percent: 20, ram_percent: 40, disk_percent: 50, swap_percent: 10, uptime_seconds: 100,
    }), Date.now(), firstAt);
    ServerMetricsService.record(server.id, server.name, metricsSnapshot({
      cpu_percent: 40, ram_percent: 60, disk_percent: 70, swap_percent: 30, uptime_seconds: 200,
    }), Date.now(), secondAt);

    const rollup = db.prepare(`
      SELECT * FROM server_metrics_rollups
      WHERE server_id = ? AND bucket_sec = 300 AND bucket_start = ?
    `).get(server.id, anchorSec) as any;
    expect(rollup).toMatchObject({ samples: 2, cpu_max: 40, ram_max: 60, disk_max: 70, uptime_max: 200 });
    expect(rollup.cpu_avg).toBeCloseTo(30);
    expect(rollup.ram_avg).toBeCloseTo(50);
    expect(rollup.disk_avg).toBeCloseTo(60);
    expect(rollup.swap_avg).toBeCloseTo(20);

    const hist7 = ServerMetricsService.history(server.id, '7d');
    expect(hist7.granularity).toBe('5m');
    expect(hist7.points).toHaveLength(1);
    expect(hist7.points[0]).toMatchObject({ cpu_max: 40, ram_max: 60, disk_max: 70, uptime_seconds: 200 });
    expect(hist7.points[0].cpu_percent).toBeCloseTo(30);
    expect(hist7.summary.cpu_max).toBe(40);
    expect(hist7.latest?.cpu_percent).toBe(40);

    const hist30 = ServerMetricsService.history(server.id, '30d');
    expect(hist30.granularity).toBe('1h');
    expect(hist30.points).toHaveLength(1);
    expect(hist30.points[0].disk_percent).toBeCloseTo(60);

    const histYear = ServerMetricsService.history(server.id, '1y');
    expect(histYear.granularity).toBe('6h');
    expect(histYear.points).toHaveLength(1);
    expect(histYear.points[0].recorded_at).toBe(sqliteTime(anchorSec * 1000));

    db.prepare('DELETE FROM server_metrics_rollups WHERE server_id = ?').run(server.id);
    const fallback = ServerMetricsService.history(server.id, '7d');
    expect(fallback.granularity).toBe('raw');
    expect(fallback.points).toHaveLength(2);
  });

  it('prune удаляет сырые точки старше 2 дней и rollup-строки по срокам их бакетов', async () => {
    const server = await addServer('prune-node');
    db.prepare(`
      INSERT INTO server_metrics (server_id, recorded_at) VALUES
      (?, datetime('now', '-3 days')),
      (?, datetime('now', '-1 hour'))
    `).run(server.id, server.id);

    const nowSec = Math.floor(Date.now() / 1000);
    const insertRollup = db.prepare(`
      INSERT INTO server_metrics_rollups (server_id, bucket_sec, bucket_start, samples)
      VALUES (?, ?, ?, 1)
    `);
    for (const [bucket, ageDays] of [
      [300, 9], [300, 1],
      [3600, 40], [3600, 10],
      [21600, 400], [21600, 100],
      [86400, 1200], [86400, 500],
    ] as const) {
      insertRollup.run(server.id, bucket, nowSec - ageDays * 86400);
    }

    ServerMetricsService.prune();

    expect((db.prepare('SELECT COUNT(*) AS c FROM server_metrics WHERE server_id = ?').get(server.id) as any).c).toBe(1);
    const counts = new Map(
      (db.prepare(`
        SELECT bucket_sec, COUNT(*) AS c FROM server_metrics_rollups
        WHERE server_id = ? GROUP BY bucket_sec
      `).all(server.id) as Array<{ bucket_sec: number; c: number }>).map((row) => [row.bucket_sec, row.c])
    );
    expect(counts).toEqual(new Map([[300, 1], [3600, 1], [21600, 1], [86400, 1]]));
  });
});

describe('computeResourceForecast', () => {
  const series = (values: number[], stepDays: number) => {
    const start = Date.UTC(2026, 0, 1);
    return values.map((value, index) => ({
      recorded_at: sqliteTime(start + index * stepDays * 86_400_000),
      value,
    }));
  };

  it('возвращает insufficient_data при малом числе точек или коротком интервале', () => {
    expect(computeResourceForecast(series([10, 20, 30], 1)).status).toBe('insufficient_data');
    const short = computeResourceForecast(series([10, 20, 30, 40], 1 / 24));
    expect(short.status).toBe('insufficient_data');
    expect(short.current_percent).toBe(40);
    expect(short.confidence).toBeNull();
  });

  it('определяет стабильный тренд и не считает сроки заполнения', () => {
    const forecast = computeResourceForecast(series([50, 51, 50, 49, 50], 1));
    expect(forecast.status).toBe('stable');
    expect(forecast.days_to_90).toBeNull();
    expect(forecast.days_to_100).toBeNull();
    expect(forecast.slope_per_day).not.toBeNull();
  });

  it('строит линейный прогноз растущего потребления с days_to_90/100 и высокой уверенностью', () => {
    const forecast = computeResourceForecast(series([10, 20, 30, 40, 50], 2));
    expect(forecast.status).toBe('growing');
    expect(forecast.current_percent).toBe(50);
    expect(forecast.slope_per_day).toBeCloseTo(5);
    expect(forecast.days_to_90).toBeCloseTo(8);
    expect(forecast.days_to_100).toBeCloseTo(10);
    expect(forecast.confidence).toBe('high');
    expect(forecast.sample_days).toBe(8);
  });
});

describe('GET /api/servers/metrics/compare', () => {
  it('сравнивает только локальные серверы, валидирует range/ids и закрыт для гостя', async () => {
    const first = await addServer('compare-first');
    const second = await addServer('compare-second');
    const partnerNode = await addServer('compare-partner');
    const panelId = Number(db.prepare(`
      INSERT INTO remote_panels (name, base_url, token) VALUES ('partner-panel', 'https://partner.example.com', 'token')
    `).run().lastInsertRowid);
    db.prepare('UPDATE servers SET remote_panel_id = ? WHERE id = ?').run(panelId, partnerNode.id);

    const at = sqliteTime(Date.now());
    ServerMetricsService.record(first.id, first.name, metricsSnapshot({ cpu_percent: 30, disk_percent: 55 }), Date.now(), at);
    ServerMetricsService.record(second.id, second.name, metricsSnapshot({ cpu_percent: 60, disk_percent: 65 }), Date.now(), at);

    const res = await admin.api(`/api/servers/metrics/compare?range=24h&ids=${first.id},${partnerNode.id},${second.id},${first.id}`);
    expect(res.status).toBe(200);
    expect(res.body.range).toBe('24h');
    expect(res.body.granularity).toBe('raw');
    expect(res.body.servers.map((item: any) => item.server_id)).toEqual([first.id, second.id]);
    expect(res.body.servers[0]).toMatchObject({ server_name: first.name });
    expect(res.body.servers[0].summary.cpu_avg).toBe(30);
    expect(res.body.servers[0].forecast).toHaveProperty('disk');
    expect(res.body.servers[0].points.length).toBeGreaterThan(0);

    const partnerMetrics = await admin.api(`/api/servers/${partnerNode.id}/metrics?range=30d`);
    expect(partnerMetrics.status).toBe(200);
    expect(partnerMetrics.body).toMatchObject({ range: '30d', granularity: '1h', latest: null, points: [] });
    expect(partnerMetrics.body.summary.cpu_avg).toBeNull();
    expect(partnerMetrics.body.forecast.disk.status).toBe('insufficient_data');

    expect((await admin.api('/api/servers/metrics/compare?range=2y')).status).toBe(400);
    expect((await admin.api('/api/servers/metrics/compare?ids=1,zero')).status).toBe(400);

    AuthService.saveGuestSettings({ enabled: true, username: 'metrics_guest', password: 'GuestPassword123!' });
    const guest = AuthService.loginWithTotp('metrics_guest', 'GuestPassword123!') as { token: string };
    const guestRes = await env.request('/api/servers/metrics/compare', {
      headers: { Authorization: `Bearer ${guest.token}` },
    });
    expect(guestRes.status).toBe(403);
    AuthService.saveGuestSettings({ enabled: false, username: 'metrics_guest' });
  });
});
