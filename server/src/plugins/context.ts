import { features } from '../features/index.js';
import type { PluginInstance, LoadedPluginModule } from './instance.js';
import type { PluginServerContext, PluginRuntimeAccess } from './sdk.js';
import { restrictContext } from './permissions.js';
import { pluginStorage } from './storage.js';
import {
  MAX_PLUGIN_MENU_ITEMS, normalizeDeclaredService, normalizeDashboardWidget,
  normalizePluginMenuItems, normalizeProtocolName, validProtocolProvider,
} from './declarations.js';
import { serviceAgent } from '../services/service-workers.js';
import type express from 'express';
import { db, getSetting, setSetting, transaction } from '../db/index.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, HttpError, parseId } from '../utils/http.js';
import { shellQuote } from '../utils/net.js';
import { encryptSecret, decryptSecret } from '../services/secrets.service.js';
import { SshService } from '../services/ssh.service.js';
import { runExclusive } from '../services/provision-queue.js';
import { EventService } from '../services/event.service.js';
import { LiveService } from '../services/live.service.js';
import { MigrationService } from '../services/migration.service.js';
import { getServerCredentials } from '../services/server-credentials.js';
import { AcmeDnsService } from '../services/acme-dns.service.js';
import { TelegramService } from '../services/telegram.service.js';
import { NotificationService, type NotificationPayload } from '../services/notification.service.js';
import { trackActivity } from '../services/activity.js';

const MAX_DASHBOARD_WIDGETS_PER_PLUGIN = 8;

export async function registerPlugin(
  state: PluginInstance,
  mod: LoadedPluginModule,
  access: PluginRuntimeAccess,
  getUsedPorts: PluginServerContext['getUsedPorts'],
  getLocalEndpoints: PluginServerContext['getLocalEndpoints'],
) {
  const { id: pluginId, version } = state;
  const agent = serviceAgent(pluginId, version);
  const ctx: PluginServerContext = {
    pluginId,
    version,
    router: state.router,
    db,
    transaction,
    getSetting,
    setSetting,
    requireAuth,
    asyncHandler,
    HttpError,
    parseId,
    encryptSecret,
    decryptSecret,
    agent,
    ssh: {
      executeCommand: SshService.executeCommand.bind(SshService),
      sudo: SshService.sudo.bind(SshService),
      shellQuote,
      getCredentials: server => ({
        ...getServerCredentials(server),
        ...(agent.enabled(server) ? { agentOnly: true } : {}),
      }),
      runExclusive,
    },
    events: { log: EventService.log.bind(EventService) },
    live: { notify: LiveService.notify.bind(LiveService) },
    migration: { isBackgroundPaused: MigrationService.isBackgroundPaused.bind(MigrationService) },
    helpers: state.modulePackage?.code.helpers?.() ?? features.helpers?.() ?? {},
    tls: {
      validateCloudflareToken: AcmeDnsService.validateCloudflareToken.bind(AcmeDnsService),
      getPanelCloudflareToken: AcmeDnsService.getPanelCloudflareToken.bind(AcmeDnsService),
      issueDns01Cert: AcmeDnsService.issueDns01Cert.bind(AcmeDnsService),
      checkCertExpiry: AcmeDnsService.checkCertExpiry.bind(AcmeDnsService),
      deployCertToNode: AcmeDnsService.deployCertToNode.bind(AcmeDnsService),
    },
    telegram: {
      notify: TelegramService.notify.bind(TelegramService),
    },
    notify(payload) {
      const normalized: NotificationPayload = typeof payload === 'string'
        ? { message: payload }
        : { ...payload };
      const dedupeKey = normalized.dedupeKey ? `${pluginId}:${normalized.dedupeKey}` : undefined;
      return NotificationService.notify({
        ...normalized,
        source: `plugin:${pluginId}`,
        dedupeKey,
      });
    },
    registerSubscriptionFormatter(format, handler) {
      if (typeof format === 'string' && /^[a-z0-9_-]{1,32}$/i.test(format) && typeof handler === 'function') {
        state.formatters.set(format.toLowerCase(), handler);
      }
    },
    registerBackupHook(handler) {
      if (typeof handler === 'function') state.backupHooks.push(handler);
    },
    registerMenu(items) {
      for (const item of normalizePluginMenuItems(items)) {
        if (state.menu.size < MAX_PLUGIN_MENU_ITEMS || state.menu.has(item.id)) state.menu.set(item.id, item);
      }
    },
    getUsedPorts,
    getLocalEndpoints,
    registerLocalEndpoints(resolve) {
      if (typeof resolve === 'function') state.endpoints.push(resolve);
    },
    registerNodeTeardown: (handler) => {
      if (typeof handler === 'function') state.nodeTeardowns.push(handler);
    },
    registerReservedPorts: (handler) => {
      if (typeof handler === 'function') state.reservedPorts.push(handler);
    },
    registerUninstallBlocker: (handler) => {
      if (typeof handler === 'function') state.uninstallBlockers.push(handler);
    },
    registerAgentServices: (handler) => {
      if (typeof handler === 'function') state.agentServices.push(handler);
    },
    registerNodeBadges: (handler) => {
      if (typeof handler === 'function') state.nodeBadges.push(handler);
    },
    registerProtocolProvider: (protocol, provider) => {
      const key = normalizeProtocolName(protocol);
      if (/^[a-z0-9][a-z0-9._-]{0,31}$/.test(key) && validProtocolProvider(provider)) {
        state.protocolProviders.set(key, provider);
      }
    },
    ...pluginStorage(pluginId),
    services: {
      register(def) {
        const service = normalizeDeclaredService(def);
        if (service) state.declaredServices.set((service.serverId ?? 0) + ':' + service.id, service);
      },
      unregister(id, serverId) {
        if (typeof id === 'string' && (serverId == null || Number.isSafeInteger(serverId) && serverId > 0)) {
          state.declaredServices.delete((serverId ?? 0) + ':' + id);
        }
      },
    },
    health: {
      register(check) {
        if (typeof check === 'function') state.healthChecks.push(check);
      },
    },
    tasks: {
      async run<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
        if (typeof name !== 'string' || !name.trim() || typeof fn !== 'function') {
          throw new Error('Задаче плагина нужны имя и функция');
        }
        if (MigrationService.isBackgroundPaused()) return null;
        return state.hold(() => trackActivity(fn));
      },
    },
    scheduleInterval: state.scheduleInterval.bind(state),
    registerDashboardWidget(rawWidget) {
      const widget = normalizeDashboardWidget(rawWidget);
      if (!widget) return;
      if (!state.dashboardWidgets.has(widget.id) && state.dashboardWidgets.size >= MAX_DASHBOARD_WIDGETS_PER_PLUGIN) return;
      state.dashboardWidgets.set(widget.id, widget);
    },
  };
  restrictContext(ctx, access);

  // Ограничения манифеста проверяются до открытия отдельного хранилища.
  if (state.legacyModule && Object.hasOwn(ctx, 'db') && state.modulePackage?.code.legacyDatabase) {
    ctx.db = state.modulePackage.code.legacyDatabase(ctx.db);
  }
  const store = features.stores?.get(pluginId);
  if (store && Object.hasOwn(ctx, 'db')) {
    const dedicated = store(db);
    state.closeStore = dedicated.close;
    ctx.db = dedicated.db;
    ctx.transaction = dedicated.transaction;
    ctx.asyncHandler = <T extends express.Request = express.Request>(fn: Parameters<typeof asyncHandler<T>>[0]) =>
      asyncHandler<T>((req, res, next) => state.hold(() => fn(req, res, next)));
  }

  const dispose = await mod.register(ctx);
  if (typeof dispose === 'function') state.lifecycleHooks.dispose = dispose;
  if (Number(access.sdk_version) >= 6) {
    for (const name of ['onEnable', 'onDisable', 'onUnload'] as const) {
      const hook = mod[name];
      if (typeof hook === 'function') state.lifecycleHooks[name] = hook.bind(mod);
    }
  }
}
