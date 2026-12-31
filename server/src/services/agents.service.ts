import { extraMetrics, recordHostPoint, type AgentLimits } from '../monitoring/host-metrics.js';
import { heartbeatOnline } from '../monitoring/heartbeat.js';
import { windowsInstaller } from './agent-windows-installer.js';
import { sshUpgradeInfo } from './agent-upgrade-state.js';
import { cancelControls, receiveControl, hostUpdates } from './agent-controls.js';
import { features } from '../features/index.js';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { db, transaction } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import { shellQuote } from '../utils/net.js';
import { ensureAgentAssets } from './agent-assets.js';
import { MigrationService } from './migration.service.js';
import { EventService } from './event.service.js';
import { AgentJobs } from './agent-jobs.js';
import { getLocalHost } from './local-host.js';
import { ServerMetricsService } from './server-metrics.service.js';

const digest = (data: string) => createHash('sha256').update(data).digest('hex');
const credential = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

export function validateOrigin(value: unknown) {
  const error = new HttpError(400, 'Укажите HTTPS-адрес панели без пути, логина и пароля');
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.[\]:-]+\/?$/i.test(value)) throw error;
  try {
    return new URL(value).origin;
  } catch {
    throw error;
  }
}

async function prepareInstallerCommand(origin: string, management = false, unattended = false, platform: 'linux' | 'windows' = 'linux', plugins = false, updates = false): Promise<{ command: string; release: string }> {
  const { release, dir } = await ensureAgentAssets(platform);
  const sha = async (file: string) => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  };
  const [script, amd64, arm64] = await Promise.all([
    sha(path.join(dir, platform === 'windows' ? 'install.ps1' : 'install.sh')),
    sha(path.join(dir, platform === 'windows' ? 'windows-amd64.exe' : 'linux-amd64')),
    sha(path.join(dir, platform === 'windows' ? 'windows-arm64.exe' : 'linux-arm64')),
  ]).catch(() => { throw new HttpError(503, 'Файлы агента недоступны на панели'); });

  // Все загрузки проверяются до запуска. Токен вводится в установщике, не попадает в argv.
  if (platform === 'windows') {
    return { command: windowsInstaller(origin,script,amd64,arm64,plugins,updates), release };
  }
  const runner = [
    'set -eu',
    'export PATH=/usr/sbin:/usr/bin:/sbin:/bin',
    'file=$(mktemp /tmp/velafall.XXXXXXXXXX)',
    'trap \'rm -f -- "$file"\' EXIT',
    'curl -q -fsS --max-time 120 --max-filesize 1048576 -o "$file" "$1/api/agent/install.sh"',
    'echo "$2  $file" | sha256sum -c -',
    'bash "$file" --panel "$1" --sha256-amd64 "$3" --sha256-arm64 "$4"' + (management ? (updates && !plugins ? ' --upgrade' : ' --management') : unattended ? ' --token-stdin' : '') + (plugins ? ' --plugins' : updates ? ' --updates' : ''),
  ].join('; ');
  // The user's shell (including Fish) only has to pass literal arguments to Bash.
  const launch = `if (( EUID )); then exec sudo${unattended ? ' -n' : ''} bash -c "$@"; fi; exec bash -c "$@"`;
  return { command: `bash -c ${shellQuote(launch)} velafall ${shellQuote(runner)} velafall ${shellQuote(origin)} ${script} ${amd64} ${arm64}`, release };
}

async function installerCommand(origin: string, management = false, unattended = false, platform: 'linux' | 'windows' = 'linux', plugins = false, updates = false) {
  return (await prepareInstallerCommand(origin, management, unattended, platform, plugins, updates)).command;
}

export function prepareSshUpgradeInstaller(origin: string, windows: boolean) {
  return prepareInstallerCommand(validateOrigin(origin), true, true, windows ? 'windows' : 'linux', false, true);
}

export function sshUpgradeInstaller(origin: string, windows: boolean) {
  return installerCommand(validateOrigin(origin), true, true, windows ? 'windows' : 'linux', false, true);
}

export async function conversionInstaller(origin: string, automatic = false) {
  const panel = validateOrigin(origin);
  const register = await installerCommand(panel, false, true);
  const manage = await installerCommand(panel, true, true, 'linux', automatic);
  return { register, manage };
}

export async function managementInstaller(panelUrl: unknown, windows = false, onlyUpdates = false) {
  return { command: await installerCommand(validateOrigin(panelUrl), true, false, windows ? 'windows' : 'linux', !onlyUpdates, true) };
}

export async function createInvitation(input: Record<string, unknown>, disconnected?: () => boolean) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 100 || /\p{Cc}/u.test(name)) throw new HttpError(400, 'Укажите имя сервера до 100 символов');
  const platform = input.platform === undefined ? 'linux' : input.platform;
  if (platform !== 'linux' && platform !== 'windows') throw new HttpError(400, 'Выберите Linux или Windows');
  if (input.plugins !== undefined && typeof input.plugins !== 'boolean') throw new HttpError(400, 'Выберите режим агента');
  const command = await installerCommand(validateOrigin(input.panelUrl), false, false, platform, input.plugins === true, input.updates === true);
  // Скачивание релиза может длиться дольше HTTP-соединения или начала переноса.
  if (disconnected?.()) throw new HttpError(409, 'Запрос приглашения отменён');
  if (MigrationService.isBackgroundPaused()) throw new HttpError(423, 'Создание приглашения приостановлено на время переноса панели');
  return { ...issueInvitation(name), command };
}

export function issueInvitation(name: string) {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
  db.prepare('DELETE FROM agent_invitations WHERE expires_at <= ?').run(new Date().toISOString());
  db.prepare('INSERT INTO agent_invitations(token_hash,name,expires_at) VALUES (?,?,?)').run(digest(token), name, expiresAt);
  return { token, expiresAt };
}

function checkHostname(hostname: unknown) {
  if (typeof hostname !== 'string' || !/^[a-zA-Z0-9._-]{1,253}$/.test(hostname)) throw new HttpError(400, 'Некорректное имя хоста');
  return hostname;
}

export function enrollAgent({ token, secret, hostname }: Record<string, unknown>) {
  const invalid = new HttpError(401, 'Приглашение недействительно или истекло');
  if (!credential(token) || !credential(secret) || token === secret) throw invalid;
  const tokenHash = digest(token);
  const secretHash = digest(secret);
  const now = new Date().toISOString();
  return transaction(() => {
    const invitation = db.prepare('SELECT host_id,name FROM agent_invitations WHERE token_hash=? AND expires_at>?')
      .get(tokenHash, now) as { host_id: number | null; name: string } | undefined;
    if (!invitation) throw invalid;
    const existing = db.prepare("SELECT id,revoked_at FROM hosts WHERE kind='agent' AND secret_hash=?").get(secretHash);
    // Ответ при первой регистрации мог потеряться. Повтор разрешён только той же паре токен/секрет.
    if (invitation.host_id !== null || existing) {
      if (!existing || existing.revoked_at !== null || existing.id !== invitation.host_id) throw invalid;
      return { id: invitation.host_id };
    }
    const result = db.prepare("INSERT INTO hosts(name,kind,hostname,secret_hash,last_seen) VALUES (?,'agent',?,?,?)")
      .run(invitation.name, checkHostname(hostname), secretHash, now);
    const id = Number(result.lastInsertRowid);
    db.prepare('UPDATE agent_invitations SET host_id=? WHERE token_hash=?').run(id, tokenHash);
    return { id };
  });
}

function parseMetrics(input: Record<string, unknown>) {
  const { version, arch, load1 } = input;
  const error = new HttpError(400, 'Некорректные метрики агента');
  const count = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw error;
    return value;
  };
  const windows = input.platform === 'windows';
  if (input.platform !== undefined && !windows && input.platform !== 'linux') throw error;
  if (typeof version !== 'string' || !/^[a-zA-Z0-9.+_-]{1,64}$/.test(version) ||
      (arch !== 'amd64' && arch !== 'arm64') ||
      (windows ? load1 !== null : typeof load1 !== 'number' || !Number.isFinite(load1) || load1 < 0)) throw error;
  const metrics = {
    ...extraMetrics(input),
    ...(windows ? { platform: 'windows' } : {}),
    version, arch, load1, uptimeSeconds: count(input.uptimeSeconds),
    memoryTotalBytes: count(input.memoryTotalBytes), memoryAvailableBytes: count(input.memoryAvailableBytes),
    diskTotalBytes: count(input.diskTotalBytes), diskFreeBytes: count(input.diskFreeBytes),
  };
  if (metrics.memoryAvailableBytes > metrics.memoryTotalBytes || metrics.diskFreeBytes > metrics.diskTotalBytes) throw error;
  return metrics;
}

interface AgentState extends AgentLimits {
  name: string;
  agent_online: number | null;
  previous_uptime: number | null;
  id: number;
  interval_seconds: number;
  desired_revision: number;
  applied_revision: number;
}

export function changeInterval(id: number, interval: unknown) {
  if (interval !== 10 && interval !== 20 && interval !== 60) throw new HttpError(400, 'Интервал должен быть 10, 20 или 60 секунд');
  const result = db.prepare(`
    UPDATE hosts SET interval_seconds=?, desired_revision=desired_revision+(interval_seconds<>?)
    WHERE id=? AND kind='agent' AND revoked_at IS NULL
  `).run(interval, interval, id);
  if (!result.changes) throw new HttpError(404, 'Агент не найден');
  AgentJobs.wake(id);
}

function roundPercent(used: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round(Math.min(100, Math.max(0, (used / total) * 100)) * 10) / 10;
}

function recordAgentServerMetrics(host: AgentState, metrics: ReturnType<typeof parseMetrics>): void {
  const servers = db.prepare(`
    SELECT id, name FROM servers
    WHERE host_id = ? AND remote_panel_id IS NULL
      AND COALESCE(ssh_key, '') = '' AND COALESCE(ssh_password, '') = ''
  `).all(host.id) as Array<{ id: number; name: string }>;

  const ramTotal = metrics.memoryTotalBytes;
  const ramFree = metrics.memoryAvailableBytes;
  const ramUsed = Math.max(0, ramTotal - ramFree);
  const diskTotal = metrics.diskTotalBytes;
  const diskFree = metrics.diskFreeBytes;
  const diskUsed = Math.max(0, diskTotal - diskFree);

  const swap = metrics.swapTotalBytes === undefined ? null : metrics.swapTotalBytes - (metrics.swapFreeBytes ?? 0);
  const snapshot = {
    cpu_percent: metrics.cpuPercent ?? null,
    load_1m: metrics.load1 as number | null,
    cpu_cores: metrics.cpuCores ?? null,
    ram_total: ramTotal,
    ram_used: ramUsed,
    ram_free: ramFree,
    ram_percent: roundPercent(ramUsed, ramTotal),
    disk_total: diskTotal,
    disk_used: diskUsed,
    disk_free: diskFree,
    disk_percent: roundPercent(diskUsed, diskTotal),
    swap_total: metrics.swapTotalBytes ?? null,
    swap_used: swap,
    swap_free: metrics.swapFreeBytes ?? null,
    swap_percent: swap === null ? null : roundPercent(swap, metrics.swapTotalBytes ?? 0),
    uptime_seconds: metrics.uptimeSeconds,
  };

  recordHostPoint(host, snapshot, metrics);
  for (const server of servers) {
    const recent = db.prepare(
      "SELECT 1 FROM server_metrics WHERE server_id = ? AND recorded_at > datetime('now', '-55 seconds') LIMIT 1"
    ).get(server.id);
    if (recent) continue;
    ServerMetricsService.record(server.id, server.name, snapshot, Date.now(), undefined, false);
  }
}

export function acceptHeartbeat(secret: string | undefined, input: Record<string, unknown>) {
  if (!credential(secret)) throw new HttpError(401, 'Неверный ключ агента');
  const host = db.prepare("SELECT id,name,interval_seconds,desired_revision,agent_online,cpu_alert,ram_alert,disk_alert,json_extract(metrics_json,'$.uptimeSeconds') AS previous_uptime FROM hosts WHERE kind='agent' AND secret_hash=? AND revoked_at IS NULL").get(digest(secret)) as AgentState | undefined;
  if (!host) throw new HttpError(401, 'Неверный ключ агента');
  const revision = input.appliedRevision ?? 0;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) throw new HttpError(400, 'Некорректная ревизия');
  // После восстановления старой БД агент может знать более новую ревизию. Вернём состояние панели без ложного подтверждения.
  const acknowledged = revision <= host.desired_revision &&
    (input.appliedIntervalSeconds === undefined || input.appliedIntervalSeconds === host.interval_seconds) ? revision : 0;
  const metrics = parseMetrics(input);
  const hostname = checkHostname(input.hostname);
  const sensor = transaction(() => {
    const data = features.sensor?.read(host.id, metrics.platform, input);
    db.prepare(`UPDATE hosts SET hostname=?,metrics_json=?,last_seen=?,applied_revision=?,agent_online=1 WHERE id=?`)
      .run(hostname, JSON.stringify(metrics), new Date().toISOString(), acknowledged, host.id);
    return data;
  });
  if (host.agent_online === 0) EventService.log('info', 'agent.online', 'Агент №' + host.id + ' снова на связи', { kind: 'host', id: host.id });
  if (host.previous_uptime !== null && host.previous_uptime > metrics.uptimeSeconds + 5) {
    EventService.log('info', 'agent.rebooted', 'Агент №' + host.id + ' сообщил об уменьшении времени работы машины', { kind: 'host', id: host.id });
  }
  recordAgentServerMetrics(host, metrics);
  return { ok: true, desired: { revision: host.desired_revision, intervalSeconds: host.interval_seconds,
    ...receiveControl(host.id, input.update, !!sensor?.enabled, sensor?.report),
    ...sensor?.desired } };
}

export function listHosts() {
  const local = getLocalHost();
  const extra = features.sensor?.summary();
  const linked = new Map<number, number[]>();
  const ssh = new Map<number, number[]>();
  const links = db.prepare(`SELECT s.id,i.agent_id AS host_id,(coalesce(ssh_key,'')<>'' OR coalesce(ssh_password,'')<>'') AS has_ssh
    FROM server_inventory i JOIN servers s ON s.id=i.server_id WHERE i.agent_id IS NOT NULL AND s.remote_panel_id IS NULL ORDER BY s.id`)
    .all() as { id: number; host_id: number; has_ssh: number }[];
  for (const { id, host_id, has_ssh } of links) {
    if (has_ssh) {
      const candidates = ssh.get(host_id) ?? [];
      candidates.push(id);
      ssh.set(host_id, candidates);
    }
    const ids = linked.get(host_id) ?? [];
    ids.push(id);
    linked.set(host_id, ids);
  }
  const rows = db.prepare("SELECT id,name,hostname,last_seen,metrics_json,cpu_alert,ram_alert,disk_alert,agent_release,agent_updating,interval_seconds,desired_revision,applied_revision FROM hosts WHERE kind='agent' AND revoked_at IS NULL AND id IN (SELECT agent_id FROM server_inventory) ORDER BY id")
    .all() as unknown as (AgentState & { name: string; hostname: string; last_seen: string; metrics_json: string | null; agent_release: string | null; agent_updating: number })[];
  const updates = hostUpdates(rows);
  return [
    ...(local ? [local] : []),
    ...rows.map(row => {
      const metrics = row.metrics_json ? JSON.parse(row.metrics_json) : null;
      const update = updates.get(row.id);
      return {
        ...sshUpgradeInfo(row.id, metrics?.version, row.agent_release, ssh.get(row.id) ?? []),
        ...(update ? { update } : {}),
        ...extra?.get(row.id),
        serverIds: linked.get(row.id) ?? [],
        id: row.id, kind: 'agent', name: row.name, hostname: row.hostname,
        intervalSeconds: row.interval_seconds, desiredRevision: row.desired_revision, appliedRevision: row.applied_revision,
        lastSeen: row.last_seen,
        online: heartbeatOnline(row),
        connected: AgentJobs.connected(row.id),
        limits: { cpu: row.cpu_alert, ram: row.ram_alert, disk: row.disk_alert },
        metrics,
      };
    }),
  ];
}

// Связь нужна только для инвентаризации. Транспорт, ключи и параметры VPN не меняются.
export function setServerLink(id: number, serverId: number, link: boolean) {
  transaction(() => {
    const host = db.prepare("SELECT id FROM hosts WHERE id=? AND kind='agent' AND revoked_at IS NULL").get(id);
    if (!host) throw new HttpError(404, 'Агент не найден');
    const server = db.prepare('SELECT host_id,remote_panel_id,agent_plugin_id FROM server_records WHERE id=?').get(serverId);
    if (!server) throw new HttpError(404, 'Сервер не найден');
    if (server.remote_panel_id !== null) throw new HttpError(409, 'Сервер партнёра нельзя связать с агентом');
    if (server.host_id !== null && server.host_id !== id) {
      throw new HttpError(409, 'Сервер уже связан с другим агентом');
    }
    if (!link && db.prepare('SELECT 1 FROM agent_service_bindings WHERE server_id=?').get(serverId)) {
      throw new HttpError(409, 'Сначала отключите исполнители сервисов на сервере');
    }
    if (server.agent_plugin_id && !link) throw new HttpError(409, 'Сначала отключите выполнение задач плагина через агента');
    if (server.agent_plugin_id && link && !server.host_id) throw new HttpError(409, 'Подтвердите новый транспорт в настройках плагина');
    if (!link) AgentJobs.cancel(id, serverId);
    const target = link ? id : null;
    if (server.host_id !== target) db.prepare('UPDATE servers SET host_id=? WHERE id=?').run(target, serverId);
  });
}

export function revokeAgent(id: number) {
  transaction(() => {
    const result = db.prepare("UPDATE hosts SET revoked_at=?,metrics_json=NULL,approved_services='[]',management_enabled=0,agent_release=NULL,agent_updating=0,auto_plugins=0,sirena_enabled=0,sirena_snapshot=NULL WHERE id=? AND kind='agent' AND revoked_at IS NULL")
      .run(new Date().toISOString(), id);
    if (!result.changes) throw new HttpError(404, 'Агент не найден');
    db.prepare('DELETE FROM host_metrics WHERE host_id=?').run(id);
    cancelControls(id);
    AgentJobs.revoke(id);
  });
}
