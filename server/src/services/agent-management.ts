import { features } from '../features/index.js';
import { activePlugins } from '../plugins/installed.js';
import { db } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import { HttpError } from '../utils/http.js';
import { PluginRuntime } from './plugin-runtime.service.js';

export function assertAgentHost(id: number, windows = false) {
  const host = db.prepare("SELECT metrics_json FROM hosts WHERE id=? AND kind='agent' AND revoked_at IS NULL").get(id);
  if (!host) {
    throw new HttpError(404, 'Агент не найден');
  }
  if ((!!host.metrics_json && JSON.parse(String(host.metrics_json)).platform === 'windows') !== windows) {
    throw new HttpError(409, 'Проверьте платформу агента. На Windows доступны мониторинг и Sirena');
  }
}

interface AgentService {
  pluginId: string;
  serverId: number;
  container: string;
  name: string;
}

function dockerTargets(hostId: number, serverId?: number) {
  const dockerIds = Object.keys(features.profiles).filter(id => features.profiles[id].installer === 'docker');
  const rows = db.prepare(`
    SELECT spi.server_id, spi.plugin_id, spi.container_name
    FROM server_plugin_instances spi
    JOIN servers s ON s.id = spi.server_id
    WHERE s.host_id = ? AND s.remote_panel_id IS NULL AND (? IS NULL OR s.id = ?)
      AND NOT (spi.plugin_id IN (SELECT value FROM json_each(?)) AND spi.status = 'error' AND spi.published_port IS NULL)
  `).all(hostId, serverId ?? null, serverId ?? null, JSON.stringify(dockerIds));
  // В БД один экземпляр на пару (server_id, plugin_id). Карта живёт только до конца чтения инвентаря.
  return new Map(rows.map(row => [`${row.server_id}:${row.plugin_id}`, row.container_name]));
}

// Never infer a target from the request, an IP address, or a fresh catalog entry.
export function agentInventory(hostId: number, serverId?: number, installed = activePlugins()) {
  const plugins: { pluginId: string; name: string }[] = [];
  const services: AgentService[] = [];
  const host = db.prepare('SELECT approved_services FROM hosts WHERE id=? AND management_enabled=1 AND revoked_at IS NULL').get(hostId);
  const local: { pluginId: string; container: string }[] = host ? JSON.parse(String(host.approved_services)) : [];
  // ID 0 обозначает локальное разрешение без учётных данных SSH. Привязанная
  // запись приоритетнее, чтобы не обойти очередь операций её сервера.
  if (serverId === 0) serverId = undefined;
  const servers = db.prepare(`SELECT * FROM server_records WHERE host_id=? AND remote_panel_id IS NULL
    AND (? IS NULL OR id=?) ORDER BY id`).all(hostId, serverId ?? null, serverId ?? null) as unknown as ServerRow[];
  let containers: ReturnType<typeof dockerTargets> | undefined;
  for (const { manifest } of installed.values()) {
    const { id: pluginId, version } = manifest;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(pluginId)) continue;
    const name = typeof manifest.name === 'string' ? manifest.name : pluginId;
    plugins.push({ pluginId, name });
    if (manifest.kind === 'docker-service' && servers.length) containers ??= dockerTargets(hostId, serverId);
    for (const server of servers) {
      const targets = manifest.kind === 'docker-service'
        ? [containers?.get(`${server.id}:${pluginId}`)]
        : PluginRuntime.agentTargets(pluginId, version, server);
      for (const container of targets) {
        if (typeof container !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container)) continue;
        services.push({ pluginId, serverId: server.id, container, name });
      }
    }
    if (!serverId) for (const {pluginId: approved, container} of local) {
      if (approved !== pluginId || services.some(s => s.pluginId === pluginId && s.container === container)) continue;
      services.push({ pluginId, serverId: 0, container, name });
    }
  }
  return { plugins, services: services.map(service => ({
    ...service, approved: local.some(item => item.pluginId === service.pluginId && item.container === service.container),
  })) };
}

export function agentServices(hostId: number, serverId?: number) {
  return agentInventory(hostId, serverId).services;
}

export function resolveAgentTarget(hostId: number, serverId: number, pluginId: string, expected?: string) {
  if (!expected) return null;
  return agentServices(hostId, serverId).find(s => s.serverId === serverId && s.pluginId === pluginId && s.container === expected)?.container ?? null;
}
