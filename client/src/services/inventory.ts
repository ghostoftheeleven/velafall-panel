import type { CatalogPluginItem, Overview, Server, ServiceInstance } from '../types';

export const stateNames: Record<string, string> = {
  running: 'Работает', error: 'Ошибка', stopped: 'Остановлен', missing: 'Не найден', installed: 'Установлен',
  online: 'В сети', offline: 'Нет связи', installing: 'Установка', badge: 'Отметка', disabled: 'Отключён',
  degraded: 'Частичный сбой', unknown: 'Нет данных',
};
const priority = ['error', 'offline', 'missing', 'degraded', 'stopped', 'unknown', 'installing', 'installed', 'running', 'online'];
export const needsAttention = (s: ServiceInstance) => priority.slice(0, 5).includes(s.status);
export const serviceKey = (s: ServiceInstance) => [s.server_id ?? 'panel', s.plugin_id, s.id].join(':');

export function serviceHref(item: ServiceInstance, plugin?: CatalogPluginItem) {
  const server = item.server_id;
  if (plugin?.has_client_bundle && plugin.enabled !== false) {
    return '#/plugins/' + encodeURIComponent(item.plugin_id) + (server ? '?server=' + server : '');
  }
  return server ? '#/servers/' + server : '#/plugins';
}

export function serviceLabel(item: ServiceInstance) {
  return item.source === 'badge' ? 'Отмечен плагином' : stateNames[item.status] ?? 'Неизвестно';
}

export function serviceTransport(item: ServiceInstance) {
  if (item.transport === 'agent') return 'Агент';
  if (item.transport === 'ssh') return 'SSH';
  if (item.transport === 'partner') return 'Партнёр';
  if (item.transport === 'panel') return 'Панель';
  return '';
}

export function groupServices(rows: ServiceInstance[]) {
  const groups = new Map<string, ServiceInstance[]>();
  for (const row of rows) {
    const key = row.server_id + ':' + row.plugin_id;
    const items = groups.get(key) ?? [];
    items.push(row);
    groups.set(key, items);
  }
  for (const items of groups.values()) items.sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status));
  return groups;
}

// A previous server release may return only the legacy badge array during an upgrade.
export function inventoryRows(data: Overview, servers: Server[], plugins: CatalogPluginItem[]) {
  if (data.service_inventory === 1) return data.services;
  const rows = [...data.services];
  const exists = new Set(rows.map(s => s.server_id + ':' + s.plugin_id.toLowerCase()));
  const byName = new Map(plugins.map(p => [p.name.toLowerCase(), p.id]));
  for (const server of servers) for (const name of server.plugin_badges ?? []) {
    const id = byName.get(name.toLowerCase()) ?? name;
    const key = server.id + ':' + id.toLowerCase();
    if (exists.has(key)) continue;
    exists.add(key);
    rows.push({ id: 'legacy', name, server_id: server.id, plugin_id: id, status: 'unknown', source: 'badge', updated_at: null });
  }
  return rows;
}
