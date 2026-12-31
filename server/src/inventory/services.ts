import { db } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import { features } from '../features/index.js';
import { activePlugins } from '../plugins/installed.js';
import { PluginRuntime } from '../services/plugin-runtime.service.js';

type Instance = {
  server_id: number | null;
  plugin_id: string;
  id: string;
  name: string;
  status: string;
  updated_at: string | null;
  version?: string | null;
  detail?: string | null;
  source: 'docker' | 'runtime' | 'protocol' | 'badge';
};

const key = (server: number | null, plugin: string) => (server ?? 0) + ':' + plugin;

/** Admin read model. No remote commands, raw settings, credentials or command output. */
export function serviceInventory(now = Date.now(), serverId?: number) {
  const installed = activePlugins();
  const machines = (serverId === undefined
    ? db.prepare('SELECT * FROM server_records ORDER BY id').all()
    : db.prepare('SELECT * FROM server_records WHERE id=?').all(serverId)) as unknown as ServerRow[];
  const byId = new Map(machines.map(row => [row.id, row]));
  const bindings = new Set(db.prepare('SELECT server_id,plugin_id FROM agent_service_bindings').all()
    .map(item => key(Number(item.server_id), String(item.plugin_id))));
  const rows: Instance[] = [];
  const represented = new Set<string>();
  const add = (item: Instance) => {
    represented.add(key(item.server_id, item.plugin_id));
    rows.push(item);
  };
  const pluginName = (id: string) => installed.get(id)?.manifest.name || id;
  const docker = db.prepare(`SELECT server_id,plugin_id,status,updated_at FROM server_plugin_instances
    ORDER BY server_id,plugin_id`).all() as unknown as Pick<Instance, 'server_id' | 'plugin_id' | 'status' | 'updated_at'>[];
  for (const item of docker) if (serverId === undefined || item.server_id === serverId) add({ ...item, id: 'container', name: pluginName(item.plugin_id), source: 'docker' });
  for (const service of PluginRuntime.getDeclaredServices()) {
    if (serverId !== undefined && service.serverId !== serverId) continue;
    const { id, plugin_id, name, status, version, detail, observedAt, staleAfterSeconds } = service;
    const stale = staleAfterSeconds && (!observedAt || now - Date.parse(observedAt) > staleAfterSeconds * 1000);
    add({
      id, plugin_id, name, version, source: 'runtime', server_id: service.serverId ?? null,
      updated_at: observedAt ?? null, status: stale ? 'unknown' : status,
      detail: stale ? 'Нет свежей проверки' : detail,
    });
  }
  for (const server of machines) {
    const protocol = features.protocolService?.(server);
    if (protocol && !represented.has(key(server.id, protocol))) {
      add({ server_id: server.id, plugin_id: protocol, id: 'protocol', name: pluginName(protocol),
        source: 'protocol', status: server.status, updated_at: server.last_seen });
    }
    const counters = new Map<string, number>();
    for (const { plugin_id, name } of PluginRuntime.nodeLabels(server)) {
      if (represented.has(key(server.id, plugin_id))) continue;
      const index = (counters.get(plugin_id) ?? 0) + 1;
      counters.set(plugin_id, index);
      // v5 has no stable instance id. Keep multiple labels such as mail and webmail.
      rows.push({ server_id: server.id, plugin_id, name, id: 'label-' + index,
        source: 'badge', status: 'unknown', updated_at: null });
    }
  }
  return rows.map(item => {
    const server = item.server_id === null ? null : byId.get(item.server_id);
    const agent = server && (server.agent_plugin_id === item.plugin_id || bindings.has(key(server.id, item.plugin_id)));
    const transport = item.server_id === null ? 'panel' : server?.remote_panel_id ? 'partner' :
      agent ? 'agent' : server?.ssh_key || server?.ssh_password ? 'ssh' : null;
    return { ...item, transport, plugin_version: installed.get(item.plugin_id)?.manifest.version ?? null };
  });
}
