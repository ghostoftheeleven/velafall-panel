import { IncomingMessage, ServerResponse } from 'node:http';
import { Server, Socket } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { startBackgroundTasks } from '../src/background.js';
import { PanelLifetime } from '../src/shutdown.js';
import { createWebSockets } from '../src/websockets.js';
import { beginActivity, hasActivity } from '../src/services/activity.js';
import { asyncHandler } from '../src/utils/http.js';
import type { Request, Response } from 'express';
import { AgentJobs } from '../src/services/agent-jobs.js';
import { BackupService } from '../src/services/backup.service.js';
import { CdnService } from '../src/services/cdn.service.js';
import { PanelIngressService } from '../src/services/panel-ingress.service.js';
import { runExclusive } from '../src/services/provision-queue.js';
import { Scheduler } from '../src/services/scheduler.js';
import { SslService } from '../src/services/ssl.service.js';
import { PluginInstance } from '../src/plugins/instance.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function gate() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

it('не принимает новые запросы keep-alive и ждёт исходный GET, запуск и очередь перед выгрузкой', async () => {
  const panel = new PanelLifetime();
  const ready = gate();
  const operation = gate();
  const handlers = { ready: ready.pending, stop: vi.fn(), unload: vi.fn(async () => {}), finish: vi.fn() };
  const socket = new Socket();
  const app = vi.fn();
  const handle = panel.handle(app);
  const request = () => {
    const req = new IncomingMessage(socket);
    req.method = 'GET';
    const res = new ServerResponse(req);
    handle(req, res);
    return res;
  };
  const first = request();
  const stopping = panel.shutdown(handlers);
  await panel.shutdown(handlers);
  const late = request();
  expect(late.statusCode).toBe(503);
  expect(late.writableEnded).toBe(true);
  expect(app).toHaveBeenCalledTimes(1);
  expect(handlers.stop).toHaveBeenCalledTimes(1);
  expect(handlers.unload).not.toHaveBeenCalled();
  ready.release();
  await ready.pending;
  expect(handlers.unload).not.toHaveBeenCalled();
  const queued = runExclusive(11, () => operation.pending);
  first.emit('finish');
  first.emit('close');
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(handlers.unload).not.toHaveBeenCalled();
  operation.release();
  await queued;
  await stopping;
  expect(handlers.unload).toHaveBeenCalledTimes(1);
  expect(handlers.finish).toHaveBeenCalledTimes(1);
  socket.destroy();
});

it('отводит 10 секунд на запуск и зависший dispose вместе, повторный сигнал не закрывает базу дважды', async () => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const panel = new PanelLifetime();
  const ready = gate();
  const dispose = gate();
  const handlers = { ready: ready.pending, stop: vi.fn(), unload: vi.fn(() => dispose.pending), finish: vi.fn() };
  const stopped = panel.shutdown(handlers);
  await vi.advanceTimersByTimeAsync(7_000);
  ready.release();
  await vi.advanceTimersByTimeAsync(2_999);
  expect(handlers.unload).toHaveBeenCalledTimes(1);
  expect(handlers.finish).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await stopped;
  expect(warning).toHaveBeenCalledTimes(1);
  dispose.release();
  await panel.shutdown(handlers);
  expect(handlers.finish).toHaveBeenCalledTimes(1);
});

it('при остановке ждёт действующий вызов плагина дольше тайм-аута горячей замены', async () => {
  vi.useFakeTimers();
  const instance = new PluginInstance('example', '1.0.0');
  const pending = gate();
  const log: string[] = [];
  instance.lifecycleHooks.dispose = () => { log.push('dispose'); };
  instance.closeStore = () => { log.push('close'); };
  const call = instance.hold(async () => { await pending.pending; log.push('call'); });
  const unloading = instance.unload(true);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(log).toEqual([]);
  pending.release();
  await Promise.all([unloading, call]);
  expect(log).toEqual(['call', 'dispose', 'close']);
});

it('не завершает процесс, пока уже запущенная работа пишет в базу', async () => {
  const panel = new PanelLifetime();
  const release = beginActivity();
  const unload = vi.fn(async () => {});
  const stop = panel.shutdown({ stop() {}, ready: Promise.resolve(), unload, finish() {} });
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(unload).not.toHaveBeenCalled();
  } finally { release(); }
  await stop;
  expect(unload).toHaveBeenCalledTimes(1);
});

it('после разрыва HTTP ждёт асинхронный GET только при остановке, без блокировки миграции', async () => {
  const pending = gate();
  const get = asyncHandler(async () => pending.pending);
  const panel = new PanelLifetime();
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  const res = new ServerResponse(req);
  panel.handle((request, response) => get(request as Request, response as Response, vi.fn()))(req, res);
  res.emit('close');
  expect(hasActivity()).toBe(false);
  expect(hasActivity('shutdown')).toBe(true);
  pending.release();
  await panel.shutdown({ stop() {}, ready: Promise.resolve(), async unload() {}, finish() {} });
  expect(hasActivity('shutdown')).toBe(false);
  req.socket.destroy();
});

it('отклоняет WebSocket upgrade панели и агента после остановки', () => {
  const sockets = createWebSockets();
  const upgrade = vi.spyOn(AgentJobs, 'upgrade');
  sockets.close();
  sockets.close();
  for (const url of ['/ws', '/api/agent/ws']) {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.url = url;
    sockets.handleUpgrade(req, socket, Buffer.alloc(0));
    expect(socket.destroyed).toBe(true);
  }
  expect(upgrade).not.toHaveBeenCalled();
});

it('закрывает дополнительный вход, у которого listen завершился после остановки', async () => {
  const server = new Server();
  let listening!: () => void;
  vi.spyOn(server, 'listen').mockImplementation((...args: unknown[]) => {
    listening = args.at(-1) as () => void;
    return server;
  });
  const close = vi.spyOn(server, 'close');
  PanelIngressService.configure(() => server);
  const started = PanelIngressService.open(8443);
  PanelIngressService.closeAll();
  listening();
  await started;
  expect(close).toHaveBeenCalledTimes(1);
  expect(PanelIngressService.isOpen(8443)).toBe(false);
});

it('не начинает проверку копии или обновление CDN после остановки во время первого шага', async () => {
  vi.useFakeTimers();
  const loops = vi.spyOn(Scheduler.prototype, 'loop');
  const intervals = vi.spyOn(Scheduler.prototype, 'every');
  const scheduler = startBackgroundTasks();
  const backup = loops.mock.calls.find(args => args[2].startsWith('[BACKUP]'))![3];
  const tls = intervals.mock.calls.find(args => args[1] === '[SSL]')![2];
  const first = gate();
  vi.spyOn(BackupService, 'runIfDue').mockReturnValue(first.pending);
  vi.spyOn(SslService, 'renewIfNeeded').mockReturnValue(first.pending);
  const verify = vi.spyOn(BackupService, 'verifyIfDue').mockResolvedValue();
  const cdn = vi.spyOn(CdnService, 'renewAll').mockResolvedValue();
  const work = Promise.all([backup(), tls()]);
  scheduler.stop();
  first.release();
  await work;
  expect(verify).not.toHaveBeenCalled();
  expect(cdn).not.toHaveBeenCalled();
});
