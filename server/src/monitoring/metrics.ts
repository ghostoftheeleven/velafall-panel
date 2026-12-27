// Период, глубина и размер корзины выбираются вместе.
export const ranges = {
  '1h':  { since: '-1 hour',   granularity: 'raw', bucket: 0 },
  '6h':  { since: '-6 hours',  granularity: 'raw', bucket: 0 },
  '24h': { since: '-24 hours', granularity: 'raw', bucket: 0 },
  '7d':  { since: '-7 days',   granularity: '5m',  bucket: 300 },
  '30d': { since: '-30 days',  granularity: '1h',  bucket: 3600 },
  '1y':  { since: '-365 days', granularity: '6h',  bucket: 21600 },
} as const;
export type MetricsRange = keyof typeof ranges;
export type MetricsGranularity = (typeof ranges)[MetricsRange]['granularity'];

export interface ServerMetricsPoint {
  cpu_percent: number | null;
  load_1m: number | null;
  cpu_cores: number | null;
  ram_total: number | null;
  ram_used: number | null;
  ram_free: number | null;
  ram_percent: number | null;
  disk_total: number | null;
  disk_used: number | null;
  disk_free: number | null;
  disk_percent: number | null;
  swap_total?: number | null;
  swap_used?: number | null;
  swap_free?: number | null;
  swap_percent?: number | null;
  uptime_seconds?: number | null;
  cpu_max?: number | null;
  ram_max?: number | null;
  disk_max?: number | null;
  recorded_at: string;
}

export interface ResourceForecastItem {
  status: 'growing' | 'stable' | 'insufficient_data';
  current_percent: number | null;
  slope_per_day: number | null;
  days_to_90: number | null;
  days_to_100: number | null;
  confidence: 'low' | 'medium' | 'high' | null;
  sample_days: number;
}

export interface ServerResourceForecast {
  disk: ResourceForecastItem;
  ram: ResourceForecastItem;
  cpu: ResourceForecastItem;
}

export interface MetricsSummary {
  cpu_avg: number | null;
  cpu_max: number | null;
  ram_avg: number | null;
  ram_max: number | null;
  disk_avg: number | null;
  disk_max: number | null;
}

export interface ServerMetricsHistory {
  range: MetricsRange;
  granularity: MetricsGranularity;
  latest: ServerMetricsPoint | null;
  points: ServerMetricsPoint[];
  summary: MetricsSummary;
  forecast: ServerResourceForecast;
}

export interface CpuSample {
  total: number;
  idle: number;
}

export interface ParsedServerMetrics {
  snapshot: Omit<ServerMetricsPoint, 'recorded_at'>;
  cpuSample: CpuSample | null;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function parseMetricTime(recordedAt: string): number {
  const value = recordedAt.trim();
  if (!value) return Number.NaN;
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(value);
  const normalized = hasZone ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(normalized);
}
