import { checkAgentConnections } from './monitoring/host-metrics.js';
import { monitorMachines } from './inventory/monitor.js';
import { features } from './features/index.js';
import { db } from './db/index.js';
import { AuthService } from './services/auth.service.js';
import { loginIpLimiter, loginUserLimiter, migrationCodeLimiter, reauthLimiter, subscriptionIpLimiter } from './middleware/rate-limit.js';
import { UptimeService } from './services/uptime.service.js';
import { PluginService } from './services/plugin.service.js';
import { ProviderService } from './services/provider.service.js';
import { BackupService } from './services/backup.service.js';
import { EventService } from './services/event.service.js';
import { MigrationService } from './services/migration.service.js';
import { PanelAddressService } from './services/panel-address.service.js';
import { SslService } from './services/ssl.service.js';
import { Scheduler } from './services/scheduler.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function startBackgroundTasks() {
  const scheduler = new Scheduler(() => MigrationService.isBackgroundPaused());
  if (features.background) features.background(scheduler); // ABI 1 also schedules the host sampler.
  else scheduler.loop(5_000, 30_000, '[MONITOR]', () => monitorMachines(() => scheduler.stopped));

  scheduler.every(15_000, '[AGENT]', async () => checkAgentConnections());
  scheduler.loop(12_000, 15_000, '[UPTIME] Ошибка цикла проверок:', () => UptimeService.runDueChecks());
  scheduler.loop(30_000, MINUTE, '[BACKUP] Ошибка фонового копирования:', async () => {
    await BackupService.runIfDue();
    if (!scheduler.stopped) await BackupService.verifyIfDue();
  });
  scheduler.loop(90_000, 15 * MINUTE, '[PROVIDERS] Ошибка напоминаний об оплате:', () => ProviderService.tick());

  scheduler.every(HOUR, '[MAINTENANCE] Ошибка часовой очистки:', async () => {
    db.exec("DELETE FROM node_month_usage WHERE month < strftime('%Y-%m','now')");
    db.prepare("DELETE FROM host_metrics WHERE sampled_at < unixepoch('now','-7 days')").run();
    features.maintenance?.();
    AuthService.cleanupExpiredSessions();
    EventService.prune();
    loginIpLimiter.cleanup();
    loginUserLimiter.cleanup();
    reauthLimiter.cleanup();
    migrationCodeLimiter.cleanup();
    subscriptionIpLimiter.cleanup();
  });
  scheduler.every(10 * MINUTE, '[IP]', () => PanelAddressService.check(), MINUTE);
  scheduler.every(12 * HOUR, '[SSL]', async () => {
    await SslService.renewIfNeeded().catch(err => console.error('[SSL]', err));
    if (!scheduler.stopped) await features.renew?.().catch(err => console.error('[CDN]', err));
  }, MINUTE);
  scheduler.every(6 * HOUR, '[PLUGINS]', () => PluginService.syncOfficialQuietly(), 15_000);
  return scheduler;
}
