import { db } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import { features } from '../features/index.js';
import { parseServerTags, validateKey, validateName, validatePort, validateSshUser } from '../routes/server-data.js';
import { encryptSecret } from '../services/secrets.service.js';
import { ServerMetricsService } from '../services/server-metrics.service.js';
import { PluginRuntime } from '../services/plugin-runtime.service.js';
import { serverIndicator } from '../utils/server-health.js';
import { HttpError } from '../utils/http.js';
import { isValidHost } from '../utils/net.js';

type Machine = ServerRow & { client_count?: number; active_client_count?: number };
const selection = `SELECT s.*,
  (SELECT count(*) FROM clients WHERE server_id=s.id) AS client_count,
  (SELECT count(*) FROM clients WHERE server_id=s.id AND enabled=1) AS active_client_count FROM servers s`;

export function selectServerWithCounts(id: number) {
  return db.prepare(selection + ' WHERE s.id=?').get(id) as Machine | undefined;
}

export function listServers() {
  return (db.prepare(selection + ' ORDER BY s.id DESC').all() as unknown as Machine[]).map(serializeServer);
}

export function serializeServer(row?: Machine) {
  if (!row) throw new HttpError(404, 'Сервер не найден');
  // The installed protocol adapter retains its old wire format for existing clients.
  if (row.protocol && features.describe) return { ...features.describe(row), id: row.id, tags: parseServerTags(row.tags) };
  const metrics = row.remote_panel_id ? null : ServerMetricsService.latest(row.id);
  return {
    id: row.id, name: row.name, host: row.host, created_at: row.created_at,
    country: row.country, tags: parseServerTags(row.tags), last_seen: row.last_seen,
    ssh_port: row.ssh_port, ssh_user: row.ssh_user, host_key: row.host_key,
    has_ssh_password: Boolean(row.ssh_password), has_ssh_key: Boolean(row.ssh_key),
    remote_panel_id: row.remote_panel_id, monitor_status: row.monitor_status,
    monitor_fail_count: row.monitor_fail_count, monitor_error: row.monitor_error,
    status: row.status, installing: false, needs_sync: false, needs_apply: false,
    protocol: row.protocol || null, profile_unavailable: !!row.protocol,
    indicator: serverIndicator(row, metrics), metrics,
    plugin_badges: PluginRuntime.getNodeBadges(row),
  };
}

function address(value: unknown) {
  if (!isValidHost(value)) throw new HttpError(400, 'Укажите корректный IP-адрес или домен сервера');
  return String(value).trim();
}

interface MachineInput {
  name: string;
  host: string;
  port?: number;
  user?: string;
  password?: string;
  key?: string;
  agentId?: number;
}

export function insertMachine(input: MachineInput) {
  // Neutral values for NOT NULL columns in existing databases. No service is provisioned.
  const result = db.prepare(`INSERT INTO servers
    (name, host, ssh_port, ssh_user, ssh_password, ssh_key, host_id,
     protocol, awg_port, subnet, container_name, iface, conf_path, awg_tool)
    VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, '', '', '', '', '')`)
    .run(input.name, input.host, input.port ?? 22, input.user ?? 'root',
      encryptSecret(input.password ?? null), encryptSecret(input.key ?? null), input.agentId ?? null);
  return Number(result.lastInsertRowid);
}

function assertUniqueEndpoint(host: string, port: number, except = 0) {
  const match = db.prepare(`SELECT 1 FROM servers WHERE protocol='' AND remote_panel_id IS NULL
    AND lower(host)=lower(?) AND ssh_port=? AND id<>? AND (ssh_key IS NOT NULL OR ssh_password IS NOT NULL)`);
  if (match.get(host, port, except)) throw new HttpError(409, 'Такой сервер уже добавлен по SSH');
}

export function createMachine(body: Record<string, unknown>) {
  const name = validateName(body.name);
  const host = address(body.host);
  const port = validatePort(body.ssh_port ?? 22, 'SSH-порт');
  const user = validateSshUser(body.ssh_user ?? 'root');
  const key = body.ssh_key ? validateKey(body.ssh_key) : undefined;
  const password = typeof body.ssh_password === 'string' ? body.ssh_password : undefined;
  if (!password && !key) throw new HttpError(400, 'Укажите SSH-пароль или приватный ключ');
  assertUniqueEndpoint(host, port);
  return insertMachine({ name, host, port, user, key, password });
}

export function updateMachine(server: ServerRow, body: Record<string, unknown>) {
  const name = body.name === undefined ? server.name : validateName(body.name);
  const host = body.host === undefined ? server.host : address(body.host);
  const port = body.ssh_port === undefined ? server.ssh_port : validatePort(body.ssh_port, 'SSH-порт');
  const user = body.ssh_user === undefined ? server.ssh_user : validateSshUser(body.ssh_user);
  let password = server.ssh_password;
  let key = server.ssh_key;
  if (body.auth_type === 'password') {
    if (typeof body.ssh_password !== 'string' || !body.ssh_password) throw new HttpError(400, 'Укажите SSH-пароль');
    password = encryptSecret(body.ssh_password);
    key = null;
  } else if (body.auth_type === 'key') {
    key = encryptSecret(validateKey(body.ssh_key));
    password = null;
  }
  if (key || password) assertUniqueEndpoint(host, port, server.id);
  const reset = body.reset_host_key === true || host !== server.host || port !== server.ssh_port;
  db.prepare(`UPDATE servers SET name=?,host=?,ssh_port=?,ssh_user=?,ssh_password=?,ssh_key=?,host_key=? WHERE id=?`)
    .run(name, host, port, user, password, key, reset ? null : server.host_key, server.id);
}
