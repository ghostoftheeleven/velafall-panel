import { features } from './features/index.js';
import http from 'node:http';
import type { TLSSocket } from 'node:tls';
import { WebSocketServer, WebSocket } from 'ws';
import { AuthService, type SessionUser } from './services/auth.service.js';
import { AgentJobs } from './services/agent-jobs.js';
import { LiveService } from './services/live.service.js';
import { MigrationService } from './services/migration.service.js';
import { SslService } from './services/ssl.service.js';
import { HttpError } from './utils/http.js';
import { trackActivity } from './services/activity.js';

/** Счётчик ожидающих соединений общий для всех портов одного процесса панели. */
export function createWebSockets() {
  const MAX_PENDING_WS_AUTH = 50;
  let pendingWsAuth = 0;
  let stopped = false;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  wss.on('error', (err) => console.error('[WS] Ошибка сервера:', err));

  function handleUpgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) {
    if (stopped) return socket.destroy();
    const pathname = (req.url || '').split('?')[0];
    const encrypted = Boolean((socket as TLSSocket).encrypted);
    if (pathname === '/api/agent/ws') {
      AgentJobs.upgrade(req, socket, head);
      return;
    }
    if (pathname !== '/ws' || (SslService.isActive() && !encrypted)) {
      socket.destroy();
      return;
    }
    if (pendingWsAuth >= MAX_PENDING_WS_AUTH) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  }

  const send = (ws: WebSocket, payload: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };

  wss.on('connection', (ws: WebSocket) => {
    let user: SessionUser | null = null;
    let sessionToken = '';
    let authPending = true;
    pendingWsAuth++;
    const releasePendingAuth = () => {
      if (!authPending) return;
      authPending = false;
      pendingWsAuth = Math.max(0, pendingWsAuth - 1);
    };
    /** Сессия по-прежнему действительна и принадлежит администратору (выход, отзыв, смена пароля — закрывают сокет) */
    const sessionValid = () => AuthService.validateSession(sessionToken)?.role === 'admin';
    // Некорректный фрейм не должен ронять процесс
    ws.on('error', () => ws.terminate());
    const authTimer = setTimeout(() => {
      if (!user) ws.close(4401, 'auth timeout');
    }, 10000);
    ws.on('close', () => {
      clearTimeout(authTimer);
      releasePendingAuth();
    });

    ws.on('message', async (data) => {
      if (stopped) return;
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return send(ws, { type: 'error', message: 'Некорректное сообщение' });
      }

      if (!user) {
        if (msg?.type === 'auth' && typeof msg.token === 'string') {
          user = AuthService.validateSession(msg.token);
          // Установка нод меняет панель и ноды: WebSocket доступен только администратору (согласовано с sessionValid)
          if (user?.role !== 'admin') user = null;
        }
        if (!user) {
          send(ws, { type: 'error', message: 'Необходима авторизация' });
          return ws.close(4401, 'unauthorized');
        }
        clearTimeout(authTimer);
        releasePendingAuth();
        sessionToken = msg.token;
        LiveService.add(ws, sessionValid);
        return send(ws, { type: 'auth_ok' });
      }

      // Сессию проверяем перед каждой командой, а не только при входе: отозванный токен не должен запускать установку
      if (!sessionValid()) {
        user = null;
        send(ws, { type: 'error', message: 'Сессия истекла или недействительна' });
        return ws.close(4401, 'session expired');
      }

      try {
        if (msg.type === 'start_install' && Number.isInteger(msg.serverId)) {
          // Установка меняет БД и ноду: пока панель переносится на другой сервер, это потерялось бы (как и записи через API)
          if (MigrationService.isBackgroundPaused()) {
            return send(ws, { type: 'error', message: 'Идёт перенос панели на другой сервер: установка недоступна. Завершите или отмените перенос.' });
          }
          const install = features.install;
          if (!install) throw new HttpError(409, 'В сборке нет поставщика установки');
          send(ws, { type: 'log', data: `Запуск задачи установки для сервера #${msg.serverId}...\r\n` });
          const result = await trackActivity(() =>
            install(msg.serverId, (logChunk) => send(ws, { type: 'log', data: logChunk })));
          send(ws, { type: 'install_finished', result });
          LiveService.notify();
        }
      } catch (err: any) {
        if (err instanceof HttpError) {
          send(ws, { type: 'error', message: err.message });
        } else {
          console.error('[WS] Ошибка команды:', err);
          send(ws, { type: 'error', message: 'Ошибка выполнения команды' });
        }
      }
    });
  });

  function close() {
    if (stopped) return;
    stopped = true;
    for (const ws of wss.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.close(1001, 'server shutting down');
    }
    wss.close();
  }
  return { handleUpgrade, close };
}
