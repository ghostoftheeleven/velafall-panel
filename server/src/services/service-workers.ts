import { features } from '../features/index.js';
import { activePlugins, type ActivePlugin } from '../plugins/installed.js';
import { db, getSetting } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import { AgentJobs } from './agent-jobs.js';
import { compareVersions } from './plugin-manifest.js';

export const isServiceWorker = (id: string) => Object.hasOwn(features.profiles, id) &&
  features.profiles[id].installer !== 'protocol';

// Legacy manifests use the last published pin available at the time of the
// transition. A new installation always uses the pin in its installed manifest.
export function workerPin(id: string, plugin = activePlugins(id).get(id)) {
  const fallback = features.workers[id];
  const worker = plugin?.repo === 'official' && plugin.manifest.id === id ? plugin.manifest.runtime?.worker : undefined;
  if (!worker) return fallback;
  if (!fallback || worker.abi !== 1 || !/^[0-9a-f]{40}$/.test(worker.commit) || !/^[0-9a-f]{64}$/.test(worker.sha256)) {
    throw new HttpError(409, 'Проверьте версию исполнителя в установленном манифесте');
  }
  return { commit: worker.commit, sha256: worker.sha256 };
}

export function workerManifest(plugin?: ActivePlugin) {
  if (plugin?.repo === 'official' && Object.hasOwn(features.workers, plugin.manifest.id)) return plugin.manifest;
}

export function serviceInfo(plugin?: ActivePlugin) {
  const manifest = workerManifest(plugin);
  if (!manifest) return;
  const { id, version, kind, permissions } = manifest;
  const min = features.profiles[id]?.minimum;
  if (!min || compareVersions(version, min) < 0) return;
  const docker = features.profiles[id].installer === 'docker';
  if (kind !== (docker ? 'docker-service' : 'runtime') ||
      (!docker && (!Array.isArray(permissions) || !permissions.includes('ssh')))) return;
  return { name: String(manifest.name || id), version, protocol: undefined };
}

function serviceProvider(id: string) {
  return serviceInfo(activePlugins(id).get(id));
}

type NodeRef = { id: number; host_id?: number | null };
function binding(serverId: number, pluginId: string) {
  return db.prepare('SELECT host_id FROM agent_service_bindings WHERE server_id=? AND plugin_id=?').get(serverId, pluginId);
}

export function assignServiceWorker(hostId: number, serverId: number, pluginId: string, enabled: boolean) {
  if (enabled) {
    if (!serviceProvider(pluginId) || !AgentJobs.supports(hostId, pluginId)) {
      throw new HttpError(409, 'Обновите плагин в панели и подключите его исполнитель на ноде');
    }
    if (db.prepare('SELECT 1 FROM agent_service_bindings WHERE host_id=? AND plugin_id=? AND server_id<>?').get(hostId, pluginId, serverId)) {
      throw new HttpError(409, 'Исполнитель уже назначен другому серверу');
    }
    db.prepare(`INSERT INTO agent_service_bindings(server_id,plugin_id,host_id) VALUES(?,?,?)
      ON CONFLICT(server_id,plugin_id) DO UPDATE SET host_id=excluded.host_id`).run(serverId, pluginId, hostId);
    db.prepare('UPDATE servers SET host_id=? WHERE id=?').run(hostId, serverId);
  } else {
    if (!binding(serverId, pluginId) || !db.prepare('SELECT 1 FROM servers WHERE id=? AND (ssh_key IS NOT NULL OR ssh_password IS NOT NULL)').get(serverId)) {
      throw new HttpError(409, 'Для возврата на SSH сначала сохраните данные подключения к серверу');
    }
    db.prepare('DELETE FROM agent_service_bindings WHERE server_id=? AND plugin_id=?').run(serverId, pluginId);
  }
}

// Never take the worker id from a runtime request. Pin it to the registered module.
export function serviceAgent(pluginId: string, version?: string) {
  return {
    ...features.sensor?.sdk(pluginId, version),
    enabled: (server: NodeRef) => !!binding(server.id, pluginId),
    panelUrl: (_server: NodeRef) => {
      const url = URL.parse(getSetting('public_url') || '');
      return url?.protocol === 'https:' ? url.origin : null;
    },
    async run(server: NodeRef, operation: string, payload: Record<string, unknown>) {
      const row = binding(server.id, pluginId);
      if (!row) {
        const node = db.prepare('SELECT host_id,ssh_key,ssh_password FROM servers WHERE id=?').get(server.id);
        if (node?.host_id && !node.ssh_key && !node.ssh_password) {
          throw new HttpError(409, 'В разделе «Плагины и задания» назначьте исполнитель этого плагина выбранной ноде');
        }
        return null;
      }
      const hostId = Number(row.host_id);
      const provider = serviceProvider(pluginId);
      if (!provider || (version && version !== provider.version) ||
          (server.host_id !== undefined && server.host_id !== hostId)) {
        throw new HttpError(409, 'Проверьте версию плагина и привязку исполнителя');
      }
      const authorized = () => serviceProvider(pluginId)?.version === provider.version &&
        !!db.prepare(`SELECT 1 FROM agent_service_bindings b JOIN servers s ON s.id=b.server_id AND s.host_id=b.host_id
          JOIN hosts h ON h.id=b.host_id
          WHERE b.server_id=? AND b.plugin_id=? AND b.host_id=? AND s.remote_panel_id IS NULL
          AND h.kind='agent' AND h.revoked_at IS NULL`).get(server.id, pluginId, hostId);
      if (!authorized()) throw new HttpError(409, 'Подтвердите привязку исполнителя к агенту');
      const result = await AgentJobs.task(hostId, server.id, pluginId, operation, payload, authorized, workerPin(pluginId).sha256);
      if (result.code === 125) throw new HttpError(409, AgentJobs.automatic(hostId)
        ? 'Агент не смог проверить исполнитель. Проверьте доступ к официальному каталогу и версию панели.'
        : 'Обновите агент один раз в разделе «Плагины и задания»');
      return result;
    },
  };
}
