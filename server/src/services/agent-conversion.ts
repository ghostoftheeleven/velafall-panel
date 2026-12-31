import { heartbeatOnline } from '../monitoring/heartbeat.js';
import { workerPin } from './service-workers.js';
import { inspectWindows, windowsCommand } from './agent-windows-installer.js';
import { compareVersions } from './version.service.js';
import { needsLegacyUpgrade, sshUpgrades, upgradingViaSsh, type UpgradeProgress } from './agent-upgrade-state.js';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { db, transaction } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import { HttpError } from '../utils/http.js';
import { shellQuote } from '../utils/net.js';
import { trackActivity } from './activity.js';
import { AgentJobs } from './agent-jobs.js';
import { setWorkerTransport, workerForProtocol } from './agent-tasks.js';
import { prepareSshUpgradeInstaller, conversionInstaller, issueInvitation, validateOrigin } from './agents.service.js';
import { EventService } from './event.service.js';
import { LiveService } from './live.service.js';
import { MigrationService } from './migration.service.js';
import { isExclusiveBusy, runExclusive } from './provision-queue.js';
import { getServerCredentials } from './server-credentials.js';
import { HostKeyMismatchError, SshService, type SshExecFn } from './ssh.service.js';

interface Progress {
  state: 'idle' | 'running' | 'succeeded' | 'failed';
  message: string;
}
const conversions = new Map<number, Progress>();
const activeHosts = new Set<number>();

function readServer(id: number) {
  const row = db.prepare('SELECT * FROM server_records WHERE id=? AND remote_panel_id IS NULL').get(id) as ServerRow | undefined;
  if (!row) throw new HttpError(404, 'Локальный сервер не найден');
  return row;
}

// A plain SSH server has no protocol worker to enable. A monitoring-only
// association must never be treated as conversion of an installed plugin.
export function managedServers() {
  const rows = db.prepare(`SELECT s.id FROM server_inventory i JOIN server_records s ON s.id=i.server_id JOIN hosts h ON h.id=i.agent_id
    WHERE h.kind='agent' AND h.revoked_at IS NULL AND s.remote_panel_id IS NULL AND
    (s.agent_plugin_id IS NOT NULL OR (s.deployed_port IS NULL AND h.management_enabled=1))`).all();
  return new Set(rows.map(row => Number(row.id)));
}

export function conversionStatus(id: number): Progress {
  readServer(id);
  const job = conversions.get(id);
  if (job?.state === 'running') return job;
  if (managedServers().has(id)) return {state:'succeeded',message:'Агент подключён, данные SSH сохранены'};
  return job?.state === 'failed' ? job : {state:'idle', message:''};
}

function ensureCurrent(server: ServerRow) {
  const row = readServer(server.id);
  if (MigrationService.isBackgroundPaused()) throw new HttpError(423, 'Панель переносится');
  for (const field of ['host', 'ssh_port', 'ssh_user', 'ssh_key', 'ssh_password', 'host_id',
    'protocol', 'agent_plugin_id', 'deployed_port', 'container_name'] as const) {
    if (server[field] !== row[field]) throw new HttpError(409, 'Настройки сервера изменились. Проверьте их перед повтором.');
  }
  if (row.status === 'installing') throw new HttpError(409, 'Дождитесь окончания установки');
}

// Check an existing registration on the same SSH connection. Only its digest
// and numeric id leave the machine. Never select a host by IP or hostname.
const inspect = `set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
test -d /run/systemd/system
command -v curl >/dev/null
if test ! -e /var/lib/velafall-agent/agent.json; then echo new; exit 0; fi
test -f /etc/velafall-agent.installed
runuser -u velafall-agent -- /usr/bin/python3 -I -c 'import json, hashlib, sys
with open("/var/lib/velafall-agent/agent.json") as f: data=json.load(f)
if data["panel"] != sys.argv[1]: sys.exit(42)
print(data["id"], hashlib.sha256(data["secret"].encode()).hexdigest())' "$1"`;

async function establish(server: ServerRow, origin: string, exec: SshExecFn, sudo: string,
  register: string, progress: Progress, pluginId: string | undefined, automatic: boolean): Promise<number> {
  const check = await exec(sudo + 'bash -c ' + shellQuote(inspect) + ' velafall ' + shellQuote(origin), {timeoutMs: 20000, maxOutputBytes:4096});
  if (check.code === 42) throw new HttpError(409, 'Агент настроен на другой адрес панели. Регистрация сохранена.');
  if (check.code !== 0) throw new HttpError(409, 'Проверьте systemd, curl, Python 3 и доступ root или sudo без пароля');
  if ((pluginId || automatic) && (await exec('test -x /usr/bin/python3')).code !== 0) throw new HttpError(409, 'Для исполнителя требуется Python 3');
  ensureCurrent(server);
  const match = /^(\d+) ([0-9a-f]{64})$/.exec(check.stdout.trim());
  if (match && Number(match[1]) > 0) {
    const id = Number(match[1]);
    const host = db.prepare("SELECT 1 FROM hosts WHERE id=? AND secret_hash=? AND kind='agent' AND revoked_at IS NULL").get(id, match[2]);
    if (!host || (server.host_id && server.host_id !== id)) throw new HttpError(409, 'Регистрация агента не соответствует серверу. Проверьте привязку.');
    return id;
  }
  if (server.host_id || (!match && check.stdout.trim() !== 'new')) throw new HttpError(409, 'Не удалось подтвердить привязку существующего агента');
  progress.message = 'Установка и регистрация агента';
  const {token} = issueInvitation(server.name);
  const hash = createHash('sha256').update(token).digest('hex');
  try {
    // An interrupted registration may have reached the panel before the node
    // saved its id. The enrollment endpoint still requires the original secret.
    if (match) db.prepare(`UPDATE agent_invitations SET host_id=(
      SELECT id FROM hosts WHERE kind='agent' AND secret_hash=? AND revoked_at IS NULL
    ) WHERE token_hash=?`).run(match[2], hash);
    const result = await exec(register, {input: token + '\n', timeoutMs: 330000, maxOutputBytes: 65536});
    const invite = db.prepare('SELECT host_id FROM agent_invitations WHERE token_hash=?').get(hash);
    if (result.code !== 0 || !invite?.host_id) throw new HttpError(502, 'Регистрация не завершена. Проверьте доступность HTTPS-адреса панели и доверие к сертификату на ноде.');
    return Number(invite.host_id);
  } finally {
    db.prepare('DELETE FROM agent_invitations WHERE token_hash=?').run(hash);
  }
}

async function convert(server: ServerRow, origin: string, pluginId: string | undefined, progress: Progress, automatic: boolean) {
  const installer = await conversionInstaller(origin, automatic);
  ensureCurrent(server);
  progress.message = 'Проверка SSH и регистрации на ноде';
  const credentials = getServerCredentials(server);
  const sudo = SshService.sudo(credentials);
  await SshService.withConnection(credentials, async exec => {
    const id = await establish(server, origin, exec, sudo, installer.register, progress, pluginId, automatic);
    if (activeHosts.has(id)) throw new HttpError(409, 'На этой машине уже идёт перевод на агент');
    activeHosts.add(id);
    try {
      ensureCurrent(server);
      if (db.prepare("SELECT 1 FROM agent_jobs WHERE host_id=? AND (state IN ('queued','running') OR (state='unknown' AND expires_at>?))")
        .get(id, Date.now())) throw new HttpError(409, 'Дождитесь завершения заданий агента');
      if (pluginId && db.prepare('SELECT 1 FROM server_records WHERE host_id=? AND agent_plugin_id=? AND id<>?').get(id, pluginId, server.id)) {
        throw new HttpError(409, 'Исполнитель уже назначен другому серверу');
      }
      const ready = () => AgentJobs.connected(id) && AgentJobs.managed(id) && (!pluginId || AgentJobs.supports(id, pluginId)) &&
        (!automatic || AgentJobs.automatic(id));
      if (AgentJobs.automatic(id) && pluginId && AgentJobs.connected(id) && !AgentJobs.supports(id,pluginId)) {
        throw new HttpError(409, 'Плагин недоступен на машине. Проверьте локальный запрет.');
      }
      if (!ready()) {
        progress.message = 'Включение службы управления';
        if ((await exec(installer.manage, {timeoutMs:330000, maxOutputBytes:65536})).code !== 0) {
          throw new HttpError(502, 'Не удалось включить управление. Проверьте службы velafall-agent и velafall-agent-helper на ноде.');
        }
        if (pluginId && !automatic && !AgentJobs.automatic(id)) {
          ensureCurrent(server);
          progress.message = 'Установка исполнителя плагина';
          const pin = workerPin(pluginId);
          const args = [pluginId, pin.sha256, pin.commit].map(shellQuote).join(' ');
          const result = await exec(sudo + '/usr/local/bin/velafall-agent-helper enable-plugin ' + args, {timeoutMs:90000, maxOutputBytes:65536});
          if (result.code !== 0) throw new HttpError(502, 'Исполнитель не установлен. Проверьте Python 3 и доступ ноды к raw.githubusercontent.com.');
        }
      }
      progress.message = 'Ожидание подтверждения по WSS';
      const deadline = Date.now() + 75000;
      while (!ready()) {
        if (Date.now() >= deadline) throw new HttpError(504, 'Нет подтверждения агента. Проверьте WSS на /api/agent/ws.');
        if (!db.prepare('SELECT 1 FROM hosts WHERE id=? AND revoked_at IS NULL').get(id)) throw new HttpError(409, 'Регистрация агента отозвана');
        await sleep(500);
      }
      transaction(() => {
        ensureCurrent(server);
        db.prepare('UPDATE servers SET host_id=? WHERE id=?').run(id, server.id);
        if (pluginId) setWorkerTransport(id, server.id, pluginId, true);
      });
    } finally { activeHosts.delete(id); }
  });
}

export function startConversion(id: number, panelUrl: unknown, automatic: boolean): Progress {
  const origin = validateOrigin(panelUrl);
  const server = readServer(id);
  if ((server.host_id && upgradingViaSsh(server.host_id)) || conversions.get(id)?.state === 'running' || isExclusiveBusy(id)) throw new HttpError(409, 'На сервере уже выполняется операция');
  if (!server.ssh_key && !server.ssh_password) throw new HttpError(409, 'Нет данных SSH');
  if (managedServers().has(id)) throw new HttpError(409, 'Сервер уже переведён на агент');
  ensureCurrent(server);
  const pluginId = server.deployed_port != null ? workerForProtocol(server.protocol) : undefined;
  if (server.deployed_port != null && !pluginId) throw new HttpError(409, 'Установите и включите официальный плагин протокола ноды');
  const job: Progress = {state:'running',message:'Подготовка проверенной сборки агента'};
  conversions.set(id, job);
  void trackActivity(() => runExclusive(id, () => convert(server, origin, pluginId, job, automatic))).then(() => {
    job.state = 'succeeded';
    job.message = 'Агент подключён, данные SSH сохранены';
  }, error => {
    job.state = 'failed';
    // No remote stdout/stderr, tokens or SSH library diagnostics in API and logs.
    job.message = error instanceof HttpError ? error.message : error instanceof HostKeyMismatchError ?
      'Изменился ключ SSH-хоста. Проверьте подлинность сервера.' : 'Не удалось выполнить операцию по SSH. Проверьте подключение и права.';
  }).finally(() => {
    const cleanup = setTimeout(() => { if (conversions.get(id) === job) conversions.delete(id); }, 3600000);
    cleanup.unref();
    LiveService.notify(['servers']);
    EventService.log(job.state === 'succeeded' ? 'info' : 'warning', 'server.updated',
      'Перевод на агент. ' + job.message, {kind:'server',id});
  }).catch(() => console.error('[Agent] Не удалось записать итог перевода на агент'));
  return job;
}

// The 1.4.0 agent cannot request its own replacement. Only use an explicitly
// selected SSH association and never create a new registration on this path.
function upgradeTarget(server: ServerRow, hostId: number) {
  ensureCurrent(server);
  if (server.host_id !== hostId || (!server.ssh_key && !server.ssh_password)) {
    throw new HttpError(409, 'Выберите привязанный сервер с сохранёнными данными SSH');
  }
  const host = db.prepare(`SELECT secret_hash,agent_release,agent_updating,last_seen,interval_seconds,desired_revision,applied_revision,
    json_extract(metrics_json,'$.version') AS version,json_extract(metrics_json,'$.platform') AS platform
    FROM hosts WHERE id=? AND kind='agent' AND revoked_at IS NULL`).get(hostId);
  if (!host) throw new HttpError(404,'Агент не найден');
  if (!needsLegacyUpgrade(host.version ? String(host.version) : undefined, host.agent_release ? String(host.agent_release) : null)) {
    throw new HttpError(409,'Этот способ доступен только для агентов версии 1.4.0–1.5.x');
  }
  if (!heartbeatOnline(host)) {
    throw new HttpError(409,'Дождитесь подключения агента');
  }
  if (host.agent_updating || db.prepare(`SELECT 1 FROM agent_jobs WHERE host_id=? AND
    (state IN ('queued','running') OR (state='unknown' AND expires_at>?)) UNION ALL
    SELECT 1 FROM agent_controls WHERE host_id=? AND finished_at IS NULL AND expires_at>?`)
    .get(hostId,Date.now(),hostId,Date.now())) throw new HttpError(409,'Дождитесь завершения заданий агента');
  return {windows:host.platform === 'windows', digest:host.secret_hash};
}

async function upgradeRegistered(server: ServerRow, hostId: number, origin: string, job: UpgradeProgress) {
  const target = upgradeTarget(server,hostId);
  const { command: installer, release: targetRelease } = await prepareSshUpgradeInstaller(origin,target.windows);
  upgradeTarget(server,hostId);
  const credentials = getServerCredentials(server);
  job.message = 'Проверка SSH и регистрации агента';
  await SshService.withConnection(credentials,async exec => {
    const checked = target.windows ? await windowsCommand(exec,inspectWindows(origin),20000)
      : await exec(SshService.sudo(credentials)+'bash -c '+shellQuote(inspect)+' velafall '+shellQuote(origin),
        {timeoutMs:20000,maxOutputBytes:4096});
    if (checked.code === 42) throw new HttpError(409,'Адрес панели отличается от указанного при регистрации агента');
    if (checked.code !== 0) throw new HttpError(409,target.windows
      ? 'Проверьте PowerShell и права администратора SSH'
      : 'Проверьте systemd, curl, Python 3 и доступ root или sudo без пароля');
    const current = upgradeTarget(server,hostId);
    if (current.windows !== target.windows || current.digest !== target.digest || checked.stdout.trim() !== hostId+' '+current.digest) {
      throw new HttpError(409,'Регистрация агента не соответствует серверу. Проверьте привязку.');
    }
    job.message = 'Обновление агента и перезапуск службы';
    const result = target.windows ? await windowsCommand(exec,installer,330000)
      : await exec(installer,{timeoutMs:330000,maxOutputBytes:65536});
    if (result.code !== 0) throw new HttpError(502,'Установщик не завершил обновление. Проверьте права SSH и доступность панели с сервера.');
  });
  job.message = 'Ожидание подтверждения от новой службы';
  const deadline = Date.now()+90000;
  while (Date.now() < deadline) {
    const host = db.prepare(`SELECT secret_hash,agent_release,json_extract(metrics_json,'$.version') AS version,
      json_extract(metrics_json,'$.platform') AS platform FROM hosts WHERE id=? AND kind='agent' AND revoked_at IS NULL`).get(hostId);
    if (!host || host.secret_hash !== target.digest) throw new HttpError(409,'Регистрация агента изменилась');
    if (host.agent_release === targetRelease && (host.platform === 'windows') === target.windows &&
        compareVersions('v'+host.version,'v1.5.1') > 0) return;
    await sleep(500);
  }
  throw new HttpError(504,'Новая служба не подтвердила связь. Проверьте версию перед повтором.');
}

export function startSshUpgrade(hostId: number, serverId: number, panelUrl: unknown) {
  const origin = validateOrigin(panelUrl);
  const server = readServer(serverId);
  if (activeHosts.has(hostId) || isExclusiveBusy(serverId)) throw new HttpError(409,'На сервере уже выполняется операция');
  upgradeTarget(server,hostId);
  const job: UpgradeProgress = {state:'running',message:'Подготовка проверенной сборки агента'};
  sshUpgrades.set(hostId,job);
  activeHosts.add(hostId);
  void trackActivity(() => runExclusive(serverId,() => upgradeRegistered(server,hostId,origin,job))).then(() => {
    job.state = 'succeeded';
    job.message = 'Агент обновлён. Следующие обновления доступны без SSH.';
  }, error => {
    job.state = 'failed';
    job.message = error instanceof HttpError ? error.message : error instanceof HostKeyMismatchError ?
      'Изменился ключ SSH-хоста. Проверьте подлинность сервера.' : 'Не удалось подтвердить обновление по SSH. Проверьте связь и версию агента.';
  }).finally(() => {
    activeHosts.delete(hostId);
    const cleanup = setTimeout(() => { if (sshUpgrades.get(hostId) === job) sshUpgrades.delete(hostId); },3600000);
    cleanup.unref();
    LiveService.notify(['servers']);
    EventService.log(job.state === 'succeeded' ? 'info' : 'warning','agent.update',
      'Обновление по SSH. '+job.message,{kind:'host',id:hostId});
  }).catch(() => console.error('[Agent] Не удалось записать итог обновления'));
  return job;
}
