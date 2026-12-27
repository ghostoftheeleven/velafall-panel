import type { TLSSocket } from 'node:tls';
import express from 'express';
import type { Request } from 'express';
import { requireAuth } from './middleware/auth.middleware.js';
import { authRouter } from './routes/auth.js';
import { agentRouter, hostsRouter } from './routes/agents.js';
import { serversRouter } from './routes/servers.js';
import { clientsRouter } from './routes/clients.js';
import { subscribersRouter } from './routes/subscribers.js';
import { subscriptionRouter } from './routes/subscription.js';
import { securityRouter } from './routes/security.js';
import { settingsRouter } from './routes/settings.js';
import { subscriptionSettingsRouter } from './routes/subscription-settings.js';
import { federationRouter } from './routes/federation.js';
import { partnersRouter } from './routes/partners.js';
import { remotePanelsRouter } from './routes/remote-panels.js';
import { versionRouter } from './routes/version.js';
import { migrationRouter } from './routes/migration.js';
import { probesRouter } from './routes/probes.js';
import { bridgesRouter } from './routes/bridges.js';
import { eventsRouter } from './routes/events.js';
import { overviewRouter } from './routes/overview.js';
import { telegramRouter } from './routes/telegram.js';
import { notificationsRouter } from './routes/notifications.js';
import { apiKeysRouter } from './routes/api-keys.js';
import { backupsRouter } from './routes/backups.js';
import { nodeUpdatesRouter } from './routes/node-updates.js';
import { providersRouter } from './routes/providers.js';
import { uptimeRouter } from './routes/uptime.js';
import { metricsRouter } from './routes/metrics.js';
import { UptimeService } from './services/uptime.service.js';
import { registerPublicStatusRoutes } from './services/status-page.js';
import { pluginsRouter } from './routes/plugins.js';
import { PluginRuntime } from './services/plugin-runtime.service.js';
import { LiveService } from './services/live.service.js';
import { serveSpa } from './middleware/static-cache.js';
import { migrationGuard, subscriptionFreeze } from './middleware/migration-guard.js';
import { SslService, http01Challenges } from './services/ssl.service.js';
import { errorHandler } from './middleware/error-handler.js';
import { jsonBody } from './middleware/json-body.js';
import { securityHeaders } from './middleware/security-headers.js';
import { cloudflareClientIp } from './middleware/cloudflare.js';
import { httpsRedirectLocation } from './utils/net.js';

/** Единый порядок маршрутов панели. Слушатели портов и фоновые задания запускает index.ts. */
export function createPanelApp(clientDist?: string, httpsActive = () => SslService.isActive()) {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);

  const isEncrypted = (req: Request) => Boolean((req.socket as TLSSocket).encrypted);

  app.use(securityHeaders);
  app.use(cloudflareClientIp);

  // Let's Encrypt HTTP-01 challenge responder (когда панель сама слушает 80 порт)
  app.get('/.well-known/acme-challenge/:token', (req, res) => {
    const keyAuth = http01Challenges.get(req.params.token);
    if (keyAuth) {
      res.type('text/plain').send(keyAuth);
    } else {
      res.status(404).send('Challenge not found');
    }
  });

  // Public Subscription Endpoint — доступен и по HTTP, чтобы выданные ранее ссылки не ломались после включения HTTPS.
  // У перенесённой на другой сервер панели ссылки перенаправляются на новый адрес
  app.use('/sub', subscriptionFreeze, subscriptionRouter);

  // При включённом HTTPS остальные запросы по обычному HTTP перенаправляются на HTTPS
  app.use((req, res, next) => {
    if (!httpsActive() || isEncrypted(req)) return next();
    // Проверка запуска (install.sh опрашивает http://127.0.0.1:порт) не раскрывает ничего, кроме статуса
    if (req.path === '/api/health') return next();
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({ error: 'Панель доступна только по HTTPS', https: true });
    }
    // Хост редиректа — домен сертификата, а не заголовок Host (его может подставить кто угодно)
    const location = httpsRedirectLocation(req.headers.host, req.originalUrl, SslService.getStatus().domain);
    if (!location) return res.status(403).type('text/plain').send('Панель доступна только по HTTPS');
    res.redirect(302, location);
  });

  app.use(jsonBody);

  // Во время переноса на другой сервер изменения блокируются, после переноса панель заморожена
  app.use('/api', migrationGuard);
  app.use('/api/agent', agentRouter);

  // Любая успешная запись через API обновляет интерфейсы администраторов по WebSocket
  app.use('/api', LiveService.middleware);

  // Public Health Check
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      uptime: process.uptime(),
      https: httpsActive(),
      timestamp: new Date().toISOString(),
    });
  });

  // Публичная статус-страница встроенного Uptime-мониторинга (доступна только если включена в настройках).
  // HTML и RSS регистрируются до раздачи SPA, чтобы /status не перехватывался fallback.
  registerPublicStatusRoutes(app);
  app.get('/api/uptime/public', (_req, res) => {
    const status = UptimeService.getPublicStatus();
    if (!status) return res.status(404).json({ error: 'Публичная статус-страница отключена' });
    res.setHeader('Cache-Control', 'no-cache');
    res.json(status);
  });

  // API для панелей партнёров (авторизация по партнёрскому токену, только HTTPS)
  app.use('/api/federation/v1', federationRouter);

  // Authentication routes (login, me, logout, change-password)
  app.use('/api/auth', authRouter);

  // Перенос панели на другой сервер (часть маршрутов — по коду переноса, остальные — для администратора)
  app.use('/api/migration', migrationRouter);

  // Клиентские ESM-бандлы установленных плагинов (same-origin для CSP, проверены SHA-256)
  app.get('/plugin-assets/:id/client.mjs', (req, res) => {
    const filePath = PluginRuntime.getClientBundlePath(String(req.params.id));
    if (!filePath) return res.status(404).type('text/plain').send('Plugin client bundle not found');
    res.setHeader('Cache-Control', 'no-cache');
    res.type('application/javascript; charset=utf-8').sendFile(filePath);
  });

  // Protected Admin API Routes
  const protectedApi = express.Router();
  protectedApi.use(requireAuth);
  protectedApi.use('/hosts', hostsRouter);
  protectedApi.use('/servers', serversRouter);
  protectedApi.use('/subscribers', subscribersRouter);
  protectedApi.use('/security', securityRouter);
  protectedApi.use('/settings', settingsRouter);
  protectedApi.use('/subscription-settings', subscriptionSettingsRouter);
  protectedApi.use('/partners', partnersRouter);
  protectedApi.use('/remote-panels', remotePanelsRouter);
  protectedApi.use('/probes', probesRouter);
  protectedApi.use('/bridges', bridgesRouter);
  protectedApi.use('/events', eventsRouter);
  protectedApi.use('/overview', overviewRouter);
  protectedApi.use('/telegram', telegramRouter);
  protectedApi.use('/notifications', notificationsRouter);
  protectedApi.use('/api-keys', apiKeysRouter);
  protectedApi.use('/backups', backupsRouter);
  protectedApi.use('/node-updates', nodeUpdatesRouter);
  protectedApi.use('/providers', providersRouter);
  protectedApi.use('/uptime', uptimeRouter);
  protectedApi.use('/metrics', metricsRouter);
  protectedApi.use('/version', versionRouter);
  protectedApi.use('/plugins', pluginsRouter);
  protectedApi.use('/p', PluginRuntime.router());
  protectedApi.use('/', clientsRouter);
  app.use('/api', protectedApi);

  // Unknown API routes must not fall through to the SPA
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Метод API не найден' });
  });

  if (clientDist) serveSpa(app, clientDist);
  app.use(errorHandler);
  return app;
}
