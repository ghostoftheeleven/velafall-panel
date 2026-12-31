import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { configureWorker } from '../services/agent-tasks.js';
import { isServiceWorker } from '../services/service-workers.js';
import { managedServers } from '../services/agent-conversion.js';
import { Router } from 'express';
import { db, transaction } from '../db/index.js';
import { SshService } from '../services/ssh.service.js';
import { features } from '../features/index.js';
import { getServerCredentials } from '../services/server-credentials.js';
import { rebootServer } from '../inventory/reboot.js';
import { PluginRuntime } from '../services/plugin-runtime.service.js';
import { isExclusiveBusy } from '../services/provision-queue.js';
import { ServerMetricsService } from '../services/server-metrics.service.js';
import { PluginService } from '../services/plugin.service.js';
import { asyncHandler, HttpError, parseId } from '../utils/http.js';
import { LiveService } from '../services/live.service.js';
import { EventService } from '../services/event.service.js';
import { validateName, parseServerTags, normalizeServerTags, getServerOr404, getLocalServerOr404 } from './server-data.js';
import { serializeServer, selectServerWithCounts, listServers, createMachine, updateMachine, insertMachine, machineAddress } from '../inventory/machines.js';

export const serversRouter = Router();

export { parseServerTags, normalizeServerTags, serializeServer };

const hostFields = new Set(['name','host','ssh_port','ssh_user','ssh_key','ssh_password','auth_type','reset_host_key','tags','country']);
function requireMachineInput(input: Record<string,unknown>) {
  if (Object.keys(input).some(key => !hostFields.has(key) && !(key === 'protocol' && !input[key]))) {
    throw new HttpError(409, 'Для параметров сервиса установите соответствующий плагин');
  }
}

// Common machine lifecycle runs without an extension. Explicit profiles retain their legacy routes.
serversRouter.post('/', (req: AuthenticatedRequest, res, next) => {
  const data = req.body ?? {};
  // Older clients can bind an ordinary service via POST /servers as well.
  // Never send that request to a protocol provider, even if one is active.
  if (typeof data.agent_plugin_id === 'string' && isServiceWorker(data.agent_plugin_id)) {
    if (!req.secure || req.apiKey || req.user?.role !== 'admin') throw new HttpError(403, 'Требуется сеанс администратора по HTTPS');
    if (!Number.isSafeInteger(data.agent_host_id) || data.ssh_password || data.ssh_key || data.protocol) {
      throw new HttpError(400, 'Выберите агента и плагин без передачи данных SSH');
    }
    const id = transaction(() => {
      if (!db.prepare('SELECT 1 FROM hosts WHERE id=? AND revoked_at IS NULL').get(data.agent_host_id)) {
        throw new HttpError(404, 'Агент не найден');
      }
      const created = insertMachine({name:validateName(data.name), host:machineAddress(data.host), agentId:data.agent_host_id});
      configureWorker(data.agent_host_id, created, data.agent_plugin_id, true);
      return created;
    });
    EventService.log('info', 'server.created', 'Добавлен сервер «' + data.name + '»', { kind:'server',id });
    return res.status(201).json(serializeServer(selectServerWithCounts(id)));
  }
  if (features.handlesCreation?.(data)) return next();
  if (data.protocol || data.agent_host_id != null) throw new HttpError(409, 'Провайдер протокола недоступен');
  if (!features.handlesCreation) requireMachineInput(data);
  const id = createMachine(data);
  const server = serializeServer(selectServerWithCounts(id));
  EventService.log('info', 'server.created', 'Добавлен сервер «' + data.name + '»', { kind: 'server', id });
  res.status(201).json(server);
});

serversRouter.put('/:id', (req, res, next) => {
  const id = parseId(req.params.id);
  const row = getLocalServerOr404(id);
  const body = req.body ?? {};
  if (row.protocol) {
    if (features.serverRoutes && features.supports?.(row.protocol) !== false) return next();
    // An inactive draft must not prevent a machine rename or SSH credential rotation.
    if (Object.keys(body).some(k => !hostFields.has(k) || (k === 'host' && body.host !== row.host))) {
      throw new HttpError(409, 'Для изменения профиля нужен его плагин');
    }
  }
  if (isExclusiveBusy(id)) throw new HttpError(409, 'Дождитесь окончания операции');
  if (features.handlesUpdate?.(body)) {
    if (!features.prepareProtocol || typeof body.protocol !== 'string' || Object.keys(body).length !== 1) {
      throw new HttpError(400, 'Сначала выберите профиль сервера');
    }
    features.prepareProtocol(row, body.protocol);
  } else {
    if (body.protocol) throw new HttpError(409, 'Провайдер протокола недоступен');
    if (!features.handlesUpdate) requireMachineInput(body);
    updateMachine(row, body);
  }
  EventService.log('info', 'server.updated', 'Изменены настройки сервера №' + id, { kind: 'server', id });
  res.json(serializeServer(selectServerWithCounts(id)));
});

serversRouter.delete('/:id', asyncHandler(async (req, res, next) => {
  const id = parseId(req.params.id);
  const row = getLocalServerOr404(id);
  res.once('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) PluginRuntime.forgetNode(id);
  });
  if (row.protocol) {
    if (!features.serverRoutes || features.supports?.(row.protocol) === false) throw new HttpError(409, 'Для удаления нужен провайдер установленного профиля');
    return next();
  }
  if (isExclusiveBusy(id)) throw new HttpError(409, 'Дождитесь окончания операции');
  features.beforeDelete?.(row);
  if (req.query.teardown === '1') {
    try { await PluginRuntime.runNodeTeardowns(row); }
    catch (error) { if (req.query.force !== '1') throw error; }
  }
  const fresh = getLocalServerOr404(id);
  if (fresh.protocol || isExclusiveBusy(id)) throw new HttpError(409, 'Состояние сервера изменилось');
  features.beforeDelete?.(fresh);
  db.prepare('DELETE FROM servers WHERE id=?').run(id);
  EventService.log('info', 'server.deleted', 'Удалён сервер «' + row.name + '»', { kind: 'server', id });
  res.json({ success: true });
}));

// Keep /operations ahead of /:id. No feature router is mounted in a standalone build.
serversRouter.use((req, res, next) => features.serverRoutes ? features.serverRoutes(req, res, next) : next());

// GET all servers (опциональная фильтрация по ?tag=...)
serversRouter.get('/', (req, res) => {
  const managed = managedServers();
  const serialized = listServers().map(server => ({ ...server, agent_managed: managed.has(server.id) }));
  const tagFilter = typeof req.query.tag === 'string' ? req.query.tag.trim().toLowerCase() : '';
  if (tagFilter) {
    return res.json(serialized.filter((s) => s.tags.some((t) => t.toLowerCase() === tagFilter)));
  }
  res.json(serialized);
});

// Массовые операции над выбранными серверами: синхронизация, теги, запуск проб
serversRouter.post('/bulk', asyncHandler(async (req, res) => {
  const body = req.body ?? {};
  const action = body.action;
  if (!['sync', 'add_tag', 'remove_tag', 'probe'].includes(action)) {
    throw new HttpError(400, 'Неизвестное групповое действие (допустимо: sync, add_tag, remove_tag, probe)');
  }
  if (action === 'probe') {
    if (!features.runProbes) throw new HttpError(409, 'Проверки недоступны');
    features.runProbes();
    return res.json({ success: true, action: 'probe' });
  }
  if (!Array.isArray(body.server_ids) || body.server_ids.length === 0 || body.server_ids.length > 100) {
    throw new HttpError(400, 'Укажите от 1 до 100 ID серверов');
  }
  const serverIds: number[] = [...new Set<number>(body.server_ids.map((id: unknown) => parseId(String(id))))];

  if (action === 'add_tag' || action === 'remove_tag') {
    const [tag] = normalizeServerTags([body.tag]);
    if (!tag) throw new HttpError(400, 'Укажите непустой тег');
    const tagLower = tag.toLowerCase();
    const updatedIds: number[] = [];
    transaction(() => {
      for (const id of serverIds) {
        const row = db.prepare('SELECT id, tags FROM servers WHERE id = ?').get(id) as { id: number; tags: string | null } | undefined;
        if (!row) continue;
        const current = parseServerTags(row.tags);
        const next = action === 'add_tag'
          ? normalizeServerTags([...current, tag])
          : current.filter((t) => t.toLowerCase() !== tagLower);
        db.prepare('UPDATE servers SET tags = ? WHERE id = ?').run(JSON.stringify(next), id);
        updatedIds.push(id);
      }
    });
    LiveService.notify(['servers']);
    return res.json({ success: true, action, tag, updated_ids: updatedIds });
  }

  if (!features.syncSelected) throw new HttpError(409, 'Синхронизация недоступна');
  res.json(await features.syncSelected(serverIds));
}));

// Обновление тегов отдельного сервера
serversRouter.put('/:id/tags', (req, res) => {
  const id = parseId(req.params.id);
  getServerOr404(id);
  const tags = normalizeServerTags(req.body?.tags);
  db.prepare('UPDATE servers SET tags = ? WHERE id = ?').run(JSON.stringify(tags), id);
  LiveService.notify(['servers']);
  res.json({ ...serializeServer(selectServerWithCounts(id)), agent_managed: managedServers().has(id) });
});

// GET comparison of resource metrics for several local servers (registered before /:id)
serversRouter.get('/metrics/compare', (req, res) => {
  const rangeParam = typeof req.query.range === 'string' ? req.query.range : '24h';
  if (!ServerMetricsService.isValidRange(rangeParam)) {
    throw new HttpError(400, 'Недопустимый период: используйте 1h, 6h, 24h, 7d, 30d или 1y');
  }
  const rawIds = req.query.ids;
  const ids: number[] = [];
  if (rawIds !== undefined) {
    if (typeof rawIds !== 'string') {
      throw new HttpError(400, 'Недопустимый список серверов: ids должен содержать положительные целые числа через запятую');
    }
    if (rawIds.trim()) {
      for (const part of rawIds.split(',')) {
        const id = Number(part.trim());
        if (!Number.isInteger(id) || id <= 0) {
          throw new HttpError(400, 'Недопустимый список серверов: ids должен содержать положительные целые числа через запятую');
        }
        ids.push(id);
      }
    }
  }
  res.json(ServerMetricsService.compare(ids, rangeParam));
});

// GET single server
serversRouter.get('/:id', (req, res) => {
  const id = parseId(req.params.id);
  getServerOr404(id);
  res.json({ ...serializeServer(selectServerWithCounts(id)), agent_managed: managedServers().has(id) });
});

// GET server resource metrics history (CPU, RAM, disk, swap, uptime)
serversRouter.get('/:id/metrics', (req, res) => {
  const server = getServerOr404(parseId(req.params.id));
  const rangeParam = typeof req.query.range === 'string' ? req.query.range : '24h';
  if (!ServerMetricsService.isValidRange(rangeParam)) {
    throw new HttpError(400, 'Недопустимый период: используйте 1h, 6h, 24h, 7d, 30d или 1y');
  }
  if (server.remote_panel_id) {
    res.json({
      range: rangeParam,
      granularity: ServerMetricsService.granularityFor(rangeParam),
      latest: null,
      points: [],
      summary: ServerMetricsService.emptySummary(),
      forecast: ServerMetricsService.emptyForecast(),
    });
    return;
  }
  res.json(ServerMetricsService.history(server.id, rangeParam));
});

// Декларативные Docker-плагины на ноде (из официального или сторонних репозиториев)
serversRouter.get('/:id/plugins', (req, res) => {
  const server = getServerOr404(parseId(req.params.id));
  res.json(PluginService.listServerPlugins(server.id));
});

serversRouter.post('/:id/plugins/:pluginId', asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  getLocalServerOr404(id);
  const inputs = req.body && typeof req.body === 'object' ? (req.body as { inputs?: unknown }).inputs : undefined;
  res.json(await PluginService.installOnServer(id, String(req.params.pluginId), inputs));
}));

serversRouter.post('/:id/plugins/:pluginId/restart', asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  getLocalServerOr404(id);
  res.json(await PluginService.restartOnServer(id, String(req.params.pluginId)));
}));

serversRouter.post('/:id/plugins/:pluginId/update', asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  getLocalServerOr404(id);
  res.json(await PluginService.updateOnServer(id, String(req.params.pluginId)));
}));

serversRouter.get('/:id/plugins/:pluginId/logs', asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  getLocalServerOr404(id);
  const rawTail = typeof req.query.tail === 'string' ? Number(req.query.tail) : 100;
  res.json(await PluginService.logsOnServer(id, String(req.params.pluginId), rawTail));
}));

serversRouter.post('/:id/plugins/:pluginId/check', asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  getLocalServerOr404(id);
  res.json(await PluginService.checkOnServer(id, String(req.params.pluginId)));
}));

serversRouter.delete('/:id/plugins/:pluginId', asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  getLocalServerOr404(id);
  await PluginService.removeFromServer(id, String(req.params.pluginId));
  res.json({ success: true });
}));

// Страна — локальная метка карты, в том числе для нод партнёров.
serversRouter.put('/:id/country', (req, res) => {
  const id = parseId(req.params.id);
  const server = getServerOr404(id);
  const value: unknown = req.body?.country;
  const country = typeof value === 'string' ? value.trim().toUpperCase() : value;
  if (country !== null && (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country))) {
    throw new HttpError(400, 'Укажите двухбуквенный код страны или очистите поле');
  }
  if (server.country !== country) {
    db.prepare('UPDATE servers SET country = ? WHERE id = ?').run(country, id);
    EventService.log('info', 'server.updated', `Изменена страна ноды «${server.name}»`, { kind: 'server', id });
  }
  res.json({ ...serializeServer(selectServerWithCounts(id)), agent_managed: managedServers().has(id) });
});

// POST test SSH connection
serversRouter.post('/:id/test-ssh', asyncHandler(async (req, res) => {
  const server = getLocalServerOr404(parseId(req.params.id));
  const result = await SshService.testConnection(getServerCredentials(server));
  res.json(result);
}));

// POST reboot server OS via SSH
serversRouter.post('/:id/reboot', asyncHandler(async (req, res) => {
  const id = parseId(req.params.id);
  getLocalServerOr404(id);
  if (features.installing?.(id)) throw new HttpError(409, 'Дождитесь окончания установки');
  const result = await rebootServer(id);
  if (!result.success) {
    throw new HttpError(502, `Не удалось перезагрузить ноду: ${result.error || 'неизвестная ошибка'}`);
  }
  res.json({ success: true, message: 'Команда перезагрузки отправлена на ноду' });
}));
