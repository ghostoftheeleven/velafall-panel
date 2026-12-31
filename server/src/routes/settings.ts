import { features } from '../features/index.js';
import { parseId } from '../utils/http.js';
import { recordSettings, listSettingsHistory, previewSettings, commentSettings, parseScope } from '../services/settings-history.js';
import { Router } from 'express';
import { getSetting, setSetting, transaction } from '../db/index.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { asyncHandler, HttpError } from '../utils/http.js';
import { buildDiagnosticsReport, getDatabaseStats, runDatabaseMaintenance } from '../services/diagnostics.service.js';
import { buildOpenApiSpec } from '../services/openapi.service.js';
import { PANEL_VERSION } from '../services/version.service.js';

export const settingsRouter = Router();

settingsRouter.use(requireAuth);

export interface PanelSettings {
  public_url: string;
  subscription_url?: string;
}

function readSettings(): PanelSettings {
  return {
    public_url: getSetting('public_url') || '',
    ...(features.subscriptionBase ? {subscription_url:features.subscriptionBase() || ''} : {}),
    ...features.settings?.read(),
  };
}

settingsRouter.get('/openapi.json', (_req, res) => {
  res.setHeader('X-API-Version', '1');
  res.json(buildOpenApiSpec(PANEL_VERSION));
});

settingsRouter.get('/diagnostics', (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin') throw new HttpError(403, 'Диагностический отчёт доступен только администратору');
  res.setHeader('X-API-Version', '1');
  res.json(buildDiagnosticsReport());
});

settingsRouter.get('/db/stats', (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin') throw new HttpError(403, 'Статистика БД доступна только администратору');
  res.json(getDatabaseStats());
});

settingsRouter.post('/db/maintenance', asyncHandler(async (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin') throw new HttpError(403, 'Обслуживание БД доступно только администратору');
  res.json(await runDatabaseMaintenance());
}));

settingsRouter.get('/', (_req, res) => {
  res.json(readSettings());
});

settingsRouter.use('/history', (req: AuthenticatedRequest, _res, next) => {
  if (req.user?.role !== 'admin' || req.apiKey) throw new HttpError(403, 'История доступна только администратору');
  next();
});
settingsRouter.get('/history/:scope', (req, res) => {
  res.json(listSettingsHistory(parseScope(req.params.scope)));
});
settingsRouter.get('/history/:scope/:id', (req, res) => {
  res.json(previewSettings(parseScope(req.params.scope), parseId(req.params.id)));
});
settingsRouter.put('/history/:scope/:id/comment', (req, res) => {
  commentSettings(parseScope(req.params.scope), parseId(req.params.id), req.body?.comment);
  res.json({ success: true });
});

settingsRouter.put('/', (req: AuthenticatedRequest, res) => {
  const body = req.body ?? {};
  // Сначала проверяются все поля, затем записываются вместе: отклонённый запрос ничего не меняет
  const updates: [string, string | null][] = [];

  if (body.public_url !== undefined) {
    const value = String(body.public_url).trim().replace(/\/+$/, '');
    if (value) {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new HttpError(400, 'Публичный адрес должен быть URL вида https://panel.example.com');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new HttpError(400, 'Допустимы только http:// и https://');
    }
    updates.push(['public_url', value || null]);
  }

  if (features.settings) {
    updates.push(...features.settings.updates(body));
  } else if (Object.keys(body).some(name => name !== 'public_url')) {
    throw new HttpError(409, 'Настройки недоступны без соответствующего плагина');
  }

  transaction(() => {
    const before = readSettings();
    for (const [key, value] of updates) setSetting(key, value);
    recordSettings('panel', req.user!.username, before, readSettings());
  });
  res.json(readSettings());
});
