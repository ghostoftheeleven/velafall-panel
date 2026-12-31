import { withTimeout } from '../utils/timeout.js';
import express from 'express';
import type { ServerRow } from '../db/types.js';
import { EventService } from '../services/event.service.js';
import { MigrationService } from '../services/migration.service.js';
import type {
  DashboardWidgetDefinition, PluginMenuItem, PluginRuntimeServiceDefinition,
  PluginServerContext, ProtocolProvider, SubscriptionFormatterFn, PluginHealthReport,
} from './sdk.js';

export const DASHBOARD_WIDGET_TIMEOUT_MS = 1200;
/**
 * Предел на одну фоновую операцию плагина (хук копирования, задача расписания, lifecycle).
 * Код плагина исполняется в процессе панели и не прерывается, но зависание перестаёт блокировать операцию.
 */
export const PLUGIN_CALL_TIMEOUT_MS = 60_000;
/** Проверка здоровья — интерактивная, поэтому предел короче */
export const PLUGIN_HEALTH_TIMEOUT_MS = 10_000;

export interface LoadedPluginModule {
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

export function isTimeout(err: unknown): boolean {
  return err instanceof Error && err.message === 'timeout';
}

/** Один экземпляр на загруженную версию, в том числе до активации и во время выгрузки. */
export class PluginInstance {
  // После горячей замены старая версия уже вне реестра, но её вызовы могут ещё завершаться.
  private static readonly retiring = new Set<Promise<void>>();

  static async waitForRetired() {
    await Promise.all(this.retiring);
  }

  legacyModule = false;
  modulePackage?: Awaited<ReturnType<typeof import('./modules.js').prepareModule>>;
  readonly router = express.Router();
  readonly formatters = new Map<string, SubscriptionFormatterFn>();
  readonly nodeTeardowns: NodeTeardownHandler[] = [];
  readonly reservedPorts: ReservedPortsHandler[] = [];
  readonly uninstallBlockers: UninstallBlockerHandler[] = [];
  readonly endpoints: Array<(serverId: number) => import('./sdk.js').ServiceEndpoint[]> = [];
  readonly agentServices: Array<(serverId: number) => string[]> = [];
  readonly nodeBadges: NodeBadgesHandler[] = [];
  readonly protocolProviders = new Map<string, ProtocolProvider>();
  readonly backupHooks: BackupHookHandler[] = [];
  readonly menu = new Map<string, PluginMenuItem>();
  readonly dashboardWidgets = new Map<string, DashboardWidgetDefinition>();
  readonly declaredServices = new Map<string, PluginRuntimeServiceDefinition>();
  readonly healthChecks: PluginHealthCheck[] = [];
  readonly lifecycleHooks: Partial<Record<'onEnable' | 'onDisable' | 'dispose' | 'onUnload', PluginLifecycleHook>> = {};
  closeStore?: () => void;

  private readonly timers = new Set<NodeJS.Timeout>();
  private closed = false;
  private pending = 0;
  private drained?: () => void;

  constructor(readonly id: string, readonly version: string, private readonly shuttingDown?: () => boolean) {}

  // Плагин может ещё выполнять register и потому отсутствовать в списке загруженных.
  private get stopped() { return this.closed || this.shuttingDown?.(); }

  // finish, close и next могут относиться к одному запросу. Освобождаем его ровно один раз.
  begin() {
    this.pending++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.pending === 0) this.drained?.();
    };
  }

  async hold<T>(run: () => T | Promise<T>): Promise<T> {
    const release = this.begin();
    try { return await run(); }
    finally { release(); }
  }

  // Между обработчиками одной операции хранилище должно оставаться открытым.
  async runHooks<T>(hooks: readonly T[], invoke: (hook: T) => Promise<void>) {
    if (!hooks.length) return;
    await this.hold(async () => {
      for (const hook of hooks) await invoke(hook);
    });
  }

  // Таймаут ограничивает ожидание вызывающей стороны. Сам хук удерживает ресурсы до завершения.
  call<T>(run: () => T | Promise<T>, timeoutMs: number) {
    return withTimeout(this.hold(() => Promise.resolve().then(run)), timeoutMs);
  }

  scheduleInterval(fn: () => void | Promise<void>, ms: number) {
    if (this.stopped) return;
    let running = false;
    this.timers.add(setInterval(() => {
      if (this.stopped || running || MigrationService.isBackgroundPaused()) return;
      running = true;
      // Предупреждение не прерывает код. Повторный запуск ждёт фактического завершения.
      const watchdog = setTimeout(() => {
        console.error(`[PLUGIN:${this.id}] Фоновая задача не завершилась за ${PLUGIN_CALL_TIMEOUT_MS / 1000} с`);
      }, PLUGIN_CALL_TIMEOUT_MS);
      void this.hold(() => Promise.resolve().then(() => this.stopped ? undefined : fn()))
        .catch(err => console.error(`[PLUGIN:${this.id}]`, err))
        .finally(() => {
          running = false;
          clearTimeout(watchdog);
        });
    }, ms));
  }

  async lifecycle(name: keyof PluginInstance['lifecycleHooks']) {
    const pluginId = this.id;
    const hook = this.lifecycleHooks[name];
    if (typeof hook !== 'function') return;
    try {
      // Зависший хук не должен задерживать выгрузку или остановку панели.
      await this.call(hook, PLUGIN_CALL_TIMEOUT_MS);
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

  stopScheduling() {
    this.closed = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
  }

  async unload(waitForIdle = false) {
    this.stopScheduling();
    if (this.pending) {
      const wait = new Promise<void>(resolve => { this.drained = resolve; });
      // При остановке процесса действует общий срок. Горячая замена сохраняет отдельный короткий предел.
      if (waitForIdle) await wait;
      else await withTimeout(wait, process.env.VITEST === 'true' ? 150 : 2000).catch(() => {});
      this.drained = undefined;
    }
    await this.lifecycle('onDisable');
    await this.lifecycle('dispose');
    await this.lifecycle('onUnload');
    // После таймаута та же база нужна незавершённым операциям и самим хукам выгрузки.
    if (!this.pending) return this.releaseStore();
    const done = new Promise<void>(resolve => {
      this.drained = () => {
        this.releaseStore();
        resolve();
      };
    });
    PluginInstance.retiring.add(done);
    void done.then(() => PluginInstance.retiring.delete(done));
  }

  private releaseStore() {
    this.drained = undefined;
    const close = this.closeStore;
    this.closeStore = undefined;
    try { close?.(); }
    catch (err) {
      console.error(`[PLUGIN:${this.id}] Ошибка закрытия хранилища:`, err);
    }
  }
}
