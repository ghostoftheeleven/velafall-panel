import { scheduleExtensionTasks } from './extensions/vpn/scheduler.js';
import { db } from './db/index.js';
import { AuthService } from './services/auth.service.js';
import { loginIpLimiter, loginUserLimiter, migrationCodeLimiter, reauthLimiter, subscriptionIpLimiter } from './middleware/rate-limit.js';
import { cleanupFederationLimits } from './routes/federation.js';
import { UptimeService } from './services/uptime.service.js';
import { PluginService } from './services/plugin.service.js';
import { ProviderService } from './services/provider.service.js';
import { BackupService } from './services/backup.service.js';
import { EventService } from './services/event.service.js';
import { MigrationService } from './services/migration.service.js';
import { CdnService } from './services/cdn.service.js';
import { PanelAddressService } from './services/panel-address.service.js';
import { SslService } from './services/ssl.service.js';
import { Scheduler } from './services/scheduler.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function startBackgroundTasks() {
  const scheduler = new Scheduler(() => MigrationService.isBackgroundPaused());
  scheduleExtensionTasks(scheduler.after, () => scheduler.stopped);

  scheduler.loop(12_000, 15_000, '[UPTIME] Ошибка цикла проверок:', () => UptimeService.runDueChecks());
  scheduler.loop(30_000, MINUTE, '[BACKUP] Ошибка фонового копирования:', async () => {
    await BackupService.runIfDue();
    if (!scheduler.stopped) await BackupService.verifyIfDue();
  });
  scheduler.loop(90_000, 15 * MINUTE, '[PROVIDERS] Ошибка напоминаний об оплате:', () => ProviderService.tick());

  scheduler.every(HOUR, '[MAINTENANCE] Ошибка часовой очистки:', async () => {
    db.exec("DELETE FROM node_month_usage WHERE month < strftime('%Y-%m','now')");
    cleanupFederationLimits();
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
    if (!scheduler.stopped) await CdnService.renewAll().catch(err => console.error('[CDN]', err));
  }, MINUTE);
  scheduler.every(6 * HOUR, '[PLUGINS]', () => PluginService.syncOfficialQuietly(), 15_000);
  return scheduler;
}
