import { changeGroupInterval, agentOperations, beginRollout, changeRollout, rolloutStatus } from '../services/agent-fleet.js';
import { hostHistory, setLimits } from '../monitoring/host-metrics.js';
import { activePlugins } from '../plugins/installed.js';
import { prepareAgentNode } from '../services/agent-node.js';
import { enqueueControl } from '../services/agent-controls.js';
import { EventService } from '../services/event.service.js';
import { Router, type RequestHandler } from 'express';
import { getBearerToken, type AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { RequestLimiter } from '../middleware/rate-limit.js';
import { getServingAgentFile, refreshAgentRelease, type AgentFileName } from '../services/agent-assets.js';
import { acceptHeartbeat, changeInterval, createInvitation, enrollAgent, listHosts, managementInstaller, revokeAgent, setServerLink } from '../services/agents.service.js';
import { configureWorker, pluginWorkers } from '../services/agent-tasks.js';
import { conversionStatus, startConversion, startSshUpgrade } from '../services/agent-conversion.js';
import { AgentJobs } from '../services/agent-jobs.js';
import { assertAgentHost, agentInventory, resolveAgentTarget } from '../services/agent-management.js';
import { LiveService } from '../services/live.service.js';
import { asyncHandler, HttpError, parseId } from '../utils/http.js';

export const agentRouter = Router();
export const hostsRouter = Router();

const requireHttps: RequestHandler = (req, res, next) => {
  if (!req.secure) throw new HttpError(403, 'Подключение агентов доступно только по HTTPS');
  res.set('Cache-Control', 'no-store');
  next();
};

function limitPerIp(requests: number): RequestHandler {
  const limiter = new RequestLimiter(requests, 60_000);
  return (req, res, next) => {
    const delay = limiter.consume(req.ip || 'unknown');
    if (delay) {
      res.set('Retry-After', String(Math.ceil(delay / 1000)));
      throw new HttpError(429, 'Слишком много запросов агента');
    }
    next();
  };
}

agentRouter.use(requireHttps);

agentRouter.post('/enroll', limitPerIp(30), (req, res) => {
  const enrollment = enrollAgent(req.body);
  LiveService.notify(['servers']);
  res.json(enrollment);
});

agentRouter.post('/heartbeat', limitPerIp(600), (req, res) => {
  res.json(acceptHeartbeat(getBearerToken(req), req.body));
});

const downloads = limitPerIp(20);
const assetRoutes: [string, AgentFileName][] = [
  ['/install.ps1', 'install.ps1'],
  ['/binaries/windows-amd64.exe', 'windows-amd64.exe'],
  ['/binaries/windows-arm64.exe', 'windows-arm64.exe'],
  ['/install.sh', 'install.sh'],
  ['/binaries/linux-amd64', 'linux-amd64'],
  ['/binaries/linux-arm64', 'linux-arm64'],
];
for (const [route, name] of assetRoutes) {
  agentRouter.get(route, downloads, (_req, res, next) => {
    res.type('application/octet-stream').sendFile(getServingAgentFile(name), { acceptRanges: false }, error => {
      if (!error) return;
      if (res.headersSent) res.destroy();
      else next(new HttpError(404, 'Файл агента недоступен'));
    });
  });
}

// После requireAuth: API-ключу может соответствовать синтетический администратор.
hostsRouter.use((req: AuthenticatedRequest, res, next) => {
  if (req.apiKey || req.user?.role !== 'admin') throw new HttpError(403, 'Требуется сеанс администратора');
  res.set('Cache-Control', 'no-store');
  next();
});

hostsRouter.get('/', (req, res) => {
  void refreshAgentRelease(req.query.refresh === '1').catch(() => {});
  res.json(listHosts());
});

hostsRouter.get('/operations', (_req, res) => {
  res.json({ items: agentOperations(), rollout: rolloutStatus() });
});

function confirmed(body: unknown, fields: string[]) {
  if (!body || typeof body !== 'object' || (body as { confirm?: boolean }).confirm !== true ||
      Object.keys(body).some(field => field !== 'confirm' && !fields.includes(field))) {
    throw new HttpError(400, 'Проверьте параметры и подтвердите операцию');
  }
}

hostsRouter.post('/interval', requireHttps, (req, res) => {
  confirmed(req.body, ['ids','intervalSeconds']);
  res.json(changeGroupInterval(req.body.ids, req.body.intervalSeconds));
});
hostsRouter.post('/rollout', requireHttps, limitPerIp(30), (req, res) => {
  confirmed(req.body, ['ids']);
  res.status(202).json(beginRollout(req.body.ids));
});
hostsRouter.post('/rollout/:id', requireHttps, limitPerIp(30), (req, res) => {
  confirmed(req.body, ['issued','action']);
  res.json(changeRollout(req.params.id, req.body.issued, req.body.action));
});

hostsRouter.get('/convert/:serverId', requireHttps, (req, res) => {
  res.json(conversionStatus(parseId(req.params.serverId)));
});

hostsRouter.post('/convert/:serverId', requireHttps, limitPerIp(20), (req, res) => {
  const automatic = req.body?.automatic;
  if (automatic !== undefined && typeof automatic !== 'boolean') throw new HttpError(400, 'automatic должен быть true или false');
  res.status(202).json(startConversion(parseId(req.params.serverId), req.body?.panelUrl, automatic === true));
});

hostsRouter.post('/invitations', requireHttps, limitPerIp(20), asyncHandler(async (req, res) => {
  res.status(201).json(await createInvitation(req.body, () => res.destroyed));
}));

hostsRouter.get('/:id/metrics', (req, res) => {
  res.json(hostHistory(parseId(req.params.id), req.query.range ?? '24h'));
});

hostsRouter.put('/:id/limits', (req, res) => {
  setLimits(parseId(req.params.id), req.body);
  res.json({ success: true });
});

hostsRouter.patch('/:id', (req, res) => {
  changeInterval(parseId(req.params.id), req.body.intervalSeconds);
  res.json({ success: true });
});

hostsRouter.put('/:id/servers/:serverId', (req, res) => {
  setServerLink(parseId(req.params.id), parseId(req.params.serverId), true);
  res.json({ success: true });
});

hostsRouter.delete('/:id/servers/:serverId', (req, res) => {
  setServerLink(parseId(req.params.id), parseId(req.params.serverId), false);
  res.json({ success: true });
});

hostsRouter.delete('/:id', (req, res) => {
  revokeAgent(parseId(req.params.id));
  res.json({ success: true });
});

hostsRouter.get('/:id/management', requireHttps, (req, res) => {
  const id = parseId(req.params.id);
  assertAgentHost(id);
  const installed = activePlugins();
  res.json({
    connected: AgentJobs.connected(id),
    helper: AgentJobs.managed(id),
    ...(AgentJobs.automatic(id) ? { autoPlugins: true } : {}),
    workers: pluginWorkers(id, installed),
    ...agentInventory(id, undefined, installed),
    jobs: AgentJobs.list(id),
  });
});

hostsRouter.put('/:id/servers/:serverId/worker', requireHttps, (req, res) => {
  const id = parseId(req.params.id);
  assertAgentHost(id);
  const { pluginId, enabled } = req.body ?? {};
  if (typeof pluginId !== 'string' || typeof enabled !== 'boolean') throw new HttpError(400, 'Укажите плагин и режим управления');
  configureWorker(id, parseId(req.params.serverId), pluginId, enabled);
  res.json({success: true});
});

hostsRouter.post('/:id/plugin-node', requireHttps, limitPerIp(60), (req: AuthenticatedRequest, res) => {
  const id = parseId(req.params.id);
  const { pluginId, address, confirm } = req.body ?? {};
  if (confirm !== true || typeof pluginId !== 'string' || (address !== undefined && typeof address !== 'string') ||
      Object.keys(req.body).some(key => !['pluginId','address','confirm'].includes(key))) {
    throw new HttpError(400,'Выберите плагин и подтвердите установку через агент');
  }
  const serverId = prepareAgentNode(id,pluginId,address);
  EventService.log('info','agent.plugin',`Администратор №${req.user?.id} выбрал агент №${id} для ${pluginId}`,{kind:'server',id:serverId});
  res.json({serverId});
});

hostsRouter.post('/:id/ssh-upgrade', requireHttps, limitPerIp(20), (req: AuthenticatedRequest, res) => {
  const id = parseId(req.params.id);
  if (req.body?.confirm !== true || !Number.isSafeInteger(req.body.serverId) || Object.keys(req.body).length !== 3) {
    throw new HttpError(400,'Выберите сервер и подтвердите обновление по SSH');
  }
  const job = startSshUpgrade(id,req.body.serverId,req.body.panelUrl);
  EventService.log('info','agent.update',`Обновление агента №${id} через SSH сервера №${req.body.serverId} запрошено администратором №${req.user?.id}`,{kind:'host',id});
  res.status(202).json(job);
});

hostsRouter.post('/:id/update', requireHttps, limitPerIp(30), (req: AuthenticatedRequest, res) => {
  const id = parseId(req.params.id);
  if (req.body?.confirm !== true || Object.keys(req.body).length !== 1) throw new HttpError(400, 'Подтвердите обновление агента');
  const job = enqueueControl(id,'update');
  EventService.log('info','agent.update','Обновление агента №' + id + ' запрошено администратором №' + req.user?.id, {kind:'host',id});
  LiveService.notify(['servers']);
  res.status(202).json({id:job.id,state:job.state});
});

hostsRouter.post('/:id/helper', requireHttps, limitPerIp(20), asyncHandler(async (req, res) => {
  const windows = req.body?.platform === 'windows';
  assertAgentHost(parseId(req.params.id), windows);
  res.json(await managementInstaller(req.body?.panelUrl, windows, req.body?.onlyUpdates === true));
}));

hostsRouter.post('/:id/jobs', requireHttps, (req, res) => {
  const id = parseId(req.params.id);
  assertAgentHost(id);
  const { serverId, pluginId, container, action } = req.body ?? {};
  if (!Number.isSafeInteger(serverId) || typeof pluginId !== 'string' || typeof container !== 'string' ||
      !resolveAgentTarget(id, serverId, pluginId, container)) throw new HttpError(409, 'Служба плагина недоступна');
  res.status(202).json(AgentJobs.enqueue(id, serverId, pluginId, action, container));
});
