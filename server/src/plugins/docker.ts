import { activePlugin } from './installed.js';
import { db } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import { OFFICIAL_REPO_ID, type DockerInputSpec, type DockerServiceSpec } from './official-catalog.js';
import { HttpError } from '../utils/http.js';
import { shellQuote } from '../utils/net.js';
import { serviceAgent, serviceInfo } from '../services/service-workers.js';
import { removeDockerService, replaceDockerService } from '../services/plugin-docker-ssh.js';
import { SshService } from '../services/ssh.service.js';
import { ProvisionService, runExclusive } from '../services/provision.service.js';
import { EventService } from '../services/event.service.js';
import { getUsedPortsForServer } from '../services/plugin-runtime.service.js';
import { readCatalog, getCatalogEntry, catalogItem, type CatalogEntry } from './catalog.js';
import { runPluginExclusive } from '../services/provision-queue.js';
import { renderTemplate, normalizeDockerInputValues, resolveEnv, readInstanceConfig, writeInstanceConfig, type StoredInstanceConfig } from './docker-config.js';
import { containerNameFor, BUNDLED_PLUGIN_SCRIPTS, pluginHostDir, dockerScript, dockerCommand } from './docker-command.js';

export interface ServerPluginInstanceRow {
  published_port: number | null;
  server_id: number;
  plugin_id: string;
  container_name: string;
  config_json: string;
  status: string;
  last_error: string | null;
  installed_at: string;
  updated_at: string;
}

export interface ServerPluginInstanceInfo {
  published_port?: number;
  plugin_id: string;
  name: string;
  short_description: string;
  version: string;
  container_name: string;
  status: 'not_installed' | 'running' | 'stopped' | 'missing' | 'error';
  last_error: string | null;
  outputs: { label: string; value: string }[];
}

/**
 * Проверяет объявленные docker-плагином порты по общему реестру занятых портов ноды.
 * Реестр включает SSH, VPN, запасные порты, CDN, другие docker-плагины и порты,
 * зарезервированные загруженными runtime-плагинами.
 */
function assertPluginPortsFree(
  server: ServerRow,
  spec: DockerServiceSpec,
  pluginId: string,
): void {
  const declared = spec.ports ?? [];
  if (declared.length === 0) return;

  const taken = new Map<string, string>();
  for (const used of getUsedPortsForServer(server, pluginId)) {
    const key = `${used.port}/${used.protocol}`;
    if (!taken.has(key)) taken.set(key, used.owner);
  }

  for (const p of declared) {
    const proto = p.protocol ?? 'tcp';
    const occupant = taken.get(`${p.host}/${proto}`);
    if (occupant) {
      throw new HttpError(409, `Порт ${p.host}/${proto} на ноде уже занят: ${occupant}`);
    }
  }
}

// Старые записи миграции v26 содержат {}. Заполняем их один раз, при первом обращении к ноде.
function installedDocker(entry: CatalogEntry) {
  const { manifest, pinned, installed } = entry;
  if (pinned?.id && pinned.docker) return pinned.docker;
  if (installed?.manifest_json.trim() === '{}') {
    db.prepare('UPDATE installed_plugins SET manifest_json = ? WHERE id = ?').run(JSON.stringify(manifest), manifest.id);
    entry.pinned = manifest;
  }
  return manifest.docker;
}

function dockerPlugin(id: string) {
  const entry = getCatalogEntry(id);
  const { installed, manifest } = entry;
  if (!installed?.enabled) throw new HttpError(400, 'Сначала установите плагин в каталоге панели');
  if (manifest.kind !== 'docker-service' || !manifest.docker) {
    throw new HttpError(400, 'Этот плагин управляется встроенным модулем панели');
  }
  return { entry, plugin: catalogItem(entry), docker: manifest.docker, installed };
}

function localServer(serverId: number, remoteError = 'Это нода партнёра') {
  const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId) as ServerRow | undefined;
  if (!server) throw new HttpError(404, 'Сервер не найден');
  if (server.remote_panel_id) throw new HttpError(400, remoteError);
  return server;
}

export function listServerPlugins(serverId: number): ServerPluginInstanceInfo[] {
  const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId) as ServerRow | undefined;
  if (!server || server.remote_panel_id) return [];

  const { entries } = readCatalog();
  const instances = db.prepare('SELECT * FROM server_plugin_instances WHERE server_id = ?').all(serverId) as unknown as ServerPluginInstanceRow[];
  const instMap = new Map(instances.map((i) => [i.plugin_id, i]));

  const result: ServerPluginInstanceInfo[] = [];
  for (const entry of entries.values()) {
    const { manifest: plugin, installed } = entry;
    if (!installed?.enabled || plugin.kind !== 'docker-service' || !plugin.docker) continue;
    const row = instMap.get(plugin.id);
    const spec = installedDocker(entry) ?? plugin.docker;
    const primaryPort = String(row?.published_port ?? spec.ports?.[0]?.host ?? '');
    const env = row ? readInstanceConfig(row.config_json).env : {};
    const outputs = row
      ? (spec.output ?? []).map((o) => ({
          label: o.label,
          value: renderTemplate(o.value, { host: server.host, port: primaryPort, env }),
        }))
      : [];
    const st = row?.status;
    const status: ServerPluginInstanceInfo['status'] =
      st === 'running' || st === 'stopped' || st === 'missing' || st === 'error'
        ? st
        : row
          ? 'running'
          : 'not_installed';

    result.push({
      plugin_id: plugin.id,
      ...(serviceInfo(activePlugin(installed, entry.pinned)) ? { published_port: Number(primaryPort) } : {}),
      name: plugin.name,
      short_description: plugin.short_description,
      version: installed.version,
      container_name: row?.container_name ?? containerNameFor(plugin.id),
      status,
      last_error: row?.last_error ?? null,
      outputs,
    });
  }
  return result;
}

export async function installOnServer(serverId: number, pluginId: string, rawInputs?: unknown): Promise<ServerPluginInstanceInfo> {
  return runPluginExclusive(pluginId, () => installOnServerInternal(serverId, pluginId, rawInputs, false));
}

async function installOnServerInternal(serverId: number, pluginId: string, rawInputs: unknown, pullFirst: boolean): Promise<ServerPluginInstanceInfo> {
  const server = localServer(serverId, 'Нельзя устанавливать плагины на ноду партнёра');

  const { entry, plugin, docker, installed } = dockerPlugin(pluginId);
  const isOfficialPlugin = plugin.repo_id === OFFICIAL_REPO_ID;
  const container = containerNameFor(plugin.id);
  const existingRow = db
    .prepare('SELECT config_json FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?')
    .get(serverId, plugin.id) as { config_json: string } | undefined;
  if (pullFirst && !existingRow) throw new HttpError(400, 'Плагин не установлен на этой ноде');
  let spec = installedDocker(entry) ?? docker;
  const previousConfig = existingRow ? readInstanceConfig(existingRow.config_json) : undefined;
  const configurable = isOfficialPlugin && !!serviceInfo(activePlugin(installed, entry.pinned));
  const inputSpec: DockerInputSpec[] | undefined = configurable
    ? [{ key: 'HOST_PORT', label: 'Порт на сервере', type: 'number', required: true,
         min: 1024, max: 65535, default: String(spec.ports?.[0]?.host) }] : spec.inputs;
  const inputs = normalizeDockerInputValues(inputSpec, rawInputs, previousConfig?.inputs);
  const publishedPort = configurable ? Number(inputs.HOST_PORT) : null;
  if (publishedPort !== null) {
    if (!Number.isInteger(publishedPort) || spec.ports?.length !== 1) throw new HttpError(400, 'Проверьте порт сервиса');
    spec = { ...spec, ports: [{ ...spec.ports[0], host: publishedPort }] };
  }
  const primaryPort = String(spec.ports?.[0]?.host ?? '');
  const env = resolveEnv(spec.env, server.host, primaryPort, previousConfig?.env, inputs);
  const instanceConfig: StoredInstanceConfig = { env, inputs };
  const { runArgs, hostDir } = dockerCommand(plugin, spec, env);
  const scriptContent = await dockerScript(plugin, spec);

  const credentials = ProvisionService.getCredentials(server);
  const sudo = SshService.sudo(credentials);

  await runExclusive(serverId, async () => {
    assertPluginPortsFree(server, spec, plugin.id);
    const agentResult = await serviceAgent(pluginId).run(server,
      pullFirst ? 'update' : existingRow ? 'apply' : 'install', { image: spec.image, port: publishedPort });
    if (!agentResult && pullFirst) {
      const pull = await SshService.executeCommand(credentials, `${sudo}docker pull ${shellQuote(spec.image)}`, { timeoutMs: 300_000 });
      if (pull.code !== 0) {
        const errText = pull.stderr.trim() || `код ${pull.code}`;
        throw new HttpError(502, `Не удалось обновить образ «${spec.image}»: ${errText}`);
      }
    }
    const res = agentResult ?? await SshService.executeCommand(credentials,
      replaceDockerService(sudo, container, plugin.id, runArgs, scriptContent !== null ? hostDir : null),
      { input: scriptContent ?? undefined, timeoutMs: 180_000 });
    if (res.code !== 0) {
      const errText = agentResult ? `Исполнитель Docker завершился с кодом ${res.code}`
        : res.code === 42 ? 'Не удалось восстановить прежнее состояние. Проверьте контейнер на сервере.'
        : res.stderr.trim() || `код ${res.code}`;
      db.prepare(`
        INSERT INTO server_plugin_instances (server_id, plugin_id, container_name, config_json, status, last_error, updated_at)
        VALUES (?, ?, ?, ?, 'error', ?, datetime('now'))
        ON CONFLICT(server_id, plugin_id) DO UPDATE SET status = 'error', last_error = excluded.last_error, updated_at = excluded.updated_at
      `).run(serverId, plugin.id, container, writeInstanceConfig(instanceConfig), errText);
      throw new HttpError(502, `Не удалось запустить «${plugin.name}»: ${errText}`);
    }

    const warning = res.stdout.trim().split('\n').includes('cleanup-pending')
      ? 'Сервис запущен, но не удалось удалить предыдущий контейнер или его файлы. Проверьте сервер.'
      : null;
    db.prepare(`
      INSERT INTO server_plugin_instances (server_id, plugin_id, container_name, config_json, published_port, status, last_error, updated_at)
      VALUES (?, ?, ?, ?, ?, 'running', ?, datetime('now'))
      ON CONFLICT(server_id, plugin_id) DO UPDATE SET
        container_name = excluded.container_name,
        config_json = excluded.config_json,
        published_port = excluded.published_port,
        status = 'running',
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `).run(serverId, plugin.id, container, writeInstanceConfig(instanceConfig), publishedPort, warning);
    if (warning) EventService.log('warning', 'server.plugin.cleanup', `${plugin.name}: ${warning}`, { kind: 'server', id: serverId });
  });

  EventService.log(
    'info',
    pullFirst ? 'server.plugin.updated' : 'server.plugin.installed',
    pullFirst ? `На ноде «${server.name}» обновлён плагин «${plugin.name}»` : `На ноду «${server.name}» установлен плагин «${plugin.name}»`,
    { kind: 'server', id: serverId },
    { service: plugin.id, port: publishedPort ?? (spec.ports?.length === 1 ? Number(spec.ports[0].host) || null : null) },
  );
  return listServerPlugins(serverId).find((p) => p.plugin_id === plugin.id)!;
}

function dockerInstanceContext(serverId: number, pluginId: string) {
  const server = localServer(serverId);
  const { entry, plugin } = dockerPlugin(pluginId);
  const row = db.prepare('SELECT * FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?').get(serverId, pluginId) as ServerPluginInstanceRow | undefined;
  if (!row) throw new HttpError(400, 'Плагин не установлен на этой ноде');
  installedDocker(entry);
  return { server, plugin, row };
}

export async function restartOnServer(serverId: number, pluginId: string): Promise<ServerPluginInstanceInfo> {
  return runPluginExclusive(pluginId, async () => {
    const { server, plugin, row } = dockerInstanceContext(serverId, pluginId);
    const credentials = ProvisionService.getCredentials(server);
    const sudo = SshService.sudo(credentials);

    await runExclusive(serverId, async () => {
      const agentResult = await serviceAgent(pluginId).run(server, 'apply', { restart: true });
      const res = agentResult ?? await SshService.executeCommand(credentials, `${sudo}docker restart ${shellQuote(row.container_name)}`, { timeoutMs: 60_000 });
      if (res.code !== 0) {
        const errText = agentResult ? `Исполнитель Docker завершился с кодом ${res.code}` : res.stderr.trim() || `код ${res.code}`;
        db.prepare("UPDATE server_plugin_instances SET status = 'error', last_error = ?, updated_at = datetime('now') WHERE server_id = ? AND plugin_id = ?").run(errText, serverId, pluginId);
        throw new HttpError(502, `Не удалось перезапустить «${plugin.name}»: ${errText}`);
      }
      db.prepare("UPDATE server_plugin_instances SET status = 'running', last_error = NULL, updated_at = datetime('now') WHERE server_id = ? AND plugin_id = ?").run(serverId, pluginId);
    });

    EventService.log('info', 'server.plugin.restarted', `На ноде «${server.name}» перезапущен плагин «${plugin.name}»`, { kind: 'server', id: serverId }, { service: plugin.id });
    return listServerPlugins(serverId).find((p) => p.plugin_id === plugin.id)!;
  });
}

/** docker pull + переустановка контейнера с сохранением {{secret:N}} и inputs из config_json */
export async function updateOnServer(serverId: number, pluginId: string): Promise<ServerPluginInstanceInfo> {
  return runPluginExclusive(pluginId, () => installOnServerInternal(serverId, pluginId, undefined, true));
}

export async function logsOnServer(serverId: number, pluginId: string, tail = 100): Promise<{ logs: string }> {
  const { server, row } = dockerInstanceContext(serverId, pluginId);
  const safeTail = Math.min(500, Math.max(1, Number.isFinite(tail) ? Math.trunc(tail) : 100));
  const credentials = ProvisionService.getCredentials(server);
  const sudo = SshService.sudo(credentials);
  const res = await runExclusive(serverId, async () =>
    await serviceAgent(pluginId).run(server, 'inspect', { tail: safeTail }) ?? SshService.executeCommand(
    credentials,
    `${sudo}docker logs --tail ${safeTail} ${shellQuote(row.container_name)} 2>&1`,
    { timeoutMs: 30_000 },
  ));
  if (res.code !== 0) {
    const detail = `${res.stdout}\n${res.stderr}`.trim() || `код ${res.code}`;
    throw new HttpError(502, `Не удалось получить логи плагина: ${detail}`);
  }
  return { logs: res.stdout };
}

export async function checkOnServer(serverId: number, pluginId: string): Promise<ServerPluginInstanceInfo> {
  const server = localServer(serverId);

  const container = containerNameFor(pluginId);
  const credentials = ProvisionService.getCredentials(server);
  const sudo = SshService.sudo(credentials);

  await runExclusive(serverId, async () => {
    const agentResult = await serviceAgent(pluginId).run(server, 'inspect', {});
    if (agentResult?.code) throw new HttpError(502, 'Агент не смог проверить контейнер');
    const res = agentResult ?? await SshService.executeCommand(
      credentials,
      `${sudo}docker inspect -f '{{.State.Status}}' ${shellQuote(container)} 2>/dev/null || echo missing`,
      { timeoutMs: 20_000 },
    );
    const out = res.stdout.trim();
    const status = out === 'running' ? 'running' : out === 'missing' || !out ? 'missing' : 'stopped';
    db.prepare(`
      UPDATE server_plugin_instances SET status = ?, last_error = NULL, updated_at = datetime('now')
      WHERE server_id = ? AND plugin_id = ?
    `).run(status, serverId, pluginId);
  });

  const item = listServerPlugins(serverId).find((p) => p.plugin_id === pluginId);
  if (!item) throw new HttpError(404, 'Плагин не найден');
  return item;
}

export async function removeFromServer(serverId: number, pluginId: string): Promise<void> {
  return runPluginExclusive(pluginId, async () => {
    const server = localServer(serverId);

    const container = containerNameFor(pluginId);
    const bundled = BUNDLED_PLUGIN_SCRIPTS[pluginId];
    const entry = readCatalog(pluginId).entries.get(pluginId);
    const installedSpec = entry && installedDocker(entry);
    const hostDir = bundled?.hostDir ?? (installedSpec?.script_url ? pluginHostDir(pluginId) : null);
    const credentials = ProvisionService.getCredentials(server);
    const sudo = SshService.sudo(credentials);

    await runExclusive(serverId, async () => {
      const result = await serviceAgent(pluginId).run(server, 'remove', {}) ??
        await SshService.executeCommand(credentials, removeDockerService(sudo, container, pluginId, hostDir), { timeoutMs: 30_000 });
      if (result.code !== 0) throw new HttpError(502, 'Не удалось удалить сервис. Проверьте Docker и файлы на сервере.');
      db.prepare('DELETE FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?').run(serverId, pluginId);
    });

    EventService.log('info', 'server.plugin.removed', `С ноды «${server.name}» удалён плагин «${pluginId}»`, { kind: 'server', id: serverId }, { service:pluginId });
  });
}
