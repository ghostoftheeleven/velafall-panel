import type { Router } from 'express';
import type { serviceAgent } from '../services/service-workers.js';
import type { db, getSetting, setSetting, transaction } from '../db/index.js';
import type { PluginPermission } from './official-catalog.js';
import type { ServerRow } from '../db/types.js';
import type { requireAuth } from '../middleware/auth.middleware.js';
import type { asyncHandler, HttpError, parseId } from '../utils/http.js';
import type { shellQuote } from '../utils/net.js';
import type { encryptSecret, decryptSecret } from '../services/secrets.service.js';
import type { SshService, SshCredentials } from '../services/ssh.service.js';
import type { runExclusive } from '../services/provision-queue.js';
import type { EventService } from '../services/event.service.js';
import type { LiveService } from '../services/live.service.js';
import type { MigrationService } from '../services/migration.service.js';
import type { AcmeDnsService } from '../services/acme-dns.service.js';
import type { TelegramService } from '../services/telegram.service.js';
import type { NotificationPayload, NotificationResult } from '../services/notification.service.js';

export interface SubscriptionFormatterInput {
  format: string;
  entries: unknown[];
  dns: string[];
  mtu: number;
  auto: boolean;
  subscriberName: string;
}

export interface SubscriptionFormatterOutput {
  contentType: string;
  ext: string;
  body: string;
  headers?: Record<string, string>;
}

export type SubscriptionFormatterFn = (input: SubscriptionFormatterInput) => SubscriptionFormatterOutput;

/**
 * Protocol Provider SDK v3: провайдер VPN-протокола, который поставляет внешний runtime-плагин.
 * Ядро использует его для делегирования установки протокола и операций с особыми параметрами
 * (например, подбор сайтов маскировки Reality у VLESS).
 */
export interface ProtocolProvider {
  getDeployScript: () => string;
  getDefaultRealityTargets?: () => unknown[];
  testRealityTarget?: (domain: string, port?: number) => Promise<unknown>;
  pickRealityTargets?: (opts?: Record<string, unknown>) => Promise<unknown>;
}

export interface PluginMenuItem {
  id: string;
  label: string;
  icon?: string;
  guestAllowed?: boolean;
  parent?: string;
}

export type DashboardWidgetTone = 'ok' | 'warn' | 'bad' | 'info';

export interface DashboardWidgetOutput {
  value: string;
  detail: string;
  tone: DashboardWidgetTone;
}

export interface DashboardWidgetDefinition {
  id: string;
  title: string;
  load: () => DashboardWidgetOutput | Promise<DashboardWidgetOutput>;
}

export interface DashboardWidgetSummary extends DashboardWidgetOutput {
  plugin_id: string;
  id: string;
  title: string;
}

export interface PluginRuntimeAccess {
  sdk_version?: number;
  permissions?: PluginPermission[];
}

export interface PluginStorageEntry {
  key: string;
  value: string;
  updated_at: string;
}

export interface PluginRuntimeServiceDefinition {
  id: string;
  name: string;
  serverId?: number | null;
  status: 'running' | 'stopped' | 'degraded' | 'unknown';
  version?: string | null;
  detail?: string | null;
  /** UTC timestamp of the last real observation. Omit for a static declaration. */
  observedAt?: string;
  staleAfterSeconds?: number;
}

export interface PluginDeclaredServiceInfo extends PluginRuntimeServiceDefinition {
  plugin_id: string;
}

export interface PluginHealthReport {
  status: 'ok' | 'warn' | 'bad';
  message?: string;
  details?: Record<string, string | number | boolean>;
}

export interface ServiceEndpoint {
  id: string;
  name: string;
  port: number;
  scheme?: 'http' | 'https';
}

export interface LocalEndpoints {
  providers: string[];
  services: (ServiceEndpoint & { pluginId: string; source: 'runtime' | 'docker' })[];
}

export interface PluginServerContext {
  pluginId: string;
  version: string;
  router: Router;
  db: typeof db;
  transaction: typeof transaction;
  getSetting: typeof getSetting;
  setSetting: typeof setSetting;
  requireAuth: typeof requireAuth;
  asyncHandler: typeof asyncHandler;
  HttpError: typeof HttpError;
  parseId: typeof parseId;
  encryptSecret: typeof encryptSecret;
  decryptSecret: typeof decryptSecret;
  agent?: ReturnType<typeof serviceAgent>;
  ssh: {
    executeCommand: typeof SshService.executeCommand;
    sudo: typeof SshService.sudo;
    shellQuote: typeof shellQuote;
    getCredentials: (server: Pick<ServerRow, 'id' | 'host' | 'ssh_port' | 'ssh_user' | 'ssh_password' | 'ssh_key' | 'host_key'>) => SshCredentials;
    runExclusive: typeof runExclusive;
  };
  events: {
    log: typeof EventService.log;
  };
  live: {
    notify: typeof LiveService.notify;
  };
  migration: {
    isBackgroundPaused: typeof MigrationService.isBackgroundPaused;
  };
  helpers: object;
  /** Общий ACME v2 DNS-01/Cloudflare TLS-сервис панели */
  tls: {
    validateCloudflareToken: typeof AcmeDnsService.validateCloudflareToken;
    getPanelCloudflareToken: typeof AcmeDnsService.getPanelCloudflareToken;
    issueDns01Cert: typeof AcmeDnsService.issueDns01Cert;
    checkCertExpiry: typeof AcmeDnsService.checkCertExpiry;
    deployCertToNode: typeof AcmeDnsService.deployCertToNode;
  };
  /** Произвольные уведомления администратору в Telegram; false означает, что Telegram выключен или не настроен */
  telegram: {
    notify: typeof TelegramService.notify;
  };
  /** Единая шина уведомлений (Telegram + webhook + тихие часы + дедупликация) */
  notify: (payload: string | Omit<NotificationPayload, 'source'>) => Promise<NotificationResult>;
  registerSubscriptionFormatter: (format: string, handler: SubscriptionFormatterFn) => void;
  /** Хук перед созданием резервной копии; ошибки хуков логируются и не отменяют backup */
  registerBackupHook: (handler: () => void | Promise<void>) => void;
  /** Декларативные подвкладки рабочей области runtime-плагина */
  registerMenu: (items: PluginMenuItem[]) => void;
  registerDashboardWidget?: (widget: DashboardWidgetDefinition) => void;
  scheduleInterval: (fn: () => void | Promise<void>, ms: number) => void;
  /** Порты ноды, занятые ядром и другими плагинами (сам плагин из списка исключён) */
  getUsedPorts: (server: ServerRow) => Set<number>;
  registerLocalEndpoints: (resolve: (serverId: number) => ServiceEndpoint[]) => void;
  getLocalEndpoints: (serverId: number) => LocalEndpoints;
  /** Действие на ноде перед её удалением из панели с teardown=1 */
  registerNodeTeardown: (handler: (server: ServerRow) => Promise<void>) => void;
  /** Порты, которые плагин занимает/резервирует на указанной ноде */
  registerReservedPorts: (handler: (server: ServerRow) => number[]) => void;
  /** Список нод, мешающих удалить плагин из панели */
  registerUninstallBlocker: (handler: () => { serverId: number; name: string }[]) => void;
  /** Короткие бейджи сервисов плагина для карточки и диалога удаления ноды */
  registerAgentServices: (handler: (serverId: number) => string[]) => void;
  registerNodeBadges: (handler: (server: ServerRow) => string[]) => void;
  /** Protocol Provider SDK v3: зарегистрировать реализацию VPN-протокола (например, vless) */
  registerProtocolProvider: (protocol: string, provider: ProtocolProvider) => void;
  /** Plugin SDK v6: изолированное постоянное KV-хранилище плагина */
  storage: {
    get: (key: string) => string | null;
    set: (key: string, value: string) => void;
    delete: (key: string) => void;
    list: () => PluginStorageEntry[];
  };
  /** Plugin SDK v6: однократные миграции данных в KV-хранилище плагина */
  migrations: {
    run: (version: number, fn: () => void) => boolean;
  };
  /** Plugin SDK v6: сервисы плагина в общем инвентаре панели */
  services: {
    register: (def: PluginRuntimeServiceDefinition) => void;
    unregister: (id: string, serverId?: number | null) => void;
  };
  /** Plugin SDK v6: проверка здоровья плагина */
  health: {
    register: (check: () => PluginHealthReport | Promise<PluginHealthReport>) => void;
  };
  /** Plugin SDK v6: фоновая задача с учётом переноса панели и активности перед снимком */
  tasks: {
    run: <T>(name: string, fn: () => Promise<T>) => Promise<T | null>;
  };
}
