import { Router } from 'express';
import { db, getSetting } from '../db/index.js';
import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { listBackupOperations } from '../services/backup-operations.js';
import { UpdateService } from '../services/update.service.js';
import { BackupService } from '../services/backup.service.js';
import { ProviderService } from '../services/provider.service.js';
import { serviceInventory } from '../inventory/services.js';
import { HttpError, parseId } from '../utils/http.js';

export const overviewRouter = Router();

overviewRouter.get('/', (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin' || req.apiKey) throw new HttpError(403, 'Обзор доступен администратору');
  const backup = BackupService.getSettings();
  const hour = Math.floor(Date.now() / 3600000);
  const payments = ProviderService.list()
    .filter(item => item.next_due)
    .sort((a, b) => a.days_left! - b.days_left!)
    .slice(0, 6)
    .map(({ name, days_left, next_due, amount, currency, pay_month }) =>
      ({ name, days_left, next_due, amount, currency, annual: pay_month !== null }));
  res.json({
    hour,
    since: Number(getSetting('traffic_since')),
    traffic: db.prepare('SELECT hour,rx,tx FROM traffic_hours WHERE hour BETWEEN ? AND ? ORDER BY hour').all(hour - 719, hour),
    payments,
    monitors: db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE status='up') AS up
      FROM uptime_monitors WHERE enabled=1`).get(),
    backups: {
      enabled: getSetting('backup_enabled') === '1',
      last: getSetting('backup_last_run'),
      verified: backup.last_verified_at,
      failed: !!getSetting('backup_last_error'),
      verificationFailed: !!backup.last_verify_error || (backup.mirror && !!backup.mirror_status.last_verify_error),
    },
    services: serviceInventory(),
    service_inventory: 1,
  });
});

overviewRouter.get('/services/:id', (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin' || req.apiKey) throw new HttpError(403, 'Обзор доступен администратору');
  res.json(serviceInventory(Date.now(), parseId(req.params.id)));
});

overviewRouter.get('/operations', (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin' || req.apiKey) throw new HttpError(403, 'Операции доступны администратору');
  const update = UpdateService.operation();
  const items = [...listBackupOperations(), ...(update ? [update] : [])];
  res.json(items.sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running')
    || (Date.parse(b.started_at ?? '') || 0) - (Date.parse(a.started_at ?? '') || 0)));
});
