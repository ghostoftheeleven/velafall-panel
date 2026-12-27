import { trackActivity } from '../services/activity.js';
import type { NextFunction, Request, RequestHandler, Response as ExpressResponse } from 'express';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * Обёртка для async-обработчиков: отклонённый промис передаётся в error middleware.
 */
export function asyncHandler<T extends Request = Request>(
  fn: (req: T, res: ExpressResponse, next: NextFunction) => unknown
): RequestHandler {
  return (req, res, next) => {
    // После закрытия сокета обработчик может ещё пользоваться БД.
    const handle = async () => fn(req as T, res, next);
    const read = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
    void trackActivity(handle, read ? 'shutdown' : 'write').catch(next);
  };
}

/**
 * Имя файла для Content-Disposition: ASCII-фолбэк + RFC 5987 для UTF-8.
 */
export function contentDisposition(type: 'inline' | 'attachment', filename: string): string {
  const safe = filename.replace(/[\r\n"\\/]/g, '_').slice(0, 120) || 'file';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

/**
 * Значение заголовка, допускающее любые символы (HAPP/Streisand понимают префикс base64:).
 */
export function base64HeaderValue(value: string): string {
  return `base64:${Buffer.from(value, 'utf-8').toString('base64')}`;
}

export function parseId(value: unknown): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError(400, 'Некорректный идентификатор');
  }
  return id;
}

/**
 * Читает тело ответа с жёстким ограничением размера: отклоняет сразу по Content-Length,
 * а при потоковом чтении обрывает загрузку, как только лимит превышен (защита от гигантских ответов).
 */
export async function readBodyLimited(response: Response, maxBytes: number, label: string): Promise<Buffer> {
  const tooBig = () => new HttpError(400, `${label} слишком большой (максимум ${Math.round(maxBytes / 1024)} КБ)`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooBig();
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) throw tooBig();
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooBig();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

/**
 * Читает текстовый ответ с жёстким лимитом байт (совместим с минимальными mock-объектами в тестах).
 */
export async function readTextLimited(response: Response, maxBytes: number, label: string): Promise<string> {
  if (response.headers && typeof response.headers.get === 'function' && (response.body || typeof response.arrayBuffer === 'function')) {
    return (await readBodyLimited(response, maxBytes, label)).toString('utf-8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf-8') > maxBytes) {
    throw new HttpError(400, `${label} слишком большой (максимум ${Math.round(maxBytes / 1024)} КБ)`);
  }
  return text;
}

/**
 * Читает и парсит JSON-ответ с ограничением размера тела.
 */
export async function readJsonLimited<T = unknown>(response: Response, maxBytes: number, label: string): Promise<T> {
  if (response.headers && typeof response.headers.get === 'function' && (response.body || typeof response.arrayBuffer === 'function')) {
    const raw = (await readBodyLimited(response, maxBytes, label)).toString('utf-8');
    return JSON.parse(raw) as T;
  }
  return await response.json() as T;
}
