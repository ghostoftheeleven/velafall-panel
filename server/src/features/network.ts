import './official.js';
// Only the full composition root loads these adapters. All lookups run after DB initialization.
import { features, type PanelFeatures } from './index.js';
import { assertExtensionRemovable, compatibilityHelpers, extensionPorts } from '../extensions/vpn/compatibility.js';
import { vpnServerRoutes, syncSelectedServers } from '../extensions/vpn/routes/servers.js';
import { assertEndpointFree, insertServer, serializeServer } from '../extensions/vpn/routes/server-store.js';
import { initializeAwg } from '../extensions/amneziawg/routes/servers.js';
import { initializeVless } from '../extensions/vless-reality/routes/servers.js';
import { scheduleExtensionTasks } from '../extensions/vpn/scheduler.js';
import { DEFAULT_VLESS_PORT, NODE_PROTOCOLS } from '../utils/vless-params.js';
import { AwgService } from '../services/awg.service.js';
import { db, getSetting } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import { ProbeService } from '../services/probe.service.js';
import { ProvisionService } from '../services/provision.service.js';
import { interruptSyncJobs } from '../services/sync-jobs.js';
import { FailoverService } from '../services/failover.service.js';
import { BridgeService } from '../services/bridge.service.js';
import { CdnService } from '../services/cdn.service.js';
import { subscriptionFreeze } from '../middleware/migration-guard.js';
import { clientsRouter } from '../routes/clients.js';
import { subscribersRouter } from '../routes/subscribers.js';
import { subscriptionRouter } from '../routes/subscription.js';
import { subscriptionSettingsRouter } from '../routes/subscription-settings.js';
import { cleanupFederationLimits, federationRouter } from '../routes/federation.js';
import { partnersRouter } from '../routes/partners.js';
import { remotePanelsRouter } from '../routes/remote-panels.js';
import { probesRouter } from '../routes/probes.js';
import { bridgesRouter } from '../routes/bridges.js';
import { nodeUpdatesRouter } from '../routes/node-updates.js';

const requestsProfile = (input: Record<string, unknown>) =>
  ['protocol', 'subnet', 'awg_port', 'agent_plugin_id', 'agent_host_id'].some(key => Object.hasOwn(input, key));

const network: Partial<PanelFeatures> = {
  handlesCreation: requestsProfile,
  handlesUpdate: requestsProfile,
  publicRoutes(app) { app.use('/sub', subscriptionFreeze, subscriptionRouter); },
  partnerRoutes(app) { app.use('/api/federation/v1', federationRouter); },
  routes(protectedApi) {
    protectedApi.use('/subscribers', subscribersRouter);
    protectedApi.use('/subscription-settings', subscriptionSettingsRouter);
    protectedApi.use('/partners', partnersRouter);
    protectedApi.use('/remote-panels', remotePanelsRouter);
    protectedApi.use('/probes', probesRouter);
    protectedApi.use('/bridges', bridgesRouter);
    protectedApi.use('/node-updates', nodeUpdatesRouter);
    protectedApi.use('/', clientsRouter);
  },
  serverRoutes: vpnServerRoutes,
  initialize() {
    interruptSyncJobs();
    ProvisionService.resetInterruptedInstalls();
  },
  maintenance: () => cleanupFederationLimits(),
  background: scheduler => scheduleExtensionTasks(scheduler.after, () => scheduler.stopped),
  renew: async () => { await CdnService.renewAll(); },
  subscriptionBase: () => FailoverService.subscriptionBaseUrl(),
  async onAddress(ip, steps) {
    // Вне SslService.exclusive: сверка резервного домена сама берёт эту очередь
    const bridges = db.prepare('SELECT id, name, status FROM bridges WHERE panel_forward = 1').all() as any[];
    if (bridges.length) {
      for (const b of bridges) {
        if (b.status === 'uninstalled') continue;
        const result = await BridgeService.requestApply(b.id);
        steps.push({ ok: result.success, title: `Мост «${b.name}»`, detail: result.success ? `пересылает панель на ${ip}` : `правила не применены: ${result.error}` });
      }
    }
    if (getSetting('failover_domain')) {
      await FailoverService.reconcile();
      // Пустой набор не публикуется намеренно; иначе опубликованные записи должны совпасть с нужными (ошибка могла остаться от прошлого раза)
      const desired = FailoverService.desiredIps();
      const published = FailoverService.status().published;
      const synced = desired.length === 0 || (desired.length === published.length && desired.every((a) => published.includes(a)));
      const error = getSetting('failover_error');
      steps.push({
        ok: synced,
        title: `Резервный домен ${getSetting('failover_domain')}`,
        detail: synced ? 'адреса обновлены' : (error ?? 'опубликованные записи не совпадают с нужными — проверьте резервный домен'),
      });
    }
  },
  helpers: compatibilityHelpers,
  ports: extensionPorts,
  beforeUninstall: assertExtensionRemovable,
  describe: server => serializeServer(server),
  protocolService: server => server.status === 'uninstalled' || !server.protocol ? undefined :
    server.protocol === 'vless' ? 'vless-reality' : 'amneziawg',
  installing: id => ProvisionService.isInstalling(id),
  syncSelected: syncSelectedServers,
  runProbes: () => ProbeService.startManualRun(),
  install(id, log) {
    if (db.prepare("SELECT 1 FROM servers WHERE id=? AND protocol=''").get(id)) {
      throw new HttpError(409, 'Сначала выберите протокол в рабочей области плагина');
    }
    return ProvisionService.installServer(id, log);
  },
  beforeDelete: server => BridgeService.requireNoCascade('server_id', server.id),
  newProtocolNode(protocol, name, host) {
    if (protocol !== 'awg' && protocol !== 'vless') throw new HttpError(409, 'Провайдер протокола недоступен');
    const port = protocol === 'vless' ? DEFAULT_VLESS_PORT : 51820;
    assertEndpointFree(host, port, protocol);
    return insertServer({ name, host, sshPort: 22, sshUser: 'root', sshPassword: null, sshKey: null,
      awgPort: port, subnet: protocol === 'vless' ? '' : '10.8.0.1/24', protocol });
  },
  prepareProtocol(server, protocol) {
    if (server.protocol !== '' || !NODE_PROTOCOLS.some(p => p === protocol) ||
        server.status !== 'uninstalled' || server.deployed_port != null || server.remote_panel_id ||
        db.prepare('SELECT 1 FROM clients WHERE server_id=?').get(server.id)) {
      throw new HttpError(409, 'Проверьте состояние сервера перед выбором протокола');
    }
    const keys = AwgService.generateKeyPair();
    const columns: Record<string, unknown> = {
      protocol, server_public_key: keys.publicKey, server_private_key: keys.privateKey,
    };
    if (protocol === 'vless') initializeVless({}, columns);
    else initializeAwg({}, columns);
    assertEndpointFree(server.host, Number(columns.awg_port), protocol as 'awg' | 'vless', server.id);
    // Only the explicit choice of a provider allocates keys and reserves its endpoint.
    db.prepare('UPDATE servers SET ' + Object.keys(columns).map(key => key + '=?').join(',') + ' WHERE id=?')
      .run(...Object.values(columns) as (string | number | null)[], server.id);
  },
};

Object.assign(features, network);
