import { clientModule } from '../plugins/modules.js';
import { Router } from 'express';
import { PluginService } from '../services/plugin.service.js';
import { PluginRuntime } from '../services/plugin-runtime.service.js';
import { asyncHandler } from '../utils/http.js';
import type { AuthenticatedRequest } from '../middleware/auth.middleware.js';

export const pluginsRouter = Router();

function sanitizePluginForNonAdmin<T extends {
  docker?: { script_url?: string };
  runtime?: { server_url?: string; client_url?: string; module?: unknown; worker?: unknown };
}>(plugin: T): T {
  const copy = { ...plugin };
  if (copy.docker) {
    const { script_url: _scriptUrl, ...docker } = copy.docker;
    copy.docker = docker as typeof copy.docker;
  }
  if (copy.runtime) {
    const { server_url: _serverUrl, client_url: _clientUrl, module: _module, worker: _worker, ...runtime } = copy.runtime;
    copy.runtime = runtime as typeof copy.runtime;
  }
  return copy;
}

function visiblePlugin<T extends Parameters<typeof sanitizePluginForNonAdmin>[0]>(req: AuthenticatedRequest, plugin: T): T {
  return req.user?.role === 'admin' ? plugin : sanitizePluginForNonAdmin(plugin);
}

pluginsRouter.get('/compatibility', (req, res) => {
  res.json(PluginService.checkRequirements(String(req.query.target ?? '')));
});

// Каталог плагинов, список репозиториев и активные ID (доступен и гостю — секретов нет;
// адреса сторонних репозиториев гостю скрываются: в них могут быть токены доступа)
pluginsRouter.get('/', (req: AuthenticatedRequest, res) => {
  const { catalog, repos, installed_ids } = PluginService.getCatalogOverview();
  res.json({
    catalog: catalog.map((plugin) => visiblePlugin(req, plugin)),
    repos: req.user?.role !== 'admin' ? repos.map((r) => ({ ...r, url: null })) : repos,
    installed_ids,
    module: clientModule(),
  });
});

pluginsRouter.get('/widgets', asyncHandler(async (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Виджеты плагинов доступны только администратору' });
  }
  res.json({ widgets: await PluginRuntime.getDashboardWidgets() });
}));

// Страничка одного плагина с полной историей версий
pluginsRouter.get('/:id', (req: AuthenticatedRequest, res) => {
  res.json(visiblePlugin(req, PluginService.getPlugin(String(req.params.id))));
});

// Проверка здоровья, история версий и откат runtime-плагина (Plugin SDK v6)
pluginsRouter.get('/:id/health', asyncHandler(async (req, res) => {
  res.json(await PluginRuntime.checkPluginHealth(String(req.params.id)));
}));

pluginsRouter.get('/:id/history', (req, res) => {
  res.json(PluginService.listVersionHistory(String(req.params.id)));
});

pluginsRouter.post('/:id/rollback', asyncHandler(async (req, res) => {
  res.json(await PluginService.rollbackVersion(String(req.params.id), String(req.body?.version ?? '')));
}));

// Установить или обновить плагин из каталога
pluginsRouter.post('/:id/install', asyncHandler(async (req, res) => {
  res.json(await PluginService.installPlugin(String(req.params.id)));
}));

// Отключить/удалить плагин из панели
pluginsRouter.delete('/:id', asyncHandler(async (req, res) => {
  await PluginService.uninstallPlugin(String(req.params.id));
  res.json({ success: true });
}));

// Сторонние репозитории плагинов
pluginsRouter.post('/repos', asyncHandler(async (req, res) => {
  const repo = await PluginService.addRepo(req.body?.url);
  res.status(201).json(repo);
}));

pluginsRouter.post('/repos/:repoId/sync', asyncHandler(async (req, res) => {
  res.json(await PluginService.syncRepo(String(req.params.repoId)));
}));

pluginsRouter.delete('/repos/:repoId', (req, res) => {
  PluginService.deleteRepo(String(req.params.repoId));
  res.json({ success: true });
});
