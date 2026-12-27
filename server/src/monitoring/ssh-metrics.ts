import type { CpuSample, ParsedServerMetrics } from './metrics.js';
import { round1 } from './metrics.js';

/**
 * Команда чтения метрик с ноды без sudo и без сторонних пакетов:
 * /proc/stat (CPU), /proc/loadavg (LA 1m), nproc (ядра), /proc/meminfo (ОЗУ), df -B1 -P / (ПЗУ).
 */
export const METRICS_COMMAND = [
  "awk '/^cpu / {print \"CPU\", $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat 2>/dev/null",
  "awk '{print \"LOAD\", $1}' /proc/loadavg 2>/dev/null",
  "nproc 2>/dev/null | awk '{print \"CORES\", $1}'",
  "awk '/^MemTotal:|^MemAvailable:|^MemFree:|^Buffers:|^Cached:|^SwapTotal:|^SwapFree:/ {gsub(/:/, \"\", $1); print \"MEM\", $1, $2}' /proc/meminfo 2>/dev/null",
  "df -B1 -P / 2>/dev/null | awk 'NR==2 {print \"DISK\", $2, $3, $4}'",
  "awk '{print \"UPTIME\", int($1)}' /proc/uptime 2>/dev/null",
].join('; ');

function toFiniteNonNeg(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function clampPercent(value: number): number {
  return round1(Math.min(100, Math.max(0, value)));
}

/**
 * Разбирает вывод METRICS_COMMAND. Нода — недоверенная сторона, поэтому все числа валидируются.
 */
export function parseServerMetrics(stdout: string, prevCpu?: CpuSample | null): ParsedServerMetrics | null {
  let cpuSample: CpuSample | null = null;
  let load1m: number | null = null;
  let cpuCores: number | null = null;
  const mem: Record<string, number> = {};
  let diskTotal: number | null = null;
  let diskUsed: number | null = null;
  let diskFree: number | null = null;
  let uptimeSeconds: number | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const tag = parts[0];

    if (tag === 'CPU' && parts.length >= 5) {
      const nums = parts.slice(1).map((p) => toFiniteNonNeg(p));
      if (nums.slice(0, 4).every((n) => n !== null)) {
        const vals = nums.map((n) => n ?? 0);
        const total = vals.reduce((acc, v) => acc + v, 0);
        // idle (4-й столбец /proc/stat) + iowait (5-й столбец)
        const idle = vals[3] + (vals[4] ?? 0);
        if (total > 0) cpuSample = { total, idle };
      }
    } else if (tag === 'LOAD') {
      const v = toFiniteNonNeg(parts[1]);
      if (v !== null) load1m = Math.round(v * 100) / 100;
    } else if (tag === 'CORES') {
      const v = toFiniteNonNeg(parts[1]);
      if (v !== null && v >= 1 && v <= 4096) cpuCores = Math.trunc(v);
    } else if (tag === 'MEM' && parts.length >= 3) {
      const v = toFiniteNonNeg(parts[2]);
      if (v !== null) mem[parts[1]] = v;
    } else if (tag === 'DISK' && parts.length >= 4) {
      const t = toFiniteNonNeg(parts[1]);
      const u = toFiniteNonNeg(parts[2]);
      const f = toFiniteNonNeg(parts[3]);
      if (t !== null && t > 0 && u !== null && f !== null) {
        diskTotal = Math.round(t);
        diskUsed = Math.round(u);
        diskFree = Math.round(f);
      }
    } else if (tag === 'UPTIME') {
      const v = toFiniteNonNeg(parts[1]);
      if (v !== null) uptimeSeconds = Math.floor(v);
    }
  }

  let cpuPercent: number | null = null;
  if (cpuSample && prevCpu && cpuSample.total > prevCpu.total) {
    const dTotal = cpuSample.total - prevCpu.total;
    const dIdle = Math.max(0, cpuSample.idle - prevCpu.idle);
    cpuPercent = clampPercent(((dTotal - dIdle) / dTotal) * 100);
  } else if (load1m !== null && cpuCores !== null && cpuCores > 0) {
    // На самом первом опросе, пока нет предыдущего /proc/stat, оцениваем загрузку по load_1m / cores
    cpuPercent = clampPercent((load1m / cpuCores) * 100);
  }

  let ramTotal: number | null = null;
  let ramFree: number | null = null;
  let ramUsed: number | null = null;
  let ramPercent: number | null = null;
  if (mem.MemTotal && mem.MemTotal > 0) {
    ramTotal = Math.round(mem.MemTotal * 1024);
    const availKiB =
      mem.MemAvailable !== undefined
        ? mem.MemAvailable
        : (mem.MemFree ?? 0) + (mem.Buffers ?? 0) + (mem.Cached ?? 0);
    ramFree = Math.min(ramTotal, Math.max(0, Math.round(availKiB * 1024)));
    ramUsed = ramTotal - ramFree;
    ramPercent = clampPercent((ramUsed / ramTotal) * 100);
  }

  const diskPercent = diskTotal && diskTotal > 0 && diskUsed !== null
    ? clampPercent((diskUsed / diskTotal) * 100)
    : null;

  let swapTotal: number | null = null;
  let swapFree: number | null = null;
  let swapUsed: number | null = null;
  let swapPercent: number | null = null;
  if (mem.SwapTotal && mem.SwapTotal > 0) {
    swapTotal = Math.round(mem.SwapTotal * 1024);
    swapFree = Math.min(swapTotal, Math.max(0, Math.round((mem.SwapFree ?? 0) * 1024)));
    swapUsed = swapTotal - swapFree;
    swapPercent = clampPercent((swapUsed / swapTotal) * 100);
  }

  if (cpuPercent === null && ramTotal === null && diskTotal === null) {
    return null;
  }

  return {
    snapshot: {
      cpu_percent: cpuPercent,
      load_1m: load1m,
      cpu_cores: cpuCores,
      ram_total: ramTotal,
      ram_used: ramUsed,
      ram_free: ramFree,
      ram_percent: ramPercent,
      disk_total: diskTotal,
      disk_used: diskUsed,
      disk_free: diskFree,
      disk_percent: diskPercent,
      swap_total: swapTotal,
      swap_used: swapUsed,
      swap_free: swapFree,
      swap_percent: swapPercent,
      uptime_seconds: uptimeSeconds,
    },
    cpuSample,
  };
}
