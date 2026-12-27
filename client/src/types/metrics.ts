export type MetricsRange = '1h' | '6h' | '24h' | '7d' | '30d' | '1y';
export type MetricsGranularity = 'raw' | '5m' | '1h' | '6h';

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
  granularity?: MetricsGranularity;
  latest: ServerMetricsPoint | null;
  points: ServerMetricsPoint[];
  summary?: MetricsSummary;
  forecast?: ServerResourceForecast;
}

export interface ServerMetricsComparisonItem {
  server_id: number;
  server_name: string;
  country: string | null;
  latest: ServerMetricsPoint | null;
  summary: MetricsSummary;
  forecast: ServerResourceForecast;
  points: ServerMetricsPoint[];
}

export interface ServerMetricsComparison {
  range: MetricsRange;
  granularity: MetricsGranularity;
  servers: ServerMetricsComparisonItem[];
}
