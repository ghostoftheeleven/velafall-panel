import { Request, Response, NextFunction } from 'express';
import { AuthService, type SessionUser } from '../services/auth.service.js';
import { ApiKeyService, type ValidatedApiKey } from '../services/api-key.service.js';
import { withEventActor } from '../services/event-context.js';

export interface AuthenticatedRequest extends Request {
  user?: SessionUser;
  apiKey?: ValidatedApiKey;
}

export function getBearerToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7).trim();
  }
  return undefined;
}

/**
 * Гостю разрешено только чтение этих адресов (белый список: новый маршрут по умолчанию для гостя закрыт).
 * Нет здесь намеренно: конфиги и QR клиентов, ссылки подписок, резервные копии, перенос панели, Telegram,
 * настройки HTTPS и входа, список сессий, журнал обновления — всё, из чего можно получить секрет или управлять панелью.
 */
const GUEST_READABLE: RegExp[] = [
  /^\/api\/auth\/me$/,
  /^\/api\/servers$/,
  /^\/api\/servers\/\d+$/,
  /^\/api\/servers\/\d+\/clients$/,
  /^\/api\/subscribers$/,
  /^\/api\/settings$/,
  /^\/api\/probes$/,
  /^\/api\/probes\/countries$/,
  /^\/api\/bridges$/,
  /^\/api\/events$/,
  /^\/api\/partners$/,
  /^\/api\/partners\/\d+\/clients$/,
  /^\/api\/remote-panels$/,
  /^\/api\/version$/,
  /^\/api\/plugins$/,
];

/** Поля, которые гость не видит ни в одном ответе (токены подписок дают рабочие конфиги с приватными ключами) */
const GUEST_HIDDEN_FIELDS = new Set([
  'token', 'token_hash', 'preshared_key', 'client_private_key', 'server_private_key', 'client_uuid',
  'ssh_password', 'ssh_key', 'password', 'private_key', 'stub_token', 'cdn_key', 'cdn_cert',
  // token_hint — верификатор фрагмента живого токена партнёра; last_ip/ssh_* — разведданные о нодах и партнёрах
  'token_hint', 'last_ip', 'ssh_user', 'ssh_port', 'host_key',
]);

function redactForGuest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactForGuest);
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!GUEST_HIDDEN_FIELDS.has(key)) result[key] = redactForGuest(item);
    }
    return result;
  }
  return value;
}

const OPERATOR_ALLOWED: { methods: Set<string>; pattern: RegExp }[] = [
  { methods: new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']), pattern: /^\/api\/subscribers(\/.*)?$/ },
  { methods: new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']), pattern: /^\/api\/p\/sirena(\/.*)?$/ },
  { methods: new Set(['GET', 'HEAD']), pattern: /^\/api\/uptime(\/.*)?$/ },
  { methods: new Set(['POST']), pattern: /^\/api\/servers\/\d+\/sync$/ },
  { methods: new Set(['PUT']), pattern: /^\/api\/servers\/\d+\/tags$/ },
];

export function isOperatorAllowed(method: string, path: string): boolean {
  if (isGuestAllowed(method, path)) return true;
  const upper = method.toUpperCase();
  return OPERATOR_ALLOWED.some((rule) => rule.methods.has(upper) && rule.pattern.test(path));
}

export function isGuestAllowed(method: string, path: string): boolean {
  if (method === 'POST' && path === '/api/auth/logout') return true;
  if (method !== 'GET' && method !== 'HEAD') return false;
  return GUEST_READABLE.some((pattern) => pattern.test(path));
}

// Токен принимается только из заголовка Authorization: в URL он утекает в историю браузера и логи прокси
export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const token = getBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Необходима авторизация' });
  }

  if (ApiKeyService.isApiKeyToken(token)) {
    const apiKey = ApiKeyService.validate(token);
    if (!apiKey) {
      return res.status(401).json({ error: 'API-ключ недействителен или истёк' });
    }
    const path = req.originalUrl.split('?')[0].replace(/(.)\/+$/, '$1');
    if (!ApiKeyService.isAllowed(apiKey.scopes, req.method, path)) {
      return res.status(403).json({ error: 'Недостаточно прав API-ключа' });
    }
    req.apiKey = apiKey;
    req.user = { id: 0, username: `apikey:${apiKey.name}`, role: 'admin' };
    return withEventActor(`apikey:${apiKey.id}`, req.ip, res, next);
  }

  const user = AuthService.validateSession(token);
  if (!user) {
    return res.status(401).json({ error: 'Сессия истекла или недействительна' });
  }

  if (user.role === 'guest') {
    // Путь без строки запроса и без хвостового слэша; всё, что не совпало дословно (регистр, %-коды), отклоняется
    const path = req.originalUrl.split('?')[0].replace(/(.)\/+$/, '$1');
    if (!isGuestAllowed(req.method, path)) {
      return res.status(403).json({ error: 'Гостевой доступ: только просмотр', guest: true });
    }
    const json = res.json.bind(res);
    res.json = (body?: unknown) => json(redactForGuest(body));
  } else if (user.role === 'operator') {
    const path = req.originalUrl.split('?')[0].replace(/(.)\/+$/, '$1');
    if (!isOperatorAllowed(req.method, path)) {
      return res.status(403).json({ error: 'Доступ оператора ограничен: раздел доступен только администратору', operator: true });
    }
    // На маршрутах подписчиков оператору нужен token подписки; на остальных маршрутах скрываем служебные поля и метаданные SSH/партнёров
    if (!/^\/api\/subscribers(\/|$)/.test(path)) {
      const json = res.json.bind(res);
      res.json = (body?: unknown) => json(redactForGuest(body));
    }
  }

  req.user = user;
  AuthService.touchSession(token);
  withEventActor(`${user.role}:${user.username}`, req.ip, res, next);
}
