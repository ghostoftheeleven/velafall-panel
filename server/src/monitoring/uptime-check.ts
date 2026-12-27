import { panelEnv } from '../utils/env.js';
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { assertSafeOutboundHost, outboundFetch } from '../utils/outbound-fetch.js';
import type { UptimeMonitorRow, UptimeCheckOutcome } from './uptime.js';
import { withTimeout } from '../utils/timeout.js';

const MAX_BODY_BYTES = 64 * 1024;

function inspectTlsExpiry(hostname: string, port: number, timeoutMs: number, address?: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const socket = tls.connect(
      {
        // Подключение идёт на уже проверенный адрес: повторное разрешение имени давало окно DNS rebinding.
        // SNI и проверка сертификата остаются на исходном имени.
        host: address ?? hostname,
        port,
        servername: net.isIP(hostname) ? undefined : hostname,
        rejectUnauthorized: false,
      },
      () => {
        try {
          const cert = socket.getPeerCertificate();
          if (cert && cert.valid_to) {
            const parsed = Date.parse(cert.valid_to);
            if (Number.isFinite(parsed)) {
              socket.destroy();
              done(new Date(parsed).toISOString());
              return;
            }
          }
        } catch {
          // ignore cert parsing errors
        }
        socket.destroy();
        done(null);
      },
    );
    socket.setTimeout(Math.min(timeoutMs, 5000), () => {
      socket.destroy();
      done(null);
    });
    socket.on('error', () => {
      socket.destroy();
      done(null);
    });
  });
}

async function readTextPrefix(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(value.subarray(0, take));
      total += take;
      if (total >= maxBytes) break;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks, total));
}

export async function defaultExecuteCheck(monitor: UptimeMonitorRow): Promise<UptimeCheckOutcome> {
  const started = Date.now();
  const allowPrivate = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test' || panelEnv('UPTIME_ALLOW_PRIVATE') === '1';
  try {
    if (monitor.type === 'http') {
      let currentUrl = monitor.target;
      let res: Response | null = null;
      const maxRedirects = 5;
      for (let hop = 0; hop <= maxRedirects; hop++) {
        const attempt = await outboundFetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(monitor.timeout_ms),
          headers: { 'User-Agent': 'DementiaPanel-Uptime/1.0' },
        }, { allowHttp: true, allowLoopback: allowPrivate, allowPrivate });
        if (attempt.status >= 300 && attempt.status < 400) {
          const location = attempt.headers.get('location');
          attempt.body?.cancel().catch(() => {});
          if (location && hop < maxRedirects) {
            currentUrl = new URL(location, currentUrl).toString();
            continue;
          }
          if (location) {
            return { status: 'down', latency_ms: Date.now() - started, error: 'Слишком много перенаправлений' };
          }
        }
        res = attempt;
        break;
      }
      if (!res) {
        return { status: 'down', latency_ms: Date.now() - started, error: 'Не удалось получить ответ HTTP' };
      }
      const latency = Date.now() - started;

      if (res.status !== monitor.expected_status) {
        res.body?.cancel().catch(() => {});
        return {
          status: 'down',
          latency_ms: latency,
          error: `HTTP ${res.status} (ожидался ${monitor.expected_status})`,
        };
      }

      if (monitor.keyword) {
        const body = await readTextPrefix(res, MAX_BODY_BYTES);
        if (!body.includes(monitor.keyword)) {
          return {
            status: 'down',
            latency_ms: latency,
            error: `Ключевое слово «${monitor.keyword}» не найдено в ответе`,
          };
        }
      } else {
        res.body?.cancel().catch(() => {});
      }

      let sslExpiresAt: string | null | undefined;
      if (monitor.check_ssl && currentUrl.startsWith('https://')) {
        const parsed = new URL(currentUrl);
        const port = parsed.port ? Number(parsed.port) : 443;
        // Адрес проверяется тем же классификатором, что и основной запрос, и закрепляется за TLS-соединением
        const ips = await assertSafeOutboundHost(parsed.hostname, { allowLoopback: allowPrivate, allowPrivate });
        sslExpiresAt = await inspectTlsExpiry(parsed.hostname, port, monitor.timeout_ms, ips[0]);
      }

      return { status: 'up', latency_ms: latency, error: null, ssl_expires_at: sslExpiresAt };
    }

    if (monitor.type === 'tcp') {
      const ips = await assertSafeOutboundHost(monitor.target, { allowLoopback: allowPrivate, allowPrivate });
      const port = monitor.port ?? 80;
      await new Promise<void>((resolve, reject) => {
        const socket = net.createConnection({ host: ips[0], port });
        socket.setTimeout(monitor.timeout_ms, () => {
          socket.destroy();
          reject(new Error(`Таймаут подключения (${monitor.timeout_ms} мс)`));
        });
        socket.once('connect', () => {
          socket.destroy();
          resolve();
        });
        socket.once('error', (err) => {
          socket.destroy();
          reject(err);
        });
      });
      return { status: 'up', latency_ms: Date.now() - started, error: null };
    }

    // dns
    await withTimeout(dns.lookup(monitor.target), monitor.timeout_ms, `Таймаут DNS-запроса (${monitor.timeout_ms} мс)`);
    return { status: 'up', latency_ms: Date.now() - started, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Неизвестная ошибка';
    return { status: 'down', latency_ms: Date.now() - started, error: message.slice(0, 300) };
  }
}
