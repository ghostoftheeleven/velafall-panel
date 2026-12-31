import { features } from '../features/index.js';
import { activePlugins, type ActivePlugin } from '../plugins/installed.js';
import { assignServiceWorker, isServiceWorker, serviceInfo, workerManifest, workerPin } from './service-workers.js';
import { db } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import { HttpError } from '../utils/http.js';
import { AgentJobs } from './agent-jobs.js';
import { PluginRuntime } from './plugin-runtime.service.js';
import { isExclusiveBusy } from './provision-queue.js';
import { LiveService } from './live.service.js';
import { compareVersions } from './version.service.js';

function protocolInfo(plugin?: ActivePlugin) {
  const manifest = workerManifest(plugin);
  if (manifest?.kind !== 'runtime') return;
  const protocol = PluginRuntime.agentProtocol(manifest.id, manifest.version);
  if (protocol && features.profiles[manifest.id]?.protocol === protocol) return { protocol, name: String(manifest.name || manifest.id) };
}

function provider(id: string) {
  return protocolInfo(activePlugins(id).get(id));
}

export function workerForProtocol(protocol: string) {
  const installed = activePlugins();
  return Object.keys(features.workers).find(id => protocolInfo(installed.get(id))?.protocol === protocol);
}

export function pluginWorkers(hostId: number, installed = activePlugins()) {
  const linked = db.prepare(`SELECT id,name,protocol,agent_plugin_id,host_id,
    (coalesce(ssh_key,'')<>'' OR coalesce(ssh_password,'')<>'') AS has_ssh FROM server_records WHERE
    (host_id=? OR (host_id IS NULL AND (agent_plugin_id IS NOT NULL OR EXISTS(
      SELECT 1 FROM agent_service_bindings WHERE server_id=server_records.id)))) AND remote_panel_id IS NULL ORDER BY id`)
    .all(hostId);
  const bindings = new Map<string, Map<number, number>>();
  const rows = db.prepare(`SELECT b.plugin_id, b.server_id, b.host_id FROM agent_service_bindings b
    JOIN servers s ON s.id=b.server_id WHERE s.remote_panel_id IS NULL AND (s.host_id=? OR s.host_id IS NULL)`)
    .all(hostId) as unknown as { plugin_id: string; server_id: number; host_id: number }[];
  for (const { plugin_id, server_id, host_id } of rows) {
    const selected = bindings.get(plugin_id) ?? new Map<number, number>();
    selected.set(server_id, host_id);
    bindings.set(plugin_id, selected);
  }
  return Object.keys(features.workers).flatMap(pluginId => {
    const plugin = installed.get(pluginId);
    const pin = plugin ? workerPin(pluginId, plugin) : features.workers[pluginId];
    const availability = (compatible: boolean) => {
      const readiness = compatible ? AgentJobs.workerStatus(hostId, pluginId, pin.sha256) : 'incompatible';
      return { readiness, ready: ['ready', 'download', 'unverified'].includes(readiness) };
    };
    if (isServiceWorker(pluginId)) {
      const service = serviceInfo(plugin);
      const selected = bindings.get(pluginId);
      if (!service && !linked.some(row => selected?.has(Number(row.id)))) return [];
      return [{
        pluginId, ...pin, name: service?.name ?? pluginId, protocol: undefined,
        ...availability(!!service),
        servers: linked.filter(row => row.host_id === hostId || selected?.has(Number(row.id)))
          .map(row => ({ id: row.id, name: row.name, ...(row.has_ssh ? {hasSsh:true} : {}), enabled: row.host_id === hostId && selected?.get(Number(row.id)) === hostId })),
      }];
    }
    const current = protocolInfo(plugin);
    if (!current && !linked.some(row => row.agent_plugin_id === pluginId)) return [];
    return [{
      pluginId, name: current?.name ?? pluginId, protocol: current?.protocol,
      ...availability(!!current),
      ...pin,
      servers: linked.filter(row => row.agent_plugin_id === pluginId || row.protocol === current?.protocol)
        .map(row => ({ id: row.id, name: row.name, ...(row.has_ssh ? {hasSsh:true} : {}), enabled: row.host_id === hostId && row.agent_plugin_id === pluginId })),
    }];
  });
}

export function configureWorker(hostId: number, serverId: number, pluginId: string, enabled: boolean) {
  if (isExclusiveBusy(serverId)) throw new HttpError(409, 'Дождитесь завершения заданий сервера');
  return setWorkerTransport(hostId, serverId, pluginId, enabled);
}

// Conversion already owns the server queue while committing the new link.
export function setWorkerTransport(hostId: number, serverId: number, pluginId: string, enabled: boolean) {
  const server = db.prepare(`SELECT * FROM server_records WHERE id=? AND (host_id=? OR
    (host_id IS NULL AND (agent_plugin_id=? OR EXISTS(SELECT 1 FROM agent_service_bindings
      WHERE server_id=server_records.id AND plugin_id=?)))) AND remote_panel_id IS NULL`)
    .get(serverId, hostId, pluginId, pluginId) as ServerRow | undefined;
  if (!server) throw new HttpError(409, 'Сначала свяжите сервер с агентом');
  if (db.prepare("SELECT 1 FROM agent_jobs WHERE server_id=? AND (state IN ('queued','running') OR (state='unknown' AND expires_at>?))")
    .get(serverId, Date.now())) throw new HttpError(409, 'Дождитесь завершения заданий сервера');
  if (enabled && features.workers[pluginId] && AgentJobs.workerStatus(hostId, pluginId, workerPin(pluginId).sha256) === 'outdated') {
    throw new HttpError(409, 'Сначала обновите локальный исполнитель плагина');
  }
  if (isServiceWorker(pluginId)) {
    if (enabled && !server.host_id && server.agent_plugin_id) {
      throw new HttpError(409, 'Сначала подтвердите привязку профиля к новому агенту');
    }
    assignServiceWorker(hostId, serverId, pluginId, enabled);
    LiveService.notify(['servers']);
    return;
  }
  if (enabled) {
    if (provider(pluginId)?.protocol !== server.protocol || !AgentJobs.supports(hostId, pluginId)) {
      throw new HttpError(409, 'Разрешите плагин на ноде и дождитесь подключения его исполнителя');
    }
    if (db.prepare('SELECT 1 FROM server_records WHERE host_id=? AND agent_plugin_id=? AND id<>?').get(hostId, pluginId, serverId)) {
      throw new HttpError(409, 'Исполнитель уже назначен другому серверу');
    }
  } else if (server.agent_plugin_id !== pluginId || !(server.ssh_key || server.ssh_password)) {
    throw new HttpError(409, 'Для возврата на SSH сначала сохраните данные подключения к серверу');
  }
  db.prepare('UPDATE vpn_nodes SET agent_plugin_id=?,host_id=? WHERE id=?').run(enabled ? pluginId : null, enabled ? hostId : server.host_id ?? null, serverId);
  LiveService.notify(['servers']);
}

export function hasPluginTask(server: ServerRow, pluginId: string): boolean {
  return server.agent_plugin_id === pluginId;
}

function supportsWorkerSha(hostId: number): boolean {
  if (AgentJobs.automatic(hostId)) return true;
  const row = db.prepare("SELECT json_extract(metrics_json,'$.version') AS version FROM hosts WHERE id=? AND revoked_at IS NULL")
    .get(hostId) as { version?: unknown } | undefined;
  return typeof row?.version === 'string' && /^\d+\.\d+\.\d+$/.test(row.version)
    && compareVersions('v' + row.version, 'v1.3.0') >= 0;
}

export async function pluginTask(server: ServerRow, pluginId: string, operation: string,
  payload: Record<string, unknown>, onLog?: (chunk: string) => void) {
  // A stale row may not silently change transport between inspect and apply.
  const current = db.prepare('SELECT agent_plugin_id,host_id FROM server_records WHERE id=?').get(server.id);
  if (!current?.agent_plugin_id && !server.agent_plugin_id) return null;
  const hostId = server.host_id;
  if (!hostId || server.agent_plugin_id !== pluginId || current?.host_id !== hostId) {
    throw new HttpError(409, 'Проверьте привязку исполнителя плагина к ноде');
  }
  const authorized = () => provider(pluginId)?.protocol === server.protocol && !!db.prepare(
    'SELECT 1 FROM server_records WHERE id=? AND host_id=? AND agent_plugin_id=? AND protocol=? AND remote_panel_id IS NULL')
    .get(server.id, hostId, pluginId, server.protocol);
  onLog?.('Выполнение через агент…\n');
  // 1.2 agents reject unknown fields. Preserve their original VPN operations only.
  const automatic = AgentJobs.automatic(hostId);
  const shaCapable = automatic || supportsWorkerSha(hostId);
  if (!shaCapable && (operation === 'update' || payload.mode === 'extraPorts')) {
    throw new HttpError(409, 'Обновите агент один раз в разделе «Управление агентом»');
  }
  const result = await AgentJobs.task(hostId, server.id, pluginId, operation, payload, authorized,
    shaCapable ? workerPin(pluginId).sha256 : undefined);
  if (result.code === 125) {
    throw new HttpError(409, automatic
      ? 'Агент не смог проверить исполнитель. Проверьте доступ к официальному каталогу и версию панели.'
      : 'Исполнитель на ноде устарел или отклонил задание. Обновите исполнитель или включите управление плагинами в разделе «Управление агентом».');
  }
  return result;
}
