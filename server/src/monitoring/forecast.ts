import type { ServerMetricsPoint, ResourceForecastItem, MetricsSummary } from './metrics.js';
import { round1, parseMetricTime } from './metrics.js';

const MAX_POINTS = 120;
const DAY_MS = 86_400_000;

/**
 * Прореживает длинную серию до maxPoints точек, сохраняя первую, последнюю и равномерные выборки.
 */
export function downsamplePoints<T>(points: T[], maxPoints = MAX_POINTS): T[] {
  if (points.length <= maxPoints) return points;
  const result: T[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    result.push(points[Math.round(i * step)]);
  }
  return result;
}

function insufficientForecast(currentPercent: number | null, sampleDays: number): ResourceForecastItem {
  return {
    status: 'insufficient_data',
    current_percent: currentPercent,
    slope_per_day: null,
    days_to_90: null,
    days_to_100: null,
    confidence: null,
    sample_days: sampleDays,
  };
}

export function computeResourceForecast(points: Array<{ recorded_at: string; value: number | null }>): ResourceForecastItem {
  const valid = points
    .map((point) => ({ time: parseMetricTime(point.recorded_at), value: point.value }))
    .filter((point): point is { time: number; value: number } =>
      Number.isFinite(point.time) && point.value !== null && Number.isFinite(point.value)
    )
    .sort((a, b) => a.time - b.time);

  const current = valid.length > 0 ? valid[valid.length - 1].value : null;
  const sampleDays = valid.length >= 2 ? (valid[valid.length - 1].time - valid[0].time) / DAY_MS : 0;
  if (valid.length < 4 || sampleDays < 0.25) {
    return insufficientForecast(current, sampleDays);
  }

  const x0 = valid[0].time;
  const xs = valid.map((point) => (point.time - x0) / DAY_MS);
  const ys = valid.map((point) => point.value);
  const meanX = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const meanY = ys.reduce((sum, y) => sum + y, 0) / ys.length;
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < xs.length; i++) {
    numerator += (xs[i] - meanX) * (ys[i] - meanY);
    denominator += (xs[i] - meanX) ** 2;
  }
  if (denominator === 0) return insufficientForecast(current, sampleDays);

  const slope = numerator / denominator;
  const intercept = meanY - slope * meanX;
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < xs.length; i++) {
    const predicted = intercept + slope * xs[i];
    ssRes += (ys[i] - predicted) ** 2;
    ssTot += (ys[i] - meanY) ** 2;
  }
  const r2 = ssTot === 0 ? 1 : Math.max(0, Math.min(1, 1 - ssRes / ssTot));
  const confidence = sampleDays >= 7 && r2 >= 0.7 ? 'high' : sampleDays >= 2 && r2 >= 0.4 ? 'medium' : 'low';

  if (slope <= 0.05) {
    return {
      status: 'stable',
      current_percent: current,
      slope_per_day: slope,
      days_to_90: null,
      days_to_100: null,
      confidence,
      sample_days: sampleDays,
    };
  }

  const capDays = (days: number) => round1(Math.min(3650, Math.max(0, days)));
  return {
    status: 'growing',
    current_percent: current,
    slope_per_day: slope,
    days_to_90: current !== null && current >= 90 ? 0 : capDays((90 - (current ?? 0)) / slope),
    days_to_100: current !== null && current >= 100 ? 0 : capDays((100 - (current ?? 0)) / slope),
    confidence,
    sample_days: sampleDays,
  };
}

function averageAndMax(points: ServerMetricsPoint[], avgKey: 'cpu_percent' | 'ram_percent' | 'disk_percent', maxKey: 'cpu_max' | 'ram_max' | 'disk_max') {
  let sum = 0;
  let count = 0;
  let max: number | null = null;
  for (const point of points) {
    const avg = point[avgKey];
    if (avg !== null && avg !== undefined && Number.isFinite(avg)) {
      sum += avg;
      count++;
    }
    const peak = point[maxKey] ?? avg;
    if (peak !== null && peak !== undefined && Number.isFinite(peak)) {
      max = max === null ? peak : Math.max(max, peak);
    }
  }
  return {
    avg: count > 0 ? round1(sum / count) : null,
    max: max === null ? null : round1(max),
  };
}

export function computeSummary(points: ServerMetricsPoint[]): MetricsSummary {
  const cpu = averageAndMax(points, 'cpu_percent', 'cpu_max');
  const ram = averageAndMax(points, 'ram_percent', 'ram_max');
  const disk = averageAndMax(points, 'disk_percent', 'disk_max');
  return {
    cpu_avg: cpu.avg,
    cpu_max: cpu.max,
    ram_avg: ram.avg,
    ram_max: ram.max,
    disk_avg: disk.avg,
    disk_max: disk.max,
  };
}

export function emptyResourceForecast(): ResourceForecastItem {
  return insufficientForecast(null, 0);
}
