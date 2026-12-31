import type { MonitoredHost } from '../../api/hosts';
import { serverIndicator } from '../../serverHealth';
import type { Server, ServerIndicator } from '../../types';
import { countryName } from '../../utils';

export type ServerCard = Server | MonitoredHost;
export type ServerStatusFilter = 'all' | 'ok' | 'attention' | 'bad';
export type ServerSort = 'name' | 'status' | 'cpu' | 'disk';
export interface ServerPreset {
  status: ServerStatusFilter;
  tag: string | null;
  favorites: boolean;
  sort: ServerSort;
}

const tones = {
  missing: { text: 'text-faint', bar: 'bg-faint/30' },
  high: { text: 'text-bad', bar: 'bg-bad' },
  elevated: { text: 'text-warn', bar: 'bg-warn' },
  normal: { text: 'text-ink', bar: 'bg-cyan/80' },
};

export function metricTone(percent: number | null | undefined) {
  if (percent == null) return tones.missing;
  if (percent >= 90) return tones.high;
  if (percent >= 80) return tones.elevated;
  return tones.normal;
}

const collator = new Intl.Collator('ru', { sensitivity: 'base' });
const rank: Record<ServerIndicator, number> = { bad: 0, warn: 1, idle: 2, installing: 3, ok: 4 };

/** Для машины без SSH доступность определяет агент. Состояние сервиса при этом не меняется. */
export function withAgentStatus(server: Server, host?: MonitoredHost): Server {
  if (!host || (!server.agent_managed && (server.has_ssh_key || server.has_ssh_password)) ||
      server.installing || server.status === 'installing') return server;
  const indicator = !host.online ? 'bad' : serverIndicator(server) === 'warn' ? 'warn' : 'ok';
  return server.indicator === indicator ? server : { ...server, indicator };
}

function indicator(card: ServerCard): ServerIndicator {
  if ('hostname' in card) return card.online ? 'ok' : 'bad';
  return serverIndicator(card);
}

function sortValue(card: ServerCard, sort: ServerSort): number {
  if (sort === 'name') return 0;
  if (sort === 'status') return rank[indicator(card)];
  if ('hostname' in card) {
    const metrics = card.metrics;
    if (sort === 'disk' && metrics?.diskTotalBytes) return -100 * (1 - metrics.diskFreeBytes / metrics.diskTotalBytes);
    if (sort === 'cpu' && metrics?.cpuPercent != null && card.online) return -metrics.cpuPercent;
    return Number.MAX_VALUE;
  }
  const percent = sort === 'cpu' ? card.metrics?.cpu_percent : card.metrics?.disk_percent;
  return percent == null ? Number.MAX_VALUE : -percent;
}

function matches(card: ServerCard, query: string, byServer: ReadonlyMap<number, MonitoredHost>) {
  if (!query) return true;
  if ('hostname' in card) return card.name.toLowerCase().includes(query) || card.hostname.toLowerCase().includes(query);
  const country = card.country ? card.country + ' ' + countryName(card.country) : '';
  const host = byServer.get(card.id);
  return [card.name, card.host, country, host?.hostname, host?.name].some(value => value?.toLowerCase().includes(query));
}

/** Счётчики учитывают все фильтры, кроме выбранного статуса. Отдельные агенты не имеют тегов и избранного. */
export function buildServerList(
  servers: Server[],
  standalone: MonitoredHost[],
  byServer: ReadonlyMap<number, MonitoredHost>,
  { query, preset, favoriteIds }: { query: string; preset: ServerPreset; favoriteIds: ReadonlySet<number> },
) {
  const search = query.trim().toLowerCase();
  const tag = preset.tag?.toLowerCase();
  const tags = new Map<string, string>();
  const cards: ServerCard[] = [];
  const statusCounts = { all: 0, ok: 0, attention: 0, bad: 0 };
  let favoriteCount = 0;

  function add(card: ServerCard) {
    if (!matches(card, search, byServer)) return;
    const state = indicator(card);
    const group = state === 'ok' || state === 'bad' ? state : 'attention';
    statusCounts.all++;
    statusCounts[group]++;
    if (preset.status === 'all' || preset.status === group) cards.push(card);
  }

  for (const server of servers) {
    for (const value of server.tags ?? []) tags.set(value.toLowerCase(), value);
    const favorite = favoriteIds.has(server.id);
    if (favorite) favoriteCount++;
    if (preset.favorites && !favorite) continue;
    if (tag && !server.tags?.some(value => value.toLowerCase() === tag)) continue;
    add(server);
  }
  if (!preset.favorites && !tag) for (const host of standalone) add(host);
  cards.sort((a, b) => sortValue(a, preset.sort) - sortValue(b, preset.sort) || collator.compare(a.name, b.name) || a.id - b.id);
  return { cards, statusCounts, favoriteCount, allTags: [...tags.values()].sort(collator.compare) };
}
