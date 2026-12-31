import type { Overview, PanelEvent } from './types';

export type TrafficSample = Pick<Overview, 'hour' | 'traffic' | 'since'> & { time: number };

// Сопоставляем одинаковые часы: на границе часа самый старый час исчезает из истории.
export function trafficRate(previous: TrafficSample | undefined, current: TrafficSample) {
  if (!previous || previous.since !== current.since) return null;
  const seconds = (current.time - previous.time) / 1000;
  if (seconds < 1 || seconds > 180 || current.hour < previous.hour || current.hour > previous.hour + 1) return null;
  const bytes = (sample: TrafficSample) => sample.traffic.reduce((total, point) =>
    point.hour >= previous.hour && point.hour <= current.hour ? total + point.rx + point.tx : total, 0);
  const delta = bytes(current) - bytes(previous);
  return delta >= 0 ? delta / seconds : null;
}

export function eventLink(event: PanelEvent) {
  if (event.entity_kind === 'server' && /^\d+$/.test(event.entity_id ?? '')) return `#/servers/${event.entity_id}`;
  if (event.type.startsWith('uptime.')) return '#/uptime';
  if (event.type.startsWith('backup.')) return '#/security/backups';
  if (event.type.startsWith('provider.')) return '#/providers';
  if (event.type.startsWith('sync.')) return '#/operations';
  return '#/events';
}
