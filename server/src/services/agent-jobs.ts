import { upgradingViaSsh } from './agent-upgrade-state.js';
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { WebSocket, WebSocketServer } from 'ws';
import { db, transaction } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import { trackActivity } from './activity.js';
import { LiveService } from './live.service.js';
import { MigrationService } from './migration.service.js';
import { afterExclusive, isExclusiveBusy, runExclusive } from './provision-queue.js';

const actions = ['start', 'stop', 'restart', 'status'] as const;
const results = ['running', 'stopped', 'denied', 'failed', 'unknown'] as const;
export type AgentAction = typeof actions[number];
type Result = typeof results[number] | 'ok';
const taskActions = ['install', 'inspect', 'apply', 'sync', 'poll', 'update', 'remove'] as const;
type TaskAction = typeof taskActions[number];
export interface TaskResult { code: number; stdout: string; stderr: string }
type PendingTask = {
  frame: string;
  authorized: () => boolean;
  resolve: (value: TaskResult) => void;
  reject: (error: Error) => void;
};
// Payloads may include private keys. Only metadata and final state go to SQLite.
const pendingTasks = new Map<string, PendingTask>();
const frameLimit = 8 * 1024 * 1024;
const taskTtl = 21 * 60_000;
export interface AgentJob {
  id: string;
  hostId: number;
  serverId: number;
  pluginId: string;
  target: string;
  action: AgentAction | TaskAction;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'cancelled' | 'expired';
  result: Result | null;
  createdAt: number;
  expiresAt: number;
  finishedAt: number | null;
}

type Resolver = (hostId: number, serverId: number, pluginId: string, expectedTarget?: string) => string | null;
type Peer = {
  ws: WebSocket;
  hostId: number;
  hash: string;
  managed: boolean;
  lastPong: number;
  awaitingPong?: boolean;
  waitingFor?: number | string;
  plugins: string[];
  workerPins?: Map<string,string>;
  automatic: boolean;
  current?: { job: AgentJob; finish: (result: Result, output?: TaskResult) => void };
};

const columns = 'id,host_id AS hostId,COALESCE(server_id,0) AS serverId,plugin_id AS pluginId,target,action,state,result,created_at AS createdAt,expires_at AS expiresAt,finished_at AS finishedAt';
const peers = new Map<number, Peer>();
const dispatching = new Set<number>();
const ttl = 120_000;
// Локальному исполнителю нужны до 45 с и резерв на передачу. Поздние задания не отправляем.
const sendWindow = 55_000;
let resolveTarget: Resolver | undefined;
let wss: WebSocketServer | undefined;
let timer: NodeJS.Timeout | undefined;
let lastPing = 0;
let recoveryPending = true;
let draining = false;

function recover() {
  if (!recoveryPending || MigrationService.isBackgroundPaused()) return;
  db.prepare("UPDATE agent_jobs SET state='unknown',result='unknown',finished_at=? WHERE state='running'").run(Date.now());
  // A queued configuration cannot be reconstructed after process loss.
  db.prepare("UPDATE agent_jobs SET state='cancelled',finished_at=? WHERE state='queued' AND action NOT IN ('start','stop','restart','status')").run(Date.now());
  recoveryPending = false;
}
const notify = () => LiveService.notify(['servers']);

function targetFor(hostId: number, serverId: number, pluginId: string, expectedTarget?: string) {
  if (!resolveTarget || typeof pluginId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(pluginId)) return null;
  const linked = db.prepare('SELECT 1 FROM servers WHERE id=? AND host_id=? AND remote_panel_id IS NULL').get(serverId, hostId);
  if (!linked && serverId !== 0) return null;
  const name = resolveTarget(hostId, serverId, pluginId, expectedTarget);
  if (expectedTarget !== undefined && expectedTarget !== name) return null;
  return name && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name) ? name : null;
}

function authenticated(peer: Peer) {
  return peers.get(peer.hostId) === peer && peer.ws.readyState === WebSocket.OPEN &&
    !!db.prepare('SELECT 1 FROM hosts WHERE id=? AND secret_hash=? AND revoked_at IS NULL AND management_enabled=?')
      .get(peer.hostId, peer.hash, Number(peer.managed));
}

function finishJob(job: AgentJob, result: Result) {
  const success = result === 'ok' || (result === 'running' || result === 'stopped') &&
    (job.action === 'status' || (job.action === 'stop') === (result === 'stopped'));
  const state = result === 'unknown' ? 'unknown' : success ? 'succeeded' : 'failed';
  // Keep only the most recent successful traffic sample in the operation history.
  if (job.action === 'poll' && success) db.prepare("DELETE FROM agent_jobs WHERE host_id=? AND server_id=? AND action='poll' AND state='succeeded'").run(job.hostId, job.serverId);
  db.prepare("UPDATE agent_jobs SET state=?,result=?,finished_at=? WHERE id=? AND host_id=? AND state='running'")
    .run(state, result, Date.now(), job.id, job.hostId);
  notify();
}

function disconnect(peer: Peer) {
  if (peers.get(peer.hostId) !== peer) return;
  peers.delete(peer.hostId);
  peer.current?.finish('unknown');
  peer.ws.terminate();
  notify();
}

function cancelQueued(hostId: number, serverId?: number) {
  for (const { id } of db.prepare("SELECT id FROM agent_jobs WHERE host_id=? AND state='queued' AND (? IS NULL OR server_id=?)")
    .all(hostId, serverId ?? null, serverId ?? null)) {
    pendingTasks.get(String(id))?.reject(new HttpError(409, 'Задание отменено'));
  }
  db.prepare("UPDATE agent_jobs SET state='cancelled',finished_at=? WHERE host_id=? AND state='queued' AND (? IS NULL OR server_id=?)")
    .run(Date.now(), hostId, serverId ?? null, serverId ?? null);
}

// Отметка running фиксируется ДО отправки. При обрыве связи или рестарте нет
// доказательства, что операция не выполнилась. Автоматический повтор запрещён.
async function dispatch(peer: Peer, job: AgentJob) {
  const { hostId, serverId, pluginId, target, action, id, expiresAt } = job;
  if (MigrationService.isBackgroundPaused() || !authenticated(peer)) return;
  const task = pendingTasks.get(id);
  const valid = task
    ? peer.plugins.includes(pluginId) && task.authorized()
    : actions.includes(action as AgentAction) && targetFor(hostId, serverId, pluginId, target) === target;
  if (!valid) {
    db.prepare("UPDATE agent_jobs SET state='cancelled',finished_at=? WHERE id=? AND state='queued'").run(Date.now(), id);
    task?.reject(new HttpError(409, 'Разрешение плагина или привязка изменились'));
    notify();
    return true;
  }
  if (!db.prepare("UPDATE agent_jobs SET state='running' WHERE id=? AND state='queued' AND expires_at>?")
    .run(id, Date.now() + (task ? taskTtl - 30_000 : sendWindow)).changes) return;
  notify();
  await new Promise<void>(resolve => {
    const timeout = setTimeout(() => disconnect(peer), expiresAt - Date.now());
    peer.current = { job, finish: (result, output) => {
      clearTimeout(timeout);
      delete peer.current;
      try { finishJob(job, result); } finally {
        if (output && result !== 'unknown') task?.resolve(output);
        else task?.reject(new HttpError(502, 'Результат операции агента неизвестен. Проверьте состояние ноды.'));
        resolve();
      }
    } };
    try {
      peer.ws.send(task?.frame ?? JSON.stringify({ type: 'job', id, pluginId, target, action, expiresAt }), err => {
        if (err) disconnect(peer);
      });
    } catch { disconnect(peer); }
  });
  return true;
}

function pump(peer: Peer) {
  const { hostId } = peer;
  if (draining && !pendingTasks.size) return;
  if (!peer.managed || dispatching.has(hostId) || MigrationService.isBackgroundPaused()) return;
  recover();
  const job = db.prepare(`SELECT ${columns} FROM agent_jobs WHERE host_id=? AND state='queued'
    AND NOT EXISTS (SELECT 1 FROM agent_jobs WHERE host_id=? AND state='unknown' AND expires_at>?)
    ORDER BY action IN ('start','stop','restart','status'),created_at,rowid LIMIT 1`).get(hostId, hostId, Date.now()) as unknown as AgentJob | undefined;
  if (!job) return;
  // При остановке завершаем вызовы уже принятых запросов. Обычная очередь сохранена до перезапуска.
  if (draining && !pendingTasks.has(job.id)) return;
  // A sleeping laptop may still have an open TCP socket. Keep the job queued
  // until the peer answers instead of losing it as an uncertain delivery.
  if (Date.now() - peer.lastPong > 5_000) {
    if (!peer.awaitingPong) {
      peer.awaitingPong = true;
      peer.ws.ping('live');
    }
    return;
  }
  const lock = job.serverId || 'agent:' + hostId;
  // Protocol operations already run inside the server lock. Re-acquiring it would deadlock.
  const task = pendingTasks.has(job.id);
  if (!task && isExclusiveBusy(lock)) {
    if (peer.waitingFor !== lock) {
      peer.waitingFor = lock;
      afterExclusive(lock, () => {
        if (peer.waitingFor !== lock) return;
        delete peer.waitingFor;
        resume(hostId);
      });
    }
    return;
  }
  dispatching.add(hostId);
  void trackActivity(() => task ? dispatch(peer, job) : runExclusive(lock, () => dispatch(peer, job)))
    .catch(() => disconnect(peer))
    .then(advanced => {
      dispatching.delete(hostId);
      if (advanced || peers.get(hostId) !== peer) resume(hostId);
    });
}

function resume(hostId: number) {
  const peer = peers.get(hostId);
  if (peer) {
    try { pump(peer); } catch { disconnect(peer); }
  }
}

function tick() {
  const now = Date.now();
  const ping = now - lastPing >= 5_000;
  if (ping) lastPing = now;
  const paused = MigrationService.isBackgroundPaused();
  if (ping) {
    for (const peer of peers.values()) {
      if (now - peer.lastPong >= 16_000 || !authenticated(peer)) { disconnect(peer); continue; }
      peer.ws.ping('live');
    }
  }
  if (paused) return;
  recover();
  const waiting = db.prepare("SELECT DISTINCT host_id FROM agent_jobs WHERE state='queued'").all();
  if (!waiting.length) return;
  if (db.prepare("UPDATE agent_jobs SET state='expired',finished_at=? WHERE state='queued' AND expires_at<=?")
    .run(now, now + sendWindow).changes) notify();
  for (const row of waiting) {
    const peer = peers.get(Number(row.host_id));
    if (peer) pump(peer);
  }
}

function accept(ws: WebSocket) {
  let peer: Peer | undefined;
  const timeout = setTimeout(() => ws.terminate(), 10_000);
  ws.on('error', () => ws.terminate());
  ws.on('close', () => {
    clearTimeout(timeout);
    if (peer) disconnect(peer);
  });
  ws.on('pong', () => {
    if (!peer) return;
    peer.lastPong = Date.now();
    if (peer.awaitingPong) {
      peer.awaitingPong = false;
      resume(peer.hostId);
    }
  });
  ws.on('message', (raw, binary) => {
    try {
      if (binary || (!peer && raw.toString().length > 16384)) return ws.terminate();
      const msg = JSON.parse(raw.toString());
      if (!peer) {
        if (draining) return ws.terminate();
        if (MigrationService.isBackgroundPaused() || msg.type !== 'auth' || typeof msg.token !== 'string' ||
            !/^[a-f0-9]{64}$/.test(msg.token) || typeof msg.managed !== 'boolean') return ws.terminate();
        const hash = createHash('sha256').update(msg.token).digest('hex');
        const host = db.prepare("SELECT id FROM hosts WHERE secret_hash=? AND revoked_at IS NULL AND kind='agent'").get(hash);
        if (!host) return ws.terminate();
        const plugins = msg.pluginTasks ?? [];
        if (!Array.isArray(plugins) || plugins.length > 32 || plugins.some(id =>
          typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))) return ws.terminate();
        // Optional capability snapshot. Old agents still validate the digest at execution.
        let workerPins: Map<string, string> | undefined;
        if (msg.workerPins !== undefined) {
          if (!msg.managed || !msg.workerPins || typeof msg.workerPins !== 'object' || Array.isArray(msg.workerPins)) return ws.terminate();
          workerPins = new Map();
          for (const [id, pin] of Object.entries(msg.workerPins)) {
            if (!plugins.includes(id) || typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin)) return ws.terminate();
            workerPins.set(id, pin);
          }
        }
        const reported = msg.managed ? (msg.services ?? []) : [];
        if (!Array.isArray(reported) || reported.length > 48 || reported.some(entry =>
          typeof entry?.pluginId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.pluginId) ||
          typeof entry?.container !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(entry.container))) return ws.terminate();
        const approved = reported.map(({ pluginId, container }) => ({ pluginId, container }));
        const hostId = Number(host.id);
        const previous = peers.get(hostId);
        if (previous) {
          if (Date.now() - previous.lastPong < 10_000) return ws.terminate();
          disconnect(previous);
        }
        clearTimeout(timeout);
        transaction(() => {
          db.prepare('UPDATE hosts SET management_enabled=?,approved_services=?,auto_plugins=? WHERE id=?')
            .run(Number(msg.managed), JSON.stringify(approved), Number(msg.managed && msg.autoPlugins === true), hostId);
          if (!msg.managed) cancelQueued(hostId);
        });
        peer = { ws, hostId, hash, plugins, workerPins, automatic: msg.autoPlugins === true, managed: msg.managed, lastPong: Date.now() };
        peers.set(hostId, peer);
        ws.send(JSON.stringify({ type: 'ready', hostId }));
        ws.ping('live');
        if (db.prepare("SELECT 1 FROM agent_controls WHERE host_id=? AND state='queued'").get(hostId)) {
          AgentJobs.wake(hostId);
        }
        notify();
        pump(peer);
        return;
      }
      const current = peer.current;
      if (!authenticated(peer) || !current || msg.id !== current.job.id || Date.now() >= current.job.expiresAt) return ws.terminate();
      if (pendingTasks.has(msg.id)) {
        if (msg.type !== 'pluginResult' || !Number.isInteger(msg.code) || msg.code < 0 || msg.code > 255 ||
            typeof msg.stdout !== 'string' || typeof msg.stderr !== 'string') return ws.terminate();
        current.finish(msg.code === 0 ? 'ok' : msg.code === 124 ? 'unknown' : msg.code === 125 ? 'denied' : 'failed',
          { code: msg.code, stdout: msg.stdout, stderr: msg.stderr });
        return;
      }
      if (msg.type !== 'result' || !results.includes(msg.result)) return ws.terminate();
      current.finish(msg.result);
    } catch { ws.terminate(); }
  });
}

export class AgentJobs {
  static init(resolver: Resolver) {
    if (wss) throw new Error('Очередь агента уже запущена');
    draining = false;
    resolveTarget = resolver;
    recoveryPending = true;
    recover();
    wss = new WebSocketServer({ noServer: true, maxPayload: frameLimit, perMessageDeflate: false });
    wss.on('error', () => console.error('[Agent] Ошибка канала управления'));
    lastPing = Date.now();
    timer = setInterval(() => {
      try { tick(); } catch { console.error('[Agent] Ошибка очереди заданий'); }
    }, 1000);
    timer.unref();
  }

  static upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (draining || !wss || req.url !== '/api/agent/ws' || !(socket as TLSSocket).encrypted ||
        wss.clients.size - peers.size >= 50) return socket.destroy();
    wss.handleUpgrade(req, socket, head, accept);
  }

  // Legacy agents simply echo this control frame. Commands still require authenticated HTTPS.
  static wake(hostId: number) {
    const peer = peers.get(hostId);
    if (!peer || !authenticated(peer)) return;
    try {
      peer.ws.ping('heartbeat', false, err => { if (err) disconnect(peer); });
    } catch { disconnect(peer); }
  }

  static connected(hostId: number) {
    const peer = peers.get(hostId);
    return !!peer && authenticated(peer);
  }

  static supports(hostId: number, pluginId: string) {
    const peer = peers.get(hostId);
    return !!peer && peer.managed && authenticated(peer) && peer.plugins.includes(pluginId);
  }

  static workerStatus(hostId: number, id: string, expected: string) {
    if (!this.supports(hostId, id)) return this.connected(hostId) ? 'not_allowed' : 'offline';
    const peer = peers.get(hostId);
    if (!peer?.workerPins) return 'unverified';
    if (peer.workerPins.get(id) === expected) return 'ready';
    return peer.automatic ? 'download' : 'outdated';
  }

  static async task(hostId: number, serverId: number, pluginId: string, operation: string,
    payload: Record<string, unknown>, authorized: () => boolean, workerSha256?: string): Promise<TaskResult> {
    const peer = peers.get(hostId);
    if (!peer || !this.supports(hostId, pluginId) || !authorized()) throw new HttpError(409, 'Нет связи с исполнителем плагина на ноде');
    if (workerSha256 && this.workerStatus(hostId, pluginId, workerSha256) === 'outdated') {
      throw new HttpError(409, 'Обновите локальный исполнитель в разделе «Плагины и задания»');
    }
    if (!taskActions.includes(operation as TaskAction)) throw new HttpError(400, 'Неизвестная операция плагина');
    if (MigrationService.isBackgroundPaused()) throw new HttpError(423, 'Панель переносится');
    const now = Date.now();
    const id = randomUUID();
    const expiresAt = now + taskTtl;
    const frame = JSON.stringify({type: 'pluginTask', id, pluginId, operation, payload, expiresAt, workerSha256});
    if (Buffer.byteLength(frame) > frameLimit) throw new HttpError(413, 'Конфигурация превышает лимит агента');
    if (db.prepare("SELECT 1 FROM agent_jobs WHERE host_id=? AND state='unknown' AND expires_at>?").get(hostId, now)) {
      throw new HttpError(409, 'Дождитесь окончания срока предыдущего задания с неизвестным результатом');
    }
    const job: AgentJob = { id, hostId, serverId, pluginId, target: 'plugin', action: operation as TaskAction,
      state: 'queued', result: null, createdAt: now, expiresAt, finishedAt: null };
    this.insert(job);
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await new Promise<TaskResult>((resolve, reject) => {
        pendingTasks.set(id, {frame, authorized, resolve, reject});
        timeout = setTimeout(() => {
          if (peer.current?.job.id !== id && !db.prepare("SELECT 1 FROM agent_jobs WHERE id=? AND state='running'").get(id)) {
            db.prepare("UPDATE agent_jobs SET state='expired',finished_at=? WHERE id=? AND state='queued'").run(Date.now(), id);
            reject(new HttpError(409, 'Агент занят. Срок ожидания истёк'));
          }
        }, 30_000);
        pump(peer);
      });
    } finally {
      clearTimeout(timeout);
      pendingTasks.delete(id);
    }
  }

  static automatic(hostId: number) {
    return !!db.prepare('SELECT 1 FROM hosts WHERE id=? AND revoked_at IS NULL AND auto_plugins=1').get(hostId);
  }

  static managed(hostId: number) {
    return !!db.prepare('SELECT 1 FROM hosts WHERE id=? AND revoked_at IS NULL AND management_enabled=1').get(hostId);
  }

  static enqueue(hostId: number, serverId: number, pluginId: string, action: unknown, expectedTarget?: string): AgentJob {
    if (!actions.includes(action as AgentAction)) throw new HttpError(400, 'Неизвестное действие агента');
    if (MigrationService.isBackgroundPaused()) throw new HttpError(423, 'Панель переносится');
    if (!AgentJobs.managed(hostId)) throw new HttpError(409, 'Управление на машине не включено');
    const target = targetFor(hostId, serverId, pluginId, expectedTarget);
    if (!target) throw new HttpError(409, 'Нет доступной службы плагина на этой машине');
    const now = Date.now();
    const job: AgentJob = { id: randomUUID(), hostId, serverId, pluginId, target, action: action as AgentAction,
      state: 'queued', result: null, createdAt: now, expiresAt: now + ttl, finishedAt: null };
    this.insert(job);
    const peer = peers.get(hostId);
    if (peer) pump(peer);
    return job;
  }

  private static insert(job: AgentJob) {
    const { hostId, serverId, pluginId, target } = job;
    transaction(() => {
      if (upgradingViaSsh(hostId) || db.prepare(`SELECT 1 FROM hosts WHERE id=? AND (agent_updating=1 OR EXISTS (
        SELECT 1 FROM agent_controls WHERE host_id=hosts.id AND action='update' AND finished_at IS NULL AND expires_at>?
      ))`).get(hostId,Date.now())) throw new HttpError(409,'Дождитесь обновления агента');
      if (db.prepare("SELECT 1 FROM agent_jobs WHERE host_id=? AND target=? AND action=? AND (target!='plugin' OR (server_id=? AND plugin_id=?)) AND state IN ('queued','running')")
        .get(hostId, target, job.action, serverId, pluginId)) throw new HttpError(409, 'Такое задание уже выполняется или ожидает отправки');
      if (db.prepare("SELECT 1 FROM agent_jobs WHERE host_id=? AND state IN ('queued','running') LIMIT 1 OFFSET 19").get(hostId)) {
        throw new HttpError(429, 'Очередь агента заполнена');
      }
      db.prepare(`DELETE FROM agent_jobs WHERE id IN (SELECT id FROM agent_jobs WHERE host_id=? AND finished_at IS NOT NULL
        ORDER BY finished_at DESC,rowid DESC LIMIT -1 OFFSET 80)`).run(hostId);
      db.prepare(`INSERT INTO agent_jobs (id,host_id,server_id,plugin_id,target,action,state,created_at,expires_at)
        VALUES (?,?,?,?,?,?,'queued',?,?)`).run(job.id, hostId, serverId || null, pluginId, target, job.action, job.createdAt, job.expiresAt);
    });
  }

  static list(hostId: number): AgentJob[] {
    return db.prepare(`SELECT ${columns} FROM agent_jobs WHERE host_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100`)
      .all(hostId) as unknown as AgentJob[];
  }

  static cancel(hostId: number, serverId: number) {
    cancelQueued(hostId, serverId);
    const peer = peers.get(hostId);
    if (peer?.current?.job.serverId === serverId) disconnect(peer);
  }

  static revoke(hostId: number) {
    cancelQueued(hostId);
    const peer = peers.get(hostId);
    if (peer) disconnect(peer);
  }

  static stopScheduling() {
    if (draining) return;
    draining = true;
    clearInterval(timer);
    timer = undefined;
  }

  static close() {
    this.stopScheduling();
    for (const peer of peers.values()) disconnect(peer);
    for (const [id, task] of pendingTasks) {
      db.prepare("UPDATE agent_jobs SET state='cancelled',finished_at=? WHERE id=? AND state='queued'").run(Date.now(), id);
      task.reject(new HttpError(409, 'Очередь остановлена'));
    }
    for (const ws of wss?.clients ?? []) ws.terminate();
    wss?.close();
    wss = undefined;
    resolveTarget = undefined;
  }
}
