import type { ServiceEndpoint, LocalEndpoints } from '../plugins/sdk.js';
import { activePlugins } from '../plugins/installed.js';
import { assignModule, legacyModule, moduleUnavailable, prepareModule, unloadModules } from '../plugins/modules.js';
import { features } from '../features/index.js';
import {
  getClientBundlePath, prepareBundles, pruneOtherVersions, readServerModule, removeBundles, restoreBundles, type SavedBundles,
} from '../plugins/bundles.js';
import { registerPlugin } from '../plugins/context.js';
import { normalizeHealthReport, normalizeProtocolName, validDashboardWidgetOutput, validProtocolProvider } from '../plugins/declarations.js';
import { PluginInstance, isTimeout, PLUGIN_CALL_TIMEOUT_MS, PLUGIN_HEALTH_TIMEOUT_MS, DASHBOARD_WIDGET_TIMEOUT_MS } from '../plugins/instance.js';
export { pluginsDir } from '../plugins/bundles.js';
export { PLUGIN_CALL_TIMEOUT_MS, PLUGIN_HEALTH_TIMEOUT_MS, DASHBOARD_WIDGET_TIMEOUT_MS } from '../plugins/instance.js';
export type * from '../plugins/sdk.js';
import express, { type Router } from 'express';
import { db } from '../db/index.js';
import type { PluginManifest, PluginRuntimeSpec } from '../plugins/official-catalog.js';
import type { ServerRow } from '../db/types.js';
import { HttpError } from '../utils/http.js';
import { EventService } from './event.service.js';
import { runPluginExclusive } from './provision-queue.js';
import type { SubscriptionFormatterFn, ProtocolProvider, PluginMenuItem, DashboardWidgetDefinition, DashboardWidgetSummary, PluginRuntimeAccess, PluginDeclaredServiceInfo, PluginHealthReport } from '../plugins/sdk.js';

const loaded = new Map<string, PluginInstance>();
/** Реестр для изолированных unit-тестов ядра; в работе панели провайдеры приходят из загруженных бандлов */
const testProtocolProviders = new Map<string, ProtocolProvider>();

export interface UsedServerPort {
  port: number;
  protocol: 'tcp' | 'udp';
  owner: string;
}

function dockerPluginPorts(server: ServerRow, excludePluginId?: string): UsedServerPort[] {
  const rows = db.prepare(`
    SELECT spi.plugin_id, spi.published_port, ip.manifest_json
    FROM server_plugin_instances spi JOIN installed_plugins ip ON ip.id = spi.plugin_id
    WHERE spi.server_id = ?
  `).all(server.id) as unknown as { plugin_id: string; published_port: number | null; manifest_json: string }[];
  const ports: UsedServerPort[] = [];
  for (const row of rows) {
    if (row.plugin_id === excludePluginId) continue;
    try {
      const manifest = JSON.parse(row.manifest_json) as {
        kind?: string;
        name?: string;
        docker?: { ports?: { host: number; protocol?: 'tcp' | 'udp' }[] };
      };
      if (manifest.kind !== 'docker-service') continue;
      for (const port of manifest.docker?.ports ?? []) {
        ports.push({
          port: row.published_port ?? port.host,
          protocol: port.protocol ?? 'tcp',
          owner: `плагин «${manifest.name ?? row.plugin_id}»`,
        });
      }
    } catch {
      // Повреждённый manifest_json стороннего сервиса не должен ломать управление нодой
    }
  }
  return ports;
}

/**
 * Общий реестр занятых портов локальной ноды: SSH, VPN, дополнительные UDP-порты,
 * CDN-вход, docker-service-плагины и резервы runtime-плагинов.
 */
export function getUsedPortsForServer(server: ServerRow, excludePluginId?: string): UsedServerPort[] {
  const ports: UsedServerPort[] = [
    { port: server.ssh_port || 22, protocol: 'tcp', owner: 'SSH' },
  ];
  ports.push(...(features.ports?.(server) ?? []));
  ports.push(...dockerPluginPorts(server, excludePluginId));
  for (const port of PluginRuntime.getReservedPorts(server, excludePluginId)) {
    ports.push(
      { port, protocol: 'tcp', owner: 'runtime-плагин' },
      { port, protocol: 'udp', owner: 'runtime-плагин' },
    );
  }
  const seen = new Set<string>();
  return ports.filter((item) => {
    if (!Number.isInteger(item.port) || item.port < 1 || item.port > 65535) return false;
    const key = `${item.port}/${item.protocol}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Runtime-движок загружаемых ESM-плагинов Velafall Panel:
 * - скачивает `server.mjs` и `client.mjs` из официального репозитория в `data/plugins/<id>/<version>/`;
 * - проверяет SHA-256 при скачивании и перед каждым запуском;
 * - горячо монтирует Express-роуты плагина на `/api/p/<pluginId>` без перезапуска панели;
 * - отдаёт `client.mjs` с того же origin (`/plugin-assets/<id>/client.mjs`) для соблюдения CSP.
 */
export class PluginRuntime {
  private static stopping = false;

  static async installBundles(
    pluginId: string,
    version: string,
    runtime: PluginRuntimeSpec,
    persistManifest?: () => void,
    access: PluginRuntimeAccess = {},
    saved?: SavedBundles,
  ): Promise<void> {
    const bundles = await prepareBundles(pluginId, version, runtime, saved);
    let staged: PluginInstance | null = null;
    try {
      bundles.write();
      if (runtime.server_url) {
        staged = await this.stagePlugin(pluginId, version, runtime, access);
        if (!staged) throw new HttpError(500, `Серверный модуль плагина ${pluginId} не найден после установки`);
      }
      bundles.commit(() => {
        staged?.modulePackage?.persist();
        persistManifest?.();
      });
    } catch (err) {
      try { await staged?.unload(); }
      finally { bundles.rollback(); }
      throw err;
    }

    // Смена активной версии и очистка файлов только после записи манифеста.
    if (staged) await this.activatePlugin(pluginId, staged);
    else await this.unloadPlugin(pluginId);
    pruneOtherVersions(pluginId, version);
  }

  static async loadPlugin(pluginId: string, version: string, runtime: PluginRuntimeSpec, access: PluginRuntimeAccess = {}): Promise<void> {
    const staged = await this.stagePlugin(pluginId, version, runtime, access);
    if (!staged) return;
    await this.activatePlugin(pluginId, staged);
  }

  private static async activatePlugin(pluginId: string, state: PluginInstance): Promise<void> {
    const previous = loaded.get(pluginId);
    loaded.set(pluginId, state);
    assignModule(pluginId, state.modulePackage);
    if (previous) await previous.unload();
    await state.lifecycle('onEnable');
  }

  private static async stagePlugin(pluginId: string, version: string, runtime: PluginRuntimeSpec, access: PluginRuntimeAccess = {}): Promise<PluginInstance | null> {
    const mod = await readServerModule(pluginId, version, runtime);
    if (!mod) return null;
    const state = new PluginInstance(pluginId, version, () => this.stopping);
    try {
      const spec = runtime.module ?? legacyModule(pluginId);
      if (spec) {
        if (runtime.module && !['protocols','lifecycle','db','ssh'].every(p => access.permissions?.some(k => k === p))) {
          throw new HttpError(403, 'У модуля нет необходимых разрешений');
        }
        state.modulePackage = await prepareModule(spec);
        state.legacyModule = !runtime.module;
      }
      await registerPlugin(state, mod, access,
        server => new Set(getUsedPortsForServer(server, pluginId).map(item => item.port)),
        serverId => this.localEndpoints(serverId, pluginId));
      return state;
    } catch (err) {
      await state.unload();
      throw err;
    }
  }

  static async unloadPlugin(pluginId: string): Promise<void> {
    const existing = loaded.get(pluginId);
    assignModule(pluginId);
    if (!existing) return;
    loaded.delete(pluginId);
    await existing.unload();
  }

  /** Only local TCP ports. Plugins cannot suggest an arbitrary upstream host, path or credentials. */
  static localEndpoints(serverId: number, exclude: string): LocalEndpoints {
    const providers = new Set<string>();
    const services: LocalEndpoints['services'] = [];
    if (!Number.isSafeInteger(serverId) || !db.prepare('SELECT 1 FROM servers WHERE id=? AND remote_panel_id IS NULL').get(serverId)) {
      return { providers: [], services: [] };
    }
    const add = (pluginId: string, source: 'runtime' | 'docker', endpoint: ServiceEndpoint) => {
      if (!endpoint || typeof endpoint.id !== 'string' || !/^[a-z0-9._-]{1,64}$/.test(endpoint.id) ||
        typeof endpoint.name !== 'string' || !endpoint.name.trim() || !Number.isInteger(endpoint.port) ||
        endpoint.port < 1 || endpoint.port > 65535) return;
      services.push({ pluginId, source, id: endpoint.id, name: endpoint.name.trim().slice(0, 80),
        port: endpoint.port, scheme: endpoint.scheme === 'https' ? 'https' : 'http' });
    };
    const installed = activePlugins();
    const instances = db.prepare('SELECT plugin_id,published_port,status FROM server_plugin_instances WHERE server_id=?').all(serverId);
    for (const row of instances) {
      const id = String(row.plugin_id);
      const record = installed.get(id);
      if (id === exclude || record?.repo !== 'official' || record.manifest.kind !== 'docker-service') continue;
      const ports = record.manifest.docker?.ports;
      if (ports?.length !== 1 || ports[0].protocol === 'udp') continue;
      providers.add(id);
      if (row.status === 'error' && !row.published_port) continue;
      add(id, 'docker', { id, name: record.manifest.name, port: Number(row.published_port ?? ports[0].host) });
    }
    for (const [id, plugin] of loaded) {
      if (id === exclude || !plugin.endpoints.length) continue;
      providers.add(id);
      for (const resolve of plugin.endpoints) {
        try {
          const result = resolve(serverId);
          if (Array.isArray(result)) for (const item of result.slice(0, 16)) add(id, 'runtime', item);
        } catch { console.warn('[PLUGIN] Не удалось получить локальные порты', id); }
      }
    }
    return { providers: [...providers], services };
  }

  /** Plugin SDK v6: сервисы, зарегистрированные загруженными runtime-плагинами */
  static getDeclaredServices(): PluginDeclaredServiceInfo[] {
    const result: PluginDeclaredServiceInfo[] = [];
    for (const [pluginId, state] of loaded.entries()) {
      for (const service of state.declaredServices.values()) {
        result.push({ plugin_id: pluginId, ...service });
      }
    }
    return result;
  }

  /** Plugin SDK v6: выполняет зарегистрированную проверку здоровья плагина, изолируя её ошибку */
  static async checkPluginHealth(pluginId: string, timeoutMs = PLUGIN_HEALTH_TIMEOUT_MS): Promise<PluginHealthReport> {
    const state = loaded.get(pluginId);
    const check = state?.healthChecks.at(-1);
    if (!state || !check) {
      throw new HttpError(404, 'Плагин не загружен или не зарегистрировал проверку здоровья');
    }
    try {
      const report = normalizeHealthReport(await state.call(check, timeoutMs));
      if (report) return report;
      console.error(`[PLUGIN:${pluginId}] Проверка здоровья вернула некорректный ответ`);
      return { status: 'bad', message: 'Проверка здоровья плагина вернула некорректный ответ' };
    } catch (err) {
      if (isTimeout(err)) {
        console.error(`[PLUGIN:${pluginId}] Проверка здоровья не завершилась за ${timeoutMs} мс`);
        return { status: 'bad', message: `Проверка здоровья не завершилась за ${Math.round(timeoutMs / 1000)} с` };
      }
      const message = err instanceof Error ? err.message : 'неизвестная ошибка';
      console.error(`[PLUGIN:${pluginId}] Ошибка проверки здоровья:`, err);
      return { status: 'bad', message: `Ошибка проверки здоровья: ${message}` };
    }
  }

  /** Все зарегистрированные teardown-действия плагинов для локальной ноды; выполняются последовательно */
  static async runNodeTeardowns(server: ServerRow): Promise<void> {
    let firstError: unknown;
    let failed = false;
    for (const state of loaded.values()) {
      await state.runHooks(state.nodeTeardowns, async handler => {
        try {
          await handler(server);
        } catch (err) {
          if (!failed) firstError = err;
          failed = true;
        }
      });
    }
    if (failed) throw firstError;
  }

  /** Порты, зарезервированные runtime-плагинами на ноде (кроме excludePluginId) */
  static getReservedPorts(server: ServerRow, excludePluginId?: string): number[] {
    const result = new Set<number>();
    for (const [pluginId, state] of loaded.entries()) {
      if (pluginId === excludePluginId) continue;
      for (const handler of state.reservedPorts) {
        try {
          for (const port of handler(server) ?? []) {
            if (Number.isInteger(port) && port >= 1 && port <= 65535) result.add(port);
          }
        } catch (err) {
          console.error(`[PLUGIN:${pluginId}] Ошибка получения зарезервированных портов:`, err);
        }
      }
    }
    return [...result];
  }

  /** Ноды, которые загруженный плагин считает препятствием к своему удалению */
  static getUninstallBlockers(pluginId: string): { serverId: number; name: string }[] {
    const state = loaded.get(pluginId);
    if (!state) return [];
    const result: { serverId: number; name: string }[] = [];
    for (const handler of state.uninstallBlockers) {
      try {
        for (const item of handler() ?? []) {
          if (Number.isInteger(item?.serverId) && typeof item?.name === 'string' && item.name) {
            result.push({ serverId: item.serverId, name: item.name });
          }
        }
      } catch (err) {
        console.error(`[PLUGIN:${pluginId}] Ошибка проверки удаления:`, err);
      }
    }
    return result;
  }

  /** Объявленные установленной версией плагина цели для управления. */
  static agentTargets(id: string, version: string, server: ServerRow): string[] {
    const state = loaded.get(id);
    if (!state || state.version !== version) return [];
    // Совместимость с закреплёнными провайдерами SDK v3, до registerAgentServices.
    if (!state.agentServices.length && state.protocolProviders.has(server.protocol) && server.deployed_port != null) {
      return [server.container_name];
    }
    const names = new Set<string>();
    for (const resolve of state.agentServices) {
      try {
        const targets = resolve(server.id);
        if (Array.isArray(targets)) for (const target of targets.slice(0, 16)) {
          if (typeof target === 'string') names.add(target);
        }
      } catch { /* Отказ одного плагина не должен блокировать остальные. */ }
    }
    return [...names];
  }

  static forgetNode(serverId: number) {
    for (const instance of loaded.values()) {
      for (const [key, service] of instance.declaredServices) {
        if (service.serverId === serverId) instance.declaredServices.delete(key);
      }
    }
  }

  /** Короткие бейджи сервисов плагинов на конкретной ноде */
  static getNodeBadges(server: ServerRow): string[] {
    return [...new Set(this.nodeLabels(server).map(item => item.name))].slice(0, 8);
  }

  // The registration, not the presentation text, identifies the owning plugin.
  static nodeLabels(server: ServerRow) {
    const result: { plugin_id: string; name: string }[] = [];
    for (const [pluginId, state] of loaded.entries()) {
      const seen = new Set<string>();
      for (const handler of state.nodeBadges) {
        try {
          for (const badge of handler(server) ?? []) {
            if (typeof badge !== 'string') continue;
            const clean = badge.trim().slice(0, 48);
            if (!clean || seen.has(clean)) continue;
            seen.add(clean);
            result.push({ plugin_id: pluginId, name: clean });
            if (seen.size >= 16) break;
          }
        } catch (err) {
          console.error(`[PLUGIN:${pluginId}] Ошибка получения бейджей ноды:`, err);
        }
      }
    }
    return result;
  }

  /** Backup hooks всех загруженных runtime-плагинов: выполняются последовательно, ошибка одного не отменяет резервную копию */
  static async runBackupHooks(timeoutMs = PLUGIN_CALL_TIMEOUT_MS): Promise<void> {
    for (const [pluginId, state] of loaded.entries()) {
      await state.runHooks(state.backupHooks, async handler => {
        try {
          // Зависший хук не должен останавливать создание резервной копии: код плагина продолжится в фоне.
          await state.call(handler, timeoutMs);
        } catch (err) {
          const timedOut = isTimeout(err);
          const message = timedOut
            ? `не завершился за ${Math.round(timeoutMs / 1000)} с и пропущен`
            : err instanceof Error ? err.message : 'неизвестная ошибка';
          console.error(`[PLUGIN:${pluginId}] Ошибка backup hook${timedOut ? ' (таймаут)' : ''}:`, err);
          try {
            EventService.log('warning', 'plugin.backup_hook.failed', `Хук резервного копирования плагина «${pluginId}» ${timedOut ? message : `завершился ошибкой: ${message}`}`);
          } catch {
            // журнал событий не должен мешать резервному копированию
          }
        }
      });
    }
  }

  /** Декларативное меню, зарегистрированное runtime-плагином */
  static getPluginMenu(pluginId: string): PluginMenuItem[] {
    const state = loaded.get(pluginId);
    if (!state) return [];
    // Корень можно объявить после дочернего маршрута, в том числе в другом registerMenu.
    // При цикле, втором уровне или неизвестном родителе оставляем страницу самостоятельной.
    return [...state.menu.values()].map(({ parent, ...item }) => {
      const root = parent && state.menu.get(parent);
      return root && !root.parent ? { ...item, parent: root.id } : item;
    });
  }

  static async getDashboardWidgets(timeoutMs = DASHBOARD_WIDGET_TIMEOUT_MS): Promise<DashboardWidgetSummary[]> {
    const entries: { state: PluginInstance; widget: DashboardWidgetDefinition }[] = [];
    for (const state of loaded.values()) {
      for (const widget of state.dashboardWidgets.values()) entries.push({ state, widget });
    }
    const results = await Promise.all(entries.map(async ({ state, widget }) => {
      const pluginId = state.id;
      try {
        const raw = await state.call(() => widget.load(), timeoutMs);
        const output = validDashboardWidgetOutput(raw);
        if (!output) {
          console.error(`[PLUGIN:${pluginId}] Виджет ${widget.id} вернул некорректную сводку`);
          return null;
        }
        return {
          plugin_id: pluginId,
          id: widget.id,
          title: widget.title,
          ...output,
        };
      } catch (err) {
        console.error(`[PLUGIN:${pluginId}] Ошибка виджета ${widget.id}:`, err);
        return null;
      }
    }));
    return results.filter((item): item is DashboardWidgetSummary => item !== null);
  }

  static async removeBundles(pluginId: string): Promise<void> {
    await this.unloadPlugin(pluginId);
    removeBundles(pluginId);
  }

  static async loadAllInstalled(): Promise<void> {
    const ids = db.prepare('SELECT id FROM installed_plugins WHERE enabled = 1 ORDER BY rowid').all() as { id: string }[];
    const current = db.prepare('SELECT version, manifest_json FROM installed_plugins WHERE id = ? AND enabled = 1');
    for (const { id } of ids) {
      if (this.stopping) return;
      try {
        await runPluginExclusive(id, async () => {
          // Пока запускался соседний модуль, администратор мог сменить версию или удалить плагин.
          if (this.stopping) return;
          const row = current.get(id) as { version: string; manifest_json: string } | undefined;
          if (!row || moduleUnavailable(id) || loaded.get(id)?.version === row.version) return;
          const manifest = JSON.parse(row.manifest_json) as Partial<PluginManifest>;
          if (!manifest.runtime?.server_url || !manifest.runtime.server_sha256) return;
          // При переносе локальные файлы восстанавливаются из БД до обращения в сеть.
          const access = { sdk_version: manifest.sdk_version, permissions: manifest.permissions };
          if (restoreBundles(id, row.version, manifest.runtime)) {
            await this.loadPlugin(id, row.version, manifest.runtime, access);
          } else {
            await this.installBundles(id, row.version, manifest.runtime, undefined, access);
          }
        });
      } catch (err) {
        console.error(`[PLUGIN:${id}] Не удалось загрузить runtime-модуль:`, err);
      }
    }
  }

  static stopScheduling(): void {
    this.stopping = true;
    for (const state of loaded.values()) state.stopScheduling();
  }

  static async shutdown(): Promise<void> {
    const instances = [...loaded.values()];
    loaded.clear();
    unloadModules();
    // Зависший dispose одного модуля не мешает остальным освободить свои ресурсы.
    await Promise.all(instances.map(state => state.unload(true)));
    await PluginInstance.waitForRetired();
  }

  static hasLoadedServer(pluginId: string): boolean {
    return loaded.has(pluginId);
  }

  /** Protocol Provider SDK v3: провайдер протокола из загруженного runtime-плагина (или тестовый заменитель) */
  static agentProtocol(id: string, version: string): string | undefined {
    const state = loaded.get(id);
    if (!state || state.version !== version) return;
    return state.protocolProviders.keys().next().value;
  }

  static getProtocolProvider(protocol: string): ProtocolProvider | null {
    const key = normalizeProtocolName(protocol);
    if (!key) return null;
    const testProvider = testProtocolProviders.get(key);
    if (testProvider) return testProvider;
    for (const state of loaded.values()) {
      const provider = state.protocolProviders.get(key);
      if (provider) return provider;
    }
    return null;
  }

  static hasProtocolProvider(protocol: string): boolean {
    return this.getProtocolProvider(protocol) !== null;
  }

  /** Чистая регистрация провайдера в unit-тестах без сетевой загрузки бандла; null снимает заменитель */
  static registerTestProtocolProvider(protocol: string, provider: ProtocolProvider | null): void {
    const key = normalizeProtocolName(protocol);
    if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(key)) return;
    if (validProtocolProvider(provider)) testProtocolProviders.set(key, provider);
    else testProtocolProviders.delete(key);
  }

  static getSubscriptionFormatter(format: string): SubscriptionFormatterFn | null {
    const key = format.toLowerCase();
    for (const state of loaded.values()) {
      const fn = state.formatters.get(key);
      if (fn) return fn;
    }
    return null;
  }

  static getClientBundlePath = getClientBundlePath;

  /** Express-маршрутизатор для `/api/p/:pluginId/...`, горячо подхватывает загруженные плагины */
  static router(): Router {
    const root = express.Router();
    root.use('/:pluginId', (req, res, next) => {
      const state = loaded.get(req.params.pluginId);
      if (!state) return next();
      const release = state.begin();
      res.once('finish', release);
      res.once('close', release);
      return state.router(req, res, (err?: unknown) => {
        release();
        next(err);
      });
    });
    return root;
  }
}
