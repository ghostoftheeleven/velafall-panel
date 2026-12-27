import { serviceAgent } from './service-workers.js';
import { openSirenaStore } from './sirena-store.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express, { type Router } from 'express';
import { dataDir } from '../config.js';
import { db, getSetting, setSetting, transaction } from '../db/index.js';
import { PLUGIN_PERMISSIONS, type PluginManifest, type PluginPermission, type PluginRuntimeSpec } from '../plugins/official-catalog.js';
import type { ServerRow } from '../db/types.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { asyncHandler, HttpError, parseId, readBodyLimited } from '../utils/http.js';
import { outboundFetch } from '../utils/outbound-fetch.js';
import { shellQuote } from '../utils/net.js';
import { encryptSecret, decryptSecret } from './secrets.service.js';
import { SshService, type SshCredentials } from './ssh.service.js';
import { runExclusive } from './provision-queue.js';
import { EventService } from './event.service.js';
import { LiveService } from './live.service.js';
import { MigrationService } from './migration.service.js';
import { compatibilityHelpers, extensionPorts } from '../extensions/vpn/compatibility.js';
import { AcmeDnsService } from './acme-dns.service.js';
import { TelegramService } from './telegram.service.js';
import { NotificationService, type NotificationPayload, type NotificationResult } from './notification.service.js';
import { trackActivity } from './activity.js';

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

const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export const pluginsDir = path.join(dataDir, 'plugins');

export interface PluginMenuItem {
  id: string;
  label: string;
  icon?: string;
  guestAllowed?: boolean;
  parent?: string;
}

const MAX_PLUGIN_MENU_ITEMS = 16;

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
}

export interface PluginDeclaredServiceInfo extends PluginRuntimeServiceDefinition {
  plugin_id: string;
}

export interface PluginHealthReport {
  status: 'ok' | 'warn' | 'bad';
  message?: string;
  details?: Record<string, string | number | boolean>;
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
  helpers: ReturnType<typeof compatibilityHelpers>;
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

interface LoadedPluginModule {
  register: (ctx: PluginServerContext) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
  onEnable?: () => void | Promise<void>;
  onDisable?: () => void | Promise<void>;
  onUnload?: () => void | Promise<void>;
}

type NodeTeardownHandler = (server: ServerRow) => Promise<void>;
type ReservedPortsHandler = (server: ServerRow) => number[];
type UninstallBlockerHandler = () => { serverId: number; name: string }[];
type NodeBadgesHandler = (server: ServerRow) => string[];
type BackupHookHandler = () => void | Promise<void>;
type PluginHealthCheck = () => PluginHealthReport | Promise<PluginHealthReport>;
type PluginLifecycleHook = () => void | Promise<void>;

interface ScheduledCallbackState {
  timer: ReturnType<typeof setInterval> | null;
  cancelled: boolean;
  running: number;
}

interface LoadedPluginState {
  id: string;
  version: string;
  router: Router;
  inFlight: number;
  closeWhenIdle?: () => void;
  schedulerLifecycle: { cancelled: boolean };
  scheduledCallbacks: ScheduledCallbackState[];
  formatters: Map<string, SubscriptionFormatterFn>;
  nodeTeardowns: NodeTeardownHandler[];
  reservedPorts: ReservedPortsHandler[];
  uninstallBlockers: UninstallBlockerHandler[];
  agentServices: Array<(serverId: number) => string[]>;
  nodeBadges: NodeBadgesHandler[];
  protocolProviders: Map<string, ProtocolProvider>;
  backupHooks: BackupHookHandler[];
  menu: Map<string, PluginMenuItem>;
  dashboardWidgets: Map<string, DashboardWidgetDefinition>;
  declaredServices: Map<string, PluginRuntimeServiceDefinition>;
  healthChecks: PluginHealthCheck[];
  lifecycleHooks: {
    onEnable?: PluginLifecycleHook;
    onDisable?: PluginLifecycleHook;
    onUnload?: PluginLifecycleHook;
  };
  dispose?: () => void | Promise<void>;
}

const loaded = new Map<string, LoadedPluginState>();
/** Реестр для изолированных unit-тестов ядра; в работе панели провайдеры приходят из загруженных бандлов */
const testProtocolProviders = new Map<string, ProtocolProvider>();

function normalizeProtocolName(protocol: string): string {
  return typeof protocol === 'string' ? protocol.trim().toLowerCase() : '';
}

function validProtocolProvider(provider: ProtocolProvider | null): provider is ProtocolProvider {
  return Boolean(provider && typeof provider.getDeployScript === 'function');
}

function normalizePluginMenuItems(items: PluginMenuItem[]): PluginMenuItem[] {
  if (!Array.isArray(items)) return [];
  const result = new Map<string, PluginMenuItem>();
  const validId = /^[a-z0-9][a-z0-9._-]{0,31}$/;
  for (const raw of items.slice(0, MAX_PLUGIN_MENU_ITEMS)) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
    const parent = typeof raw.parent === 'string' ? raw.parent.trim().toLowerCase() : '';
    const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 64) : '';
    if (!validId.test(id) || !label) continue;
    const icon = typeof raw.icon === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/i.test(raw.icon.trim())
      ? raw.icon.trim().slice(0, 32)
      : '';
    result.set(id, { id, label, icon, guestAllowed: raw.guestAllowed === true, ...(validId.test(parent) ? { parent } : {}) });
  }
  return [...result.values()];
}

const DASHBOARD_WIDGET_TONES: ReadonlySet<string> = new Set(['ok', 'warn', 'bad', 'info']);
export const DASHBOARD_WIDGET_TIMEOUT_MS = 1200;
/**
 * Предел на одну фоновую операцию плагина (хук копирования, задача расписания, lifecycle).
 * Код плагина исполняется в процессе панели и не прерывается, но зависание перестаёт блокировать операцию.
 */
export const PLUGIN_CALL_TIMEOUT_MS = 60_000;
/** Проверка здоровья — интерактивная, поэтому предел короче */
export const PLUGIN_HEALTH_TIMEOUT_MS = 10_000;
const MAX_DASHBOARD_WIDGETS_PER_PLUGIN = 8;

function normalizeDashboardWidget(raw: unknown): DashboardWidgetDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const widget = raw as Record<string, unknown>;
  const id = typeof widget.id === 'string' ? widget.id.trim() : '';
  const title = typeof widget.title === 'string' ? widget.title.trim().slice(0, 80) : '';
  if (!id || id.length > 64 || !title || typeof widget.load !== 'function') return null;
  return { id, title, load: widget.load as DashboardWidgetDefinition['load'] };
}

function normalizePermissionSet(permissions: unknown): Set<PluginPermission> {
  const allowed: ReadonlySet<string> = new Set(PLUGIN_PERMISSIONS);
  const result = new Set<PluginPermission>();
  if (!Array.isArray(permissions)) return result;
  for (const permission of permissions) {
    if (typeof permission === 'string' && allowed.has(permission)) result.add(permission as PluginPermission);
  }
  return result;
}

function removeContextKeys(ctx: PluginServerContext, keys: (keyof PluginServerContext)[]): void {
  const target = ctx as unknown as Record<string, unknown>;
  for (const key of keys) delete target[key];
}

function applySdk5Permissions(ctx: PluginServerContext, permissions: Set<PluginPermission>): void {
  if (!permissions.has('db')) removeContextKeys(ctx, ['db', 'transaction']);
  if (!permissions.has('ssh')) removeContextKeys(ctx, ['ssh', 'agent']);
  if (!permissions.has('telegram')) removeContextKeys(ctx, ['telegram', 'notify']);
  if (!permissions.has('settings')) removeContextKeys(ctx, ['getSetting', 'setSetting']);
  if (!permissions.has('scheduler')) removeContextKeys(ctx, ['scheduleInterval']);
  if (!permissions.has('lifecycle')) {
    removeContextKeys(ctx, [
      'getUsedPorts',
      'registerNodeTeardown',
      'registerReservedPorts',
      'registerUninstallBlocker',
      'registerAgentServices',
      'registerNodeBadges',
    ]);
  }
  if (!permissions.has('tls')) removeContextKeys(ctx, ['tls']);
  if (!permissions.has('secrets')) removeContextKeys(ctx, ['encryptSecret', 'decryptSecret']);
  if (!permissions.has('protocols')) removeContextKeys(ctx, ['registerProtocolProvider']);
  if (!permissions.has('backups')) removeContextKeys(ctx, ['registerBackupHook']);
  if (!permissions.has('subscriptions')) removeContextKeys(ctx, ['registerSubscriptionFormatter']);
}

function deleteKeys(target: object, keys: string[]): void {
  const record = target as Record<string, unknown>;
  for (const key of keys) delete record[key];
}

function applySdk6Permissions(ctx: PluginServerContext, permissions: Set<PluginPermission>): void {
  const canReadStorage = permissions.has('storage:read');
  const canWriteStorage = permissions.has('storage:write');
  if (!canReadStorage && !canWriteStorage) {
    removeContextKeys(ctx, ['storage']);
  } else {
    if (!canReadStorage) deleteKeys(ctx.storage, ['get', 'list']);
    if (!canWriteStorage) deleteKeys(ctx.storage, ['set', 'delete']);
  }
  if (!canWriteStorage) removeContextKeys(ctx, ['migrations']);
  if (!permissions.has('services:register')) removeContextKeys(ctx, ['services']);
  if (!permissions.has('health:register')) removeContextKeys(ctx, ['health']);
  if (!permissions.has('tasks:register')) removeContextKeys(ctx, ['tasks']);
}

function assertPluginKvKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > 128) {
    throw new Error('Ключ хранилища плагина должен быть строкой длиной 1–128 символов');
  }
  return key;
}

function pluginKvGet(pluginId: string, key: string): string | null {
  const row = db.prepare('SELECT value FROM plugin_kv WHERE plugin_id = ? AND key = ?').get(pluginId, assertPluginKvKey(key)) as { value: string } | undefined;
  return row?.value ?? null;
}

function pluginKvSet(pluginId: string, key: string, value: string): void {
  if (typeof value !== 'string') throw new Error('Значение хранилища плагина должно быть строкой');
  db.prepare(`
    INSERT INTO plugin_kv (plugin_id, key, value, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(pluginId, assertPluginKvKey(key), value);
}

function pluginKvDelete(pluginId: string, key: string): void {
  db.prepare('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?').run(pluginId, assertPluginKvKey(key));
}

function pluginKvList(pluginId: string): PluginStorageEntry[] {
  return db.prepare('SELECT key, value, updated_at FROM plugin_kv WHERE plugin_id = ? ORDER BY key').all(pluginId) as unknown as PluginStorageEntry[];
}

function runPluginDataMigration(pluginId: string, version: number, fn: () => void): boolean {
  if (!Number.isInteger(version) || version < 1 || version > 1_000_000) {
    throw new Error('Версия миграции плагина должна быть целым положительным числом');
  }
  if (typeof fn !== 'function') throw new Error('Миграция плагина должна быть функцией');
  const currentRaw = pluginKvGet(pluginId, '__schema_version');
  const current = currentRaw === null ? 0 : Number(currentRaw);
  if (!Number.isFinite(current) || version <= current) return false;
  transaction(() => {
    fn();
    pluginKvSet(pluginId, '__schema_version', String(version));
  });
  return true;
}

const PLUGIN_SERVICE_STATUSES: ReadonlySet<string> = new Set(['running', 'stopped', 'degraded', 'unknown']);
const PLUGIN_SERVICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function normalizeDeclaredService(raw: unknown): PluginRuntimeServiceDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const service = raw as Record<string, unknown>;
  const id = typeof service.id === 'string' ? service.id.trim() : '';
  const name = typeof service.name === 'string' ? service.name.trim().slice(0, 80) : '';
  if (!PLUGIN_SERVICE_ID_RE.test(id) || !name) return null;
  if (typeof service.status !== 'string' || !PLUGIN_SERVICE_STATUSES.has(service.status)) return null;
  const serverId = service.serverId === undefined || service.serverId === null
    ? null
    : Number.isInteger(service.serverId) && Number(service.serverId) > 0
      ? Number(service.serverId)
      : undefined;
  if (serverId === undefined) return null;
  const version = typeof service.version === 'string' && service.version.trim()
    ? service.version.trim().slice(0, 64)
    : null;
  const detail = typeof service.detail === 'string' && service.detail.trim()
    ? service.detail.trim().slice(0, 240)
    : null;
  return {
    id,
    name,
    serverId,
    status: service.status as PluginRuntimeServiceDefinition['status'],
    version,
    detail,
  };
}

const PLUGIN_HEALTH_STATUSES: ReadonlySet<string> = new Set(['ok', 'warn', 'bad']);

function normalizeHealthReport(raw: unknown): PluginHealthReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const report = raw as Record<string, unknown>;
  if (typeof report.status !== 'string' || !PLUGIN_HEALTH_STATUSES.has(report.status)) return null;
  const result: PluginHealthReport = { status: report.status as PluginHealthReport['status'] };
  if (typeof report.message === 'string' && report.message.trim()) result.message = report.message.trim().slice(0, 300);
  if (report.details && typeof report.details === 'object' && !Array.isArray(report.details)) {
    const details: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(report.details as Record<string, unknown>).slice(0, 32)) {
      if (!key || key.length > 64) continue;
      if (typeof value === 'string') details[key] = value.slice(0, 240);
      else if (typeof value === 'number' && Number.isFinite(value)) details[key] = value;
      else if (typeof value === 'boolean') details[key] = value;
    }
    result.details = details;
  }
  return result;
}

async function callPluginLifecycleHook(pluginId: string, state: LoadedPluginState, name: 'onEnable' | 'onDisable' | 'onUnload'): Promise<void> {
  const hook = state.lifecycleHooks[name];
  if (typeof hook !== 'function') return;
  try {
    // Зависший хук не должен задерживать выгрузку или остановку панели.
    await withTimeout(Promise.resolve().then(hook), PLUGIN_CALL_TIMEOUT_MS);
  } catch (err) {
    const timedOut = isTimeout(err);
    const message = timedOut
      ? `не завершился за ${Math.round(PLUGIN_CALL_TIMEOUT_MS / 1000)} с`
      : err instanceof Error ? err.message : 'неизвестная ошибка';
    console.error(`[PLUGIN:${pluginId}] Ошибка ${name}${timedOut ? ' (таймаут)' : ''}:`, err);
    try {
      EventService.log('warning', 'plugin.lifecycle.failed', `Хук ${name} плагина «${pluginId}» завершился ошибкой: ${message}`, { kind: 'plugin', id: pluginId }, { silent: true });
    } catch {
      // журнал событий не должен мешать выгрузке плагина
    }
  }
}

function validDashboardWidgetOutput(raw: unknown): DashboardWidgetOutput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const output = raw as Record<string, unknown>;
  if (typeof output.value !== 'string' || typeof output.detail !== 'string' || typeof output.tone !== 'string') return null;
  if (!DASHBOARD_WIDGET_TONES.has(output.tone)) return null;
  return {
    value: output.value.trim().slice(0, 120),
    detail: output.detail.trim().slice(0, 240),
    tone: output.tone as DashboardWidgetTone,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && err.message === 'timeout';
}

function cancelScheduledCallbacks(state: LoadedPluginState): void {
  state.schedulerLifecycle.cancelled = true;
  for (const callback of state.scheduledCallbacks) {
    callback.cancelled = true;
    if (callback.timer) clearInterval(callback.timer);
  }
}

function hasPendingPluginWork(state: LoadedPluginState): boolean {
  return state.inFlight > 0 || state.scheduledCallbacks.some((callback) => callback.running > 0);
}

function closeIfIdle(state: LoadedPluginState) {
  if (!state.closeWhenIdle || hasPendingPluginWork(state)) return;
  const close = state.closeWhenIdle;
  state.closeWhenIdle = undefined;
  close();
}

// Unloading is time-bounded. The underlying SSH or WSS operation and its
// transactional write may still be running after an HTTP client disconnects.
async function holdStore<T>(state: LoadedPluginState, run: () => T | Promise<T>): Promise<T> {
  state.inFlight++;
  try { return await run(); }
  finally { state.inFlight--; closeIfIdle(state); }
}

async function unloadLoadedPluginState(pluginId: string, state: LoadedPluginState): Promise<void> {
  cancelScheduledCallbacks(state);
  if (hasPendingPluginWork(state)) {
    const deadline = Date.now() + (process.env.VITEST === 'true' ? 150 : 2000);
    while (hasPendingPluginWork(state) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  await callPluginLifecycleHook(pluginId, state, 'onDisable');
  if (state.dispose) {
    try {
      await state.dispose();
    } catch (err) {
      console.error(`[PLUGIN:${pluginId}] Ошибка выгрузки:`, err);
    }
  }
  await callPluginLifecycleHook(pluginId, state, 'onUnload');
}

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function verifySha256(buf: Buffer, expectedHex: string, label: string): void {
  if (!SHA256_RE.test(expectedHex)) {
    throw new HttpError(400, `Некорректный SHA-256 для ${label}`);
  }
  const actual = Buffer.from(sha256Hex(buf), 'hex');
  const expected = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new HttpError(502, `Контрольная сумма SHA-256 для ${label} не совпала`);
  }
}

async function downloadVerifiedBundle(url: string, expectedSha256: string, label: string): Promise<Buffer> {
  const allowLoopback = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  // outboundFetch закрепляет проверенный DNS-ответ за сокетом: отдельная проверка и следующий за ней fetch
  // оставляли окно для DNS rebinding между ними
  let response: Response;
  try {
    response = await outboundFetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }, { allowHttp: allowLoopback, allowLoopback, allowPrivate: false });
  } catch (err) {
    throw new HttpError(502, `Не удалось скачать ${label}: ${err instanceof Error ? err.message : 'сетевая ошибка'}`);
  }
  if (!response.ok) {
    throw new HttpError(502, `Не удалось скачать ${label}: HTTP ${response.status}`);
  }
  const buf = await readBodyLimited(response, MAX_BUNDLE_BYTES, `Бандл ${label}`);
  if (buf.length === 0) {
    throw new HttpError(400, `Некорректный размер бандла ${label}`);
  }
  verifySha256(buf, expectedSha256, label);
  return buf;
}

function bundleDir(pluginId: string, version: string): string {
  return path.join(pluginsDir, safeSegment(pluginId), safeSegment(version));
}

function writeAtomic(filePath: string, content: Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

type BundleFile = 'server.mjs' | 'client.mjs';

type BundleFileSnapshot = { existed: boolean; content: Buffer | null };

function snapshotBundleFiles(dir: string): Map<BundleFile, BundleFileSnapshot> {
  const result = new Map<BundleFile, BundleFileSnapshot>();
  for (const file of ['server.mjs', 'client.mjs'] as BundleFile[]) {
    try {
      result.set(file, { existed: true, content: fs.readFileSync(path.join(dir, file)) });
    } catch {
      result.set(file, { existed: false, content: null });
    }
  }
  return result;
}

function restoreBundleFiles(dir: string, snapshots: Map<BundleFile, BundleFileSnapshot>, dirExisted: boolean): void {
  if (!dirExisted) {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  for (const [file, snapshot] of snapshots.entries()) {
    const filePath = path.join(dir, file);
    if (snapshot.existed && snapshot.content) writeAtomic(filePath, snapshot.content);
    else fs.rmSync(filePath, { force: true });
  }
}

/** Проверенный бандл дополнительно хранится в БД: data/plugins не входит в архив переноса панели */
function upsertBundleRow(pluginId: string, file: BundleFile, version: string, sha256: string, content: Buffer): void {
  db.prepare(`
    INSERT INTO plugin_bundles (plugin_id, file, version, sha256, content)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(plugin_id, file) DO UPDATE SET
      version = excluded.version,
      sha256 = excluded.sha256,
      content = excluded.content
  `).run(pluginId, file, version, sha256, content);
}

/**
 * Восстанавливает файл бандла из БД, если сохранённые версия и SHA-256 совпадают с установленным манифестом.
 * Содержимое проверяется по хэшу до записи на диск.
 */
function restoreBundleFromDb(pluginId: string, version: string, file: BundleFile, expectedSha256: string): boolean {
  const row = db
    .prepare('SELECT version, sha256, content FROM plugin_bundles WHERE plugin_id = ? AND file = ?')
    .get(pluginId, file) as { version: string; sha256: string; content: Uint8Array } | undefined;
  if (!row || row.version !== version || row.sha256.toLowerCase() !== expectedSha256.toLowerCase()) return false;
  try {
    const buf = Buffer.from(row.content);
    verifySha256(buf, expectedSha256, `${pluginId}/${file}`);
    writeAtomic(path.join(bundleDir(pluginId, version), file), buf);
    return true;
  } catch (err) {
    console.error(`[PLUGIN:${pluginId}] Не удалось восстановить ${file} из БД:`, err);
    return false;
  }
}

/** Кэш проверки SHA-256 клиентского бандла: не хэшируем файл заново на каждый GET /api/plugins */
const verifiedClientBundles = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

function clientBundleVerified(filePath: string, expectedSha256: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  const cached = verifiedClientBundles.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.sha256 === expectedSha256.toLowerCase()) {
    return true;
  }
  try {
    verifySha256(fs.readFileSync(filePath), expectedSha256, filePath);
  } catch {
    verifiedClientBundles.delete(filePath);
    return false;
  }
  verifiedClientBundles.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, sha256: expectedSha256.toLowerCase() });
  return true;
}

export interface UsedServerPort {
  port: number;
  protocol: 'tcp' | 'udp';
  owner: string;
}

function dockerPluginPorts(server: ServerRow, excludePluginId?: string): UsedServerPort[] {
  const rows = db.prepare(`
    SELECT spi.plugin_id,spi.published_port
    FROM server_plugin_instances spi
    WHERE spi.server_id = ?
  `).all(server.id) as unknown as { plugin_id: string; published_port: number | null }[];
  const manifestStmt = db.prepare('SELECT manifest_json FROM installed_plugins WHERE id = ?');
  const ports: UsedServerPort[] = [];
  for (const row of rows) {
    if (row.plugin_id === excludePluginId) continue;
    const installed = manifestStmt.get(row.plugin_id) as { manifest_json: string } | undefined;
    if (!installed) continue;
    try {
      const manifest = JSON.parse(installed.manifest_json) as {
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
  ports.push(...extensionPorts(server));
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
  static async installBundles(
    pluginId: string,
    version: string,
    runtime: PluginRuntimeSpec,
    persistManifest?: () => void,
    access: PluginRuntimeAccess = {},
    saved?: Record<BundleFile, Buffer | null>,
  ): Promise<void> {
    const dir = bundleDir(pluginId, version);
    const verified: { file: BundleFile; sha256: string; buf: Buffer }[] = [];
    const readBundle = async (file: BundleFile, url: string, hash: string) => {
      if (!saved) return downloadVerifiedBundle(url, hash, `${pluginId}/${file}`);
      const buf = saved[file];
      if (!buf || sha256Hex(buf) !== hash.toLowerCase()) {
        throw new HttpError(500, `Сохранённый ${file} плагина ${pluginId} повреждён`);
      }
      return buf;
    };
    if (runtime.server_url) {
      if (!runtime.server_sha256) throw new HttpError(400, `Для server_url плагина ${pluginId} требуется server_sha256`);
      const buf = await readBundle('server.mjs', runtime.server_url, runtime.server_sha256);
      verified.push({ file: 'server.mjs', sha256: runtime.server_sha256, buf });
    }
    if (runtime.client_url) {
      if (!runtime.client_sha256) throw new HttpError(400, `Для client_url плагина ${pluginId} требуется client_sha256`);
      const buf = await readBundle('client.mjs', runtime.client_url, runtime.client_sha256);
      verified.push({ file: 'client.mjs', sha256: runtime.client_sha256, buf });
    }
    const dirExisted = fs.existsSync(dir);
    const fileSnapshots = snapshotBundleFiles(dir);
    try {
      for (const item of verified) {
        writeAtomic(path.join(dir, item.file), item.buf);
      }
    } catch (err) {
      restoreBundleFiles(dir, fileSnapshots, dirExisted);
      throw err;
    }

    const persistVerified = () => {
      transaction(() => {
        for (const item of verified) upsertBundleRow(pluginId, item.file, version, item.sha256, item.buf);
        if (!runtime.server_url) {
          db.prepare('DELETE FROM plugin_bundles WHERE plugin_id = ? AND file = ?').run(pluginId, 'server.mjs');
        }
        if (!runtime.client_url) {
          db.prepare('DELETE FROM plugin_bundles WHERE plugin_id = ? AND file = ?').run(pluginId, 'client.mjs');
        }
        persistManifest?.();
      });
    };

    if (runtime.server_url) {
      let staged: LoadedPluginState | null = null;
      try {
        staged = await this.stagePlugin(pluginId, version, runtime, access);
        if (!staged) {
          throw new HttpError(500, `Серверный модуль плагина ${pluginId} не найден после установки`);
        }
        persistVerified();
      } catch (err) {
        if (staged) await unloadLoadedPluginState(pluginId, staged);
        restoreBundleFiles(dir, fileSnapshots, dirExisted);
        throw err;
      }
      await this.activatePlugin(pluginId, staged!);
    } else {
      try {
        persistVerified();
      } catch (err) {
        restoreBundleFiles(dir, fileSnapshots, dirExisted);
        throw err;
      }
      await this.unloadPlugin(pluginId);
    }

    // Успешная установка: каталоги других версий больше не нужны
    const parent = path.join(pluginsDir, safeSegment(pluginId));
    try {
      for (const entry of fs.readdirSync(parent)) {
        if (entry !== safeSegment(version)) {
          fs.rmSync(path.join(parent, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // каталога могло не быть — не мешает установке
    }
  }

  static async loadPlugin(pluginId: string, version: string, runtime: PluginRuntimeSpec, access: PluginRuntimeAccess = {}): Promise<void> {
    const staged = await this.stagePlugin(pluginId, version, runtime, access);
    if (!staged) return;
    await this.activatePlugin(pluginId, staged);
  }

  private static async activatePlugin(pluginId: string, state: LoadedPluginState): Promise<void> {
    const previous = loaded.get(pluginId);
    loaded.set(pluginId, state);
    if (previous) await unloadLoadedPluginState(pluginId, previous);
    await callPluginLifecycleHook(pluginId, state, 'onEnable');
  }

  private static async stagePlugin(pluginId: string, version: string, runtime: PluginRuntimeSpec, access: PluginRuntimeAccess = {}): Promise<LoadedPluginState | null> {
    if (!runtime.server_url || !runtime.server_sha256) return null;

    const filePath = path.join(bundleDir(pluginId, version), 'server.mjs');
    if (!fs.existsSync(filePath)) return null;
    const diskBuf = fs.readFileSync(filePath);
    verifySha256(diskBuf, runtime.server_sha256, `${pluginId}/server.mjs`);

    const moduleUrl = `${pathToFileURL(filePath).href}?v=${encodeURIComponent(version)}&t=${Date.now()}`;
    const mod = (await import(moduleUrl)) as Partial<LoadedPluginModule>;
    if (typeof mod.register !== 'function') {
      throw new HttpError(500, `Модуль плагина ${pluginId} не экспортирует функцию register(ctx)`);
    }

    const pluginRouter = express.Router();
    const schedulerLifecycle = { cancelled: false };
    const scheduledCallbacks: ScheduledCallbackState[] = [];
    const formatters = new Map<string, SubscriptionFormatterFn>();
    const nodeTeardowns: NodeTeardownHandler[] = [];
    const reservedPorts: ReservedPortsHandler[] = [];
    const uninstallBlockers: UninstallBlockerHandler[] = [];
    const agentServices: LoadedPluginState['agentServices'] = [];
    const nodeBadges: NodeBadgesHandler[] = [];
    const protocolProviders = new Map<string, ProtocolProvider>();
    const backupHooks: BackupHookHandler[] = [];
    const menu = new Map<string, PluginMenuItem>();
    const dashboardWidgets = new Map<string, DashboardWidgetDefinition>();
    const declaredServices = new Map<string, PluginRuntimeServiceDefinition>();
    const healthChecks: PluginHealthCheck[] = [];
    const { ProvisionService } = await import('./provision.service.js');
    const ctx: PluginServerContext = {
      pluginId,
      version,
      router: pluginRouter,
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
      agent: serviceAgent(pluginId, version),
      ssh: {
        executeCommand: SshService.executeCommand.bind(SshService),
        sudo: SshService.sudo.bind(SshService),
        shellQuote,
        getCredentials: server => ({
          ...ProvisionService.getCredentials(server),
          ...(serviceAgent(pluginId, version).enabled(server) ? { agentOnly: true } : {}),
        }),
        runExclusive,
      },
      events: { log: EventService.log.bind(EventService) },
      live: { notify: LiveService.notify.bind(LiveService) },
      migration: { isBackgroundPaused: MigrationService.isBackgroundPaused.bind(MigrationService) },
      helpers: compatibilityHelpers(),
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
          formatters.set(format.toLowerCase(), handler);
        }
      },
      registerBackupHook(handler) {
        if (typeof handler === 'function') backupHooks.push(handler);
      },
      registerMenu(items) {
        for (const item of normalizePluginMenuItems(items)) {
          if (menu.size < MAX_PLUGIN_MENU_ITEMS || menu.has(item.id)) menu.set(item.id, item);
        }
      },
      getUsedPorts: (server) => new Set(getUsedPortsForServer(server, pluginId).map((item) => item.port)),
      registerNodeTeardown: (handler) => {
        if (typeof handler === 'function') nodeTeardowns.push(handler);
      },
      registerReservedPorts: (handler) => {
        if (typeof handler === 'function') reservedPorts.push(handler);
      },
      registerUninstallBlocker: (handler) => {
        if (typeof handler === 'function') uninstallBlockers.push(handler);
      },
      registerAgentServices: (handler) => {
        if (typeof handler === 'function') agentServices.push(handler);
      },
      registerNodeBadges: (handler) => {
        if (typeof handler === 'function') nodeBadges.push(handler);
      },
      registerProtocolProvider: (protocol, provider) => {
        const key = normalizeProtocolName(protocol);
        if (/^[a-z0-9][a-z0-9._-]{0,31}$/.test(key) && validProtocolProvider(provider)) {
          protocolProviders.set(key, provider);
        }
      },
      storage: {
        get: (key) => pluginKvGet(pluginId, key),
        set: (key, value) => pluginKvSet(pluginId, key, value),
        delete: (key) => pluginKvDelete(pluginId, key),
        list: () => pluginKvList(pluginId),
      },
      migrations: {
        run: (migrationVersion, fn) => runPluginDataMigration(pluginId, migrationVersion, fn),
      },
      services: {
        register(def) {
          const service = normalizeDeclaredService(def);
          if (service) declaredServices.set(service.id, service);
        },
      },
      health: {
        register(check) {
          if (typeof check === 'function') healthChecks.push(check);
        },
      },
      tasks: {
        async run<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
          if (typeof name !== 'string' || !name.trim() || typeof fn !== 'function') {
            throw new Error('Задаче плагина нужны имя и функция');
          }
          if (MigrationService.isBackgroundPaused()) return null;
          return trackActivity(fn);
        },
      },
      scheduleInterval(fn, ms) {
        if (schedulerLifecycle.cancelled) return;
        const callback: ScheduledCallbackState = { timer: null, cancelled: false, running: 0 };
        callback.timer = setInterval(() => {
          if (schedulerLifecycle.cancelled || callback.cancelled || MigrationService.isBackgroundPaused() || callback.running > 0) return;
          callback.running += 1;
          const work = Promise.resolve()
            .then(() => (schedulerLifecycle.cancelled || callback.cancelled ? undefined : fn()));
          // Счётчик снимается только по завершении самой задачи: зависшая задача не даёт запустить вторую.
          work.catch((err) => console.error(`[PLUGIN:${pluginId}]`, err)).finally(() => {
            callback.running -= 1;
            closeIfIdle(state);
          });
          // Сторож не прерывает код плагина, но сообщает о зависании в журнал.
          withTimeout(work, PLUGIN_CALL_TIMEOUT_MS).catch((err) => {
            if (err instanceof Error && err.message === 'timeout') {
              console.error(`[PLUGIN:${pluginId}] Фоновая задача не завершилась за ${PLUGIN_CALL_TIMEOUT_MS / 1000} с`);
            }
          });
        }, ms);
        scheduledCallbacks.push(callback);
      },
    };

    const sdkVersion = Number(access.sdk_version ?? 1);
    if (sdkVersion >= 5) {
      ctx.registerDashboardWidget = (rawWidget) => {
        const widget = normalizeDashboardWidget(rawWidget);
        if (!widget) return;
        if (!dashboardWidgets.has(widget.id) && dashboardWidgets.size >= MAX_DASHBOARD_WIDGETS_PER_PLUGIN) return;
        dashboardWidgets.set(widget.id, widget);
      };
      const permissions = normalizePermissionSet(access.permissions);
      applySdk5Permissions(ctx, permissions);
      if (sdkVersion >= 6) applySdk6Permissions(ctx, permissions);
    }
    if (sdkVersion < 6) {
      removeContextKeys(ctx, ['storage', 'migrations', 'services', 'health', 'tasks']);
    }

    const state: LoadedPluginState = {
      id: pluginId,
      version,
      router: pluginRouter,
      inFlight: 0,
      schedulerLifecycle,
      scheduledCallbacks,
      formatters,
      nodeTeardowns,
      reservedPorts,
      uninstallBlockers,
      agentServices,
      nodeBadges,
      protocolProviders,
      backupHooks,
      menu,
      dashboardWidgets,
      declaredServices,
      healthChecks,
      lifecycleHooks: {},
    };
    const sirena = pluginId === 'sirena' && Object.hasOwn(ctx, 'db') ? openSirenaStore(db) : null;
    if (sirena) {
      ctx.db = sirena.db;
      ctx.transaction = sirena.transaction;
      ctx.asyncHandler = <T extends express.Request = express.Request>(fn: Parameters<typeof asyncHandler<T>>[0]) =>
        asyncHandler<T>((req,res,next) => holdStore(state, () => fn(req,res,next)));
      if (ctx.registerNodeTeardown) {
        const register = ctx.registerNodeTeardown;
        ctx.registerNodeTeardown = handler => register(server => holdStore(state, () => handler(server)));
      }
    }
    try {
      const dispose = await mod.register(ctx);
      state.dispose = async () => {
        try { if (typeof dispose === 'function') await dispose(); }
        finally {
          if (sirena) {
            state.closeWhenIdle = sirena.close;
            closeIfIdle(state);
          }
        }
      };
      state.lifecycleHooks = sdkVersion >= 6
        ? {
          onEnable: typeof mod.onEnable === 'function' ? mod.onEnable.bind(mod) : undefined,
          onDisable: typeof mod.onDisable === 'function' ? mod.onDisable.bind(mod) : undefined,
          onUnload: typeof mod.onUnload === 'function' ? mod.onUnload.bind(mod) : undefined,
        }
        : {};
    } catch (err) {
      if (!state.dispose && sirena) state.dispose = () => {
        state.closeWhenIdle = sirena.close;
        closeIfIdle(state);
      };
      await unloadLoadedPluginState(pluginId, state);
      throw err;
    }
    return state;
  }

  static async unloadPlugin(pluginId: string): Promise<void> {
    const existing = loaded.get(pluginId);
    if (!existing) return;
    loaded.delete(pluginId);
    await unloadLoadedPluginState(pluginId, existing);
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
      const report = normalizeHealthReport(await withTimeout(Promise.resolve().then(check), timeoutMs));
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
      for (const handler of state.nodeTeardowns) {
        try {
          await handler(server);
        } catch (err) {
          if (!failed) firstError = err;
          failed = true;
        }
      }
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

  /** Короткие бейджи сервисов плагинов на конкретной ноде */
  static getNodeBadges(server: ServerRow): string[] {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const [pluginId, state] of loaded.entries()) {
      for (const handler of state.nodeBadges) {
        try {
          for (const badge of handler(server) ?? []) {
            if (typeof badge !== 'string') continue;
            const clean = badge.trim().slice(0, 48);
            if (!clean || seen.has(clean)) continue;
            seen.add(clean);
            result.push(clean);
            if (result.length >= 8) return result;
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
      for (const handler of state.backupHooks) {
        try {
          // Зависший хук не должен останавливать создание резервной копии: код плагина продолжится в фоне.
          await withTimeout(Promise.resolve().then(handler), timeoutMs);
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
      }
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
    const entries: { pluginId: string; widget: DashboardWidgetDefinition }[] = [];
    for (const [pluginId, state] of loaded.entries()) {
      for (const widget of state.dashboardWidgets.values()) entries.push({ pluginId, widget });
    }
    const results = await Promise.all(entries.map(async ({ pluginId, widget }) => {
      try {
        const raw = await withTimeout(Promise.resolve().then(() => widget.load()), timeoutMs);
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
    const dir = path.join(pluginsDir, safeSegment(pluginId));
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    db.prepare('DELETE FROM plugin_bundles WHERE plugin_id = ?').run(pluginId);
  }

  static async loadAllInstalled(): Promise<void> {
    const rows = db
      .prepare('SELECT id, version, manifest_json FROM installed_plugins WHERE enabled = 1')
      .all() as unknown as { id: string; version: string; manifest_json: string }[];
    for (const row of rows) {
      try {
        const manifest = JSON.parse(row.manifest_json) as Partial<PluginManifest>;
        if (manifest.runtime?.server_url && manifest.runtime.server_sha256) {
          const dir = bundleDir(row.id, row.version);
          const needClient = Boolean(manifest.runtime.client_url && manifest.runtime.client_sha256);
          // Потерянные файлы сначала восстанавливаются из БД (data/plugins не входит в архив переноса),
          // и только если подходящей строки нет — скачиваются заново, как раньше
          if (!fs.existsSync(path.join(dir, 'server.mjs'))) {
            restoreBundleFromDb(row.id, row.version, 'server.mjs', manifest.runtime.server_sha256);
          }
          if (needClient && !fs.existsSync(path.join(dir, 'client.mjs'))) {
            restoreBundleFromDb(row.id, row.version, 'client.mjs', manifest.runtime.client_sha256!);
          }
          const serverOk = fs.existsSync(path.join(dir, 'server.mjs'));
          const clientOk = !needClient || fs.existsSync(path.join(dir, 'client.mjs'));
          const access: PluginRuntimeAccess = { sdk_version: manifest.sdk_version, permissions: manifest.permissions };
          if (serverOk && clientOk) {
            await this.loadPlugin(row.id, row.version, manifest.runtime, access);
          } else {
            await this.installBundles(row.id, row.version, manifest.runtime, undefined, access);
          }
        }
      } catch (err) {
        console.error(`[PLUGIN:${row.id}] Не удалось загрузить runtime-модуль:`, err);
      }
    }
  }

  static async shutdown(): Promise<void> {
    for (const id of Array.from(loaded.keys())) {
      await this.unloadPlugin(id);
    }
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

  static getClientBundlePath(pluginId: string): string | null {
    const row = db
      .prepare('SELECT version, manifest_json FROM installed_plugins WHERE id = ? AND enabled = 1')
      .get(pluginId) as { version: string; manifest_json: string } | undefined;
    if (!row) return null;
    try {
      const manifest = JSON.parse(row.manifest_json) as Partial<PluginManifest>;
      if (!manifest.runtime?.client_url || !manifest.runtime.client_sha256) return null;
      const filePath = path.join(bundleDir(pluginId, row.version), 'client.mjs');
      if (!fs.existsSync(filePath)) {
        restoreBundleFromDb(pluginId, row.version, 'client.mjs', manifest.runtime.client_sha256);
      }
      if (!fs.existsSync(filePath)) return null;
      if (!clientBundleVerified(filePath, manifest.runtime.client_sha256)) return null;
      return filePath;
    } catch {
      return null;
    }
  }

  /** Express-маршрутизатор для `/api/p/:pluginId/...`, горячо подхватывает загруженные плагины */
  static router(): Router {
    const root = express.Router();
    root.use('/:pluginId', (req, res, next) => {
      const state = loaded.get(req.params.pluginId);
      if (!state) return next();
      state.inFlight += 1;
      let done = false;
      const release = () => {
        if (done) return;
        done = true;
        state.inFlight = Math.max(0, state.inFlight - 1);
        closeIfIdle(state);
      };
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
