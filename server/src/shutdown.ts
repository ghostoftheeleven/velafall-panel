import type { RequestListener } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { beginActivity, hasActivity } from './services/activity.js';
import { hasQueuedOperations } from './services/provision-queue.js';

const GRACE_MS = 10_000;

interface Shutdown {
  stop: () => void;
  ready: Promise<unknown>;
  unload: () => Promise<void>;
  finish: () => void;
}

/** Учитывает и чтения HTTP, которые не должны блокировать снимок при переносе панели. */
export class PanelLifetime {
  private closing = false;

  get stopped() { return this.closing; }

  handle(app: RequestListener): RequestListener {
    return (req, res) => {
      // Закрытие TCP-слушателя не останавливает запросы по существующему keep-alive.
      if (this.closing) {
        res.writeHead(503, { Connection: 'close' });
        res.end();
        return;
      }
      const release = beginActivity('shutdown');
      res.once('finish', release);
      res.once('close', release);
      app(req, res);
    };
  }

  private async drain(signal: AbortSignal) {
    while (!signal.aborted && (hasActivity('shutdown') || hasQueuedOperations())) {
      await delay(25, undefined, { signal });
    }
  }

  /** Один срок для старта, текущих запросов, очередей и выгрузки всех плагинов. */
  async shutdown({ stop, ready, unload, finish }: Shutdown) {
    if (this.closing) return;
    this.closing = true;
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), GRACE_MS);
    try {
      stop();
      const done = async () => {
        await ready;
        await this.drain(signal);
        if (signal.aborted) return;
        await unload();
        await this.drain(signal);
      };
      await Promise.race([done(), new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))]);
      if (signal.aborted) console.warn('[SHUTDOWN] Истекло время ожидания завершения операций');
    } catch (error) {
      console.error('[SHUTDOWN] Ошибка завершения работы:', error);
    } finally {
      clearTimeout(timeout);
      finish();
    }
  }
}
