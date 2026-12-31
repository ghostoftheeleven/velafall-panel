import { features } from '../features/index.js';
import { parseId } from '../utils/http.js';
import { recordSettings, listSettingsHistory, previewSettings, commentSettings, parseScope } from '../services/settings-history.js';
import { Router } from 'express';
import net from 'node:net';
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
  /** База ссылок подписок: резервный домен (FailoverService), если включён, иначе пусто — ссылки от public_url */
  subscription_url: string;
  client_dns: string;
  client_mtu: number;
}

function readSettings(): PanelSettings {
  return {
    public_url: getSetting('public_url') || '',
    subscription_url: features.subscriptionBase?.() || '',
    client_dns: getSetting('client_dns') || '1.1.1.1, 8.8.8.8',
    client_mtu: Number(getSetting('client_mtu')) || 1280,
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

  if (body.client_dns !== undefined) {
    const servers = String(body.client_dns).split(',').map((s) => s.trim()).filter(Boolean);
    if (servers.length === 0 || servers.length > 4 || servers.some((s) => !net.isIP(s))) {
      throw new HttpError(400, 'DNS: от 1 до 4 IP-адресов через запятую');
    }
    updates.push(['client_dns', servers.join(', ')]);
  }

  if (body.client_mtu !== undefined) {
    const mtu = Number(body.client_mtu);
    if (!Number.isInteger(mtu) || mtu < 576 || mtu > 1500) throw new HttpError(400, 'MTU должен быть от 576 до 1500');
    updates.push(['client_mtu', String(mtu)]);
  }

  transaction(() => {
    const before = readSettings();
    for (const [key, value] of updates) setSetting(key, value);
    recordSettings('panel', req.user!.username, before, readSettings());
  });
  res.json(readSettings());
});
