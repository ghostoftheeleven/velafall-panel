import { describe, expect, it } from 'vitest';
import type { MonitoredHost } from '../../api/hosts';
import type { Server } from '../../types';
import { buildServerList, withAgentStatus, type ServerPreset } from './serverList';

const server = (id: number, extra: Partial<Server> = {}) => ({
  id, name: 'node-' + id, host: 'host-' + id, status: 'uninstalled', indicator: 'ok', ...extra,
} as Server);
const host = (id: number, online = true): MonitoredHost => ({
  kind: 'agent', id, name: 'agent-' + id, hostname: 'pc-' + id, online, serverIds: [],
  lastSeen: '', intervalSeconds: 60, desiredRevision: 1, appliedRevision: 1,
  metrics: {
    version: '1', arch: 'amd64', uptimeSeconds: 0, memoryAvailableBytes: 0, memoryTotalBytes: 0,
    diskTotalBytes: 100, diskFreeBytes: 40, load1: 50,
  },
});
const servers = [
  server(2, { tags: ['ЗАПАД'], indicator: 'warn', metrics: { cpu_percent: 0, disk_percent: 50 } as Server['metrics'] }),
  server(1, { country: 'de', tags: ['Запад'], metrics: { cpu_percent: 30, disk_percent: 80 } as Server['metrics'] }),
  server(3, { indicator: 'idle' }),
  server(4, { indicator: 'installing' }),
];
const agents = [host(1), host(2, false)];
const byServer = new Map([[3, host(7)]]);
function list(filters: Partial<ServerPreset> = {}, query = '') {
  return buildServerList(servers, agents, byServer, {
    favoriteIds: new Set([1]), query,
    preset: { status: 'all', favorites: false, tag: null, sort: 'name', ...filters },
  });
}

describe('общий список серверов и агентов', () => {
  it('объединяет выборку и сортирует диски в процентах, а load1 не сопоставляет с ЦП', () => {
    expect(list({ sort: 'cpu' }).cards.map(card => card.name)).toEqual([
      'node-1', 'node-2', 'agent-1', 'agent-2', 'node-3', 'node-4',
    ]);
    expect(list({ sort: 'disk' }).cards.map(card => card.name)).toEqual([
      'node-1', 'agent-1', 'agent-2', 'node-2', 'node-3', 'node-4',
    ]);
    expect(list({ sort: 'status' }).cards.map(card => card.name)).toEqual([
      'agent-2', 'node-2', 'node-3', 'node-4', 'agent-1', 'node-1',
    ]);
    expect(servers.map(s => s.id)).toEqual([2, 1, 3, 4]);
  });

  it('считает фильтры до ограничения по статусу и не смешивает ID хоста и сервера', () => {
    const { cards, allTags, statusCounts, favoriteCount } = list({ status: 'attention' });
    expect(statusCounts).toEqual({ all: 6, ok: 2, attention: 3, bad: 1 });
    expect(cards.map(s => s.id)).toEqual([2, 3, 4]);
    expect(favoriteCount).toBe(1);
    expect(allTags).toEqual(['Запад']);
    expect(list({ favorites: true }).cards.map(s => s.name)).toEqual(['node-1']);
    expect(list({ tag: 'запад' }).statusCounts).toEqual({ all: 2, ok: 1, attention: 1, bad: 0 });
  });

  it('ищет привязанный агент, самостоятельный хост и страну ноды', () => {
    expect(list({}, ' PC-7 ').cards.map(s => s.name)).toEqual(['node-3']);
    expect(list({}, 'PC-1').cards.map(s => s.name)).toEqual(['agent-1']);
    expect(list({}, 'Германия').cards.map(s => s.name)).toEqual(['node-1']);
  });

  it('различает доступность через агент, отдельный SSH, предупреждение диска и установку сервиса', () => {
    const ssh = server(1, { has_ssh_key: true });
    const installing = server(2, { status: 'installing' });
    expect(withAgentStatus(ssh, host(1, false))).toBe(ssh);
    expect(withAgentStatus(installing, host(2, false))).toBe(installing);
    expect(withAgentStatus(servers[0], host(1)).indicator).toBe('warn');
    expect(withAgentStatus(servers[0], host(1, false))).toMatchObject({ indicator: 'bad', status: 'uninstalled' });
    expect(withAgentStatus({ ...ssh, agent_managed: true }, host(1, false)).indicator).toBe('bad');
  });
});
