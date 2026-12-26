import express, { type RequestHandler } from 'express';

// rawBody нужен для проверки HMAC-подписи запросов переноса: подписываются точные байты тела
const parser = (limit: string) => express.json({
    limit,
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody?: Buffer }).rawBody = buf;
    },
  });
const standard = parser('1mb');
const inspect = parser('1400kb'); // Один двоичный МиБ в base64 плюс JSON.
// Express 5 оставляет req.body undefined, если тело не разобрано.
export const jsonBody: RequestHandler[] = [
  (req, res, next) => (req.method === 'POST' && req.path === '/api/p/sirena/packages/inspect'
    ? inspect : standard)(req, res, next),
  (req, _res, next) => {
    req.body ??= {};
    next();
  },
];
