import { preflightModules, restoreModules, startModules, stopModules } from './plugins/modules.js';
import { features } from './features/index.js';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { initDatabase, db } from './db/index.js';
import { AuthService } from './services/auth.service.js';
import { AgentJobs } from './services/agent-jobs.js';
import { resolveAgentTarget } from './services/agent-management.js';
import { PluginRuntime } from './services/plugin-runtime.service.js';
import { BackupService } from './services/backup.service.js';
import { LiveService } from './services/live.service.js';
import { MigrationService } from './services/migration.service.js';
import { PANEL_VERSION } from './services/version.service.js';
import { SslService } from './services/ssl.service.js';
import { CloudflarePanelService } from './services/cloudflare-panel.service.js';
import { PanelIngressService } from './services/panel-ingress.service.js';
import { createPanelApp } from './app.js';
import { createWebSockets } from './websockets.js';
import { startBackgroundTasks } from './background.js';
import { PanelLifetime } from './shutdown.js';

process.on('unhandledRejection', (reason) => {
  console.error('[FATAL?] Необработанное отклонение промиса:', reason);
});

// Existing installations must keep their old schema if the first download fails.
await preflightModules();
initDatabase();
// Load cached modules before opening a listener, including public URLs from existing installations.
await restoreModules();
if (!MigrationService.isBackgroundPaused()) {
  BackupService.syncEnvironment();
  features.initialize?.();
}

// Ensure initial admin exists (пароль никогда не пишется в лог, кроме сгенерированного один раз)
AuthService.ensureDefaultAdmin(process.env.PANEL_USER, process.env.PANEL_PASSWORD);

const clientDistCandidates = [
  path.resolve(process.cwd(), 'client/dist'),
  path.resolve(process.cwd(), '../client/dist'),
];
const clientDistPath = clientDistCandidates.find((p) => fs.existsSync(p));
const lifetime = new PanelLifetime();
const app = lifetime.handle(createPanelApp(clientDistPath));
const sockets = createWebSockets();
const { handleUpgrade } = sockets;

const httpServer = http.createServer(app);
let httpsServer: https.Server | null = null;

function loadTls(): void {
  if (lifetime.stopped || !SslService.hasCertificate()) return;
  try {
    const { cert, key } = SslService.readCertificate();
    if (httpsServer) {
      httpsServer.setSecureContext({ cert, key });
    } else {
      httpsServer = https.createServer({ cert, key }, app);
      httpsServer.on('upgrade', handleUpgrade);
      httpsServer.on('tlsClientError', () => {});
    }
    console.log('🔒 TLS-сертификат загружен');
  } catch (err) {
    console.error('Ошибка загрузки SSL сертификатов, HTTPS недоступен:', err);
  }
}

SslService.onCertificateChanged(loadTls);

const panelConnection = (socket: net.Socket) => {
  if (lifetime.stopped) return socket.destroy();
  socket.on('error', () => socket.destroy());
  // Соединение, не приславшее ни байта, закрывается (дальше таймауты задают HTTP/HTTPS-серверы)
  socket.setTimeout(30000, () => socket.destroy());
  socket.once('data', (chunk) => {
    if (lifetime.stopped) return socket.destroy();
    socket.setTimeout(0);
    socket.pause();
    socket.unshift(chunk);
    const target = chunk[0] === 0x16 && httpsServer && SslService.isActive() ? httpsServer : httpServer;
    target.emit('connection', socket);
    process.nextTick(() => socket.resume());
  });
};
const mainServer = net.createServer(panelConnection);
PanelIngressService.configure(() => net.createServer(panelConnection));

httpServer.on('upgrade', handleUpgrade);

const background = startBackgroundTasks();
startModules();
loadTls();

const PORT = Number(process.env.PORT) || 3001;
let ready: Promise<unknown> = Promise.resolve();
mainServer.listen(PORT, () => {
  if (lifetime.stopped) return;
  ready = Promise.all([
    CloudflarePanelService.restoreIngress().catch(error => console.error('[CLOUDFLARE] Ошибка восстановления входа:', error)),
    PluginRuntime.loadAllInstalled().then(() => {
      if (!lifetime.stopped) AgentJobs.init(resolveAgentTarget);
    }).catch(() => console.error('[Agent] Не удалось запустить очередь плагинов')),
  ]);
  console.log(`🚀 Velafall Panel ${PANEL_VERSION} running on port ${PORT} (${SslService.isActive() ? 'HTTPS + HTTP для подписок' : 'HTTP'})`);
});

function shutdown(signal: string): Promise<void> {
  return lifetime.shutdown({
    ready,
    stop() {
      console.log(`[SHUTDOWN] Получен ${signal}, завершение работы...`);
      mainServer.close();
      PanelIngressService.closeAll();
      httpServer.close();
      httpsServer?.close();
      LiveService.shutdown();
      sockets.close();
      stopModules();
      background.stop();
      AgentJobs.stopScheduling();
      PluginRuntime.stopScheduling();
    },
    unload: () => PluginRuntime.shutdown(),
    finish() {
      try { AgentJobs.close(); }
      catch (error) { console.error('[SHUTDOWN] Ошибка закрытия очереди:', error); }
      try { db.close(); }
      catch (error) { console.error('[SHUTDOWN] Ошибка закрытия базы данных:', error); }
      process.exit(0);
    },
  });
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
