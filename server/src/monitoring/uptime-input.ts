import { db } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import type { UptimeMonitorType, UptimeMonitorRow, StatusAnnouncement, StatusAnnouncementInput, UptimeMonitorInput } from './uptime.js';

const HOST_RE = /^[a-zA-Z0-9._:-]{1,253}$/;
export function normalizeInput(raw: Partial<UptimeMonitorInput>, existing?: UptimeMonitorRow): UptimeMonitorInput {
  const name = typeof raw.name === 'string' ? raw.name.trim() : existing?.name ?? '';
  if (!name || name.length > 80) {
    throw new HttpError(400, 'Название проверки должно быть от 1 до 80 символов');
  }

  const type = (raw.type ?? existing?.type) as UptimeMonitorType;
  if (type !== 'http' && type !== 'tcp' && type !== 'dns') {
    throw new HttpError(400, 'Тип проверки должен быть http, tcp или dns');
  }

  const target = typeof raw.target === 'string' ? raw.target.trim() : existing?.target ?? '';
  if (!target || target.length > 512) {
    throw new HttpError(400, 'Укажите корректную цель проверки');
  }

  let port: number | null = raw.port !== undefined ? (raw.port === null ? null : Number(raw.port)) : (existing?.port ?? null);
  if (type === 'http') {
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      throw new HttpError(400, 'Для HTTP-проверки укажите полный URL (http:// или https://)');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new HttpError(400, 'Поддерживаются только протоколы http:// и https://');
    }
    if (parsed.username || parsed.password) {
      throw new HttpError(400, 'URL проверки не должен содержать логин или пароль');
    }
    port = null;
  } else if (type === 'tcp') {
    if (!HOST_RE.test(target)) {
      throw new HttpError(400, 'Некорректный хост или IP-адрес для TCP-проверки');
    }
    if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
      throw new HttpError(400, 'Для TCP-проверки укажите порт от 1 до 65535');
    }
  } else {
    if (!HOST_RE.test(target)) {
      throw new HttpError(400, 'Некорректное доменное имя для DNS-проверки');
    }
    port = null;
  }

  const intervalSec = raw.interval_sec !== undefined ? Number(raw.interval_sec) : (existing?.interval_sec ?? 60);
  if (!Number.isInteger(intervalSec) || intervalSec < 15 || intervalSec > 3600) {
    throw new HttpError(400, 'Интервал проверки должен быть от 15 до 3600 секунд');
  }

  const timeoutMs = raw.timeout_ms !== undefined ? Number(raw.timeout_ms) : (existing?.timeout_ms ?? 10000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
    throw new HttpError(400, 'Таймаут должен быть от 1000 до 30000 мс');
  }

  const expectedStatus = raw.expected_status !== undefined ? Number(raw.expected_status) : (existing?.expected_status ?? 200);
  if (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599) {
    throw new HttpError(400, 'Ожидаемый HTTP-код должен быть от 100 до 599');
  }

  const keywordRaw = raw.keyword !== undefined ? raw.keyword : existing?.keyword;
  const keyword = typeof keywordRaw === 'string' && keywordRaw.trim() ? keywordRaw.trim().slice(0, 200) : null;

  const serverIdRaw = raw.server_id !== undefined ? raw.server_id : existing?.server_id;
  let serverId: number | null = null;
  if (serverIdRaw !== null && serverIdRaw !== undefined) {
    const parsedId = Number(serverIdRaw);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      throw new HttpError(400, 'Некорректный ID сервера');
    }
    const exists = db.prepare('SELECT id FROM servers WHERE id = ?').get(parsedId);
    if (!exists) throw new HttpError(404, 'Указанный сервер не найден');
    serverId = parsedId;
  }

  const checkSsl = raw.check_ssl !== undefined ? Boolean(raw.check_ssl) : Boolean(existing?.check_ssl ?? 1);
  const notifyTelegram = raw.notify_telegram !== undefined ? Boolean(raw.notify_telegram) : Boolean(existing?.notify_telegram ?? 1);
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : Boolean(existing?.enabled ?? 1);

  const groupRaw = raw.component_group !== undefined ? raw.component_group : existing?.component_group;
  let componentGroup: string | null = null;
  if (groupRaw !== null && groupRaw !== undefined) {
    if (typeof groupRaw !== 'string') {
      throw new HttpError(400, 'Группа компонента должна быть строкой до 64 символов');
    }
    componentGroup = groupRaw.trim();
    if (componentGroup.length > 64) {
      throw new HttpError(400, 'Группа компонента должна быть не длиннее 64 символов');
    }
    componentGroup ||= null;
  }

  return {
    name,
    type,
    target,
    port,
    interval_sec: intervalSec,
    timeout_ms: timeoutMs,
    expected_status: expectedStatus,
    keyword,
    check_ssl: checkSsl,
    server_id: serverId,
    notify_telegram: notifyTelegram,
    enabled,
    component_group: componentGroup,
  };
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function validCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function parseOptionalIsoDate(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, `${field} должна быть ISO-датой или null`);
  }
  const text = value.trim();
  const match = ISO_DATE_RE.exec(text);
  if (!match) {
    throw new HttpError(400, `${field} должна быть ISO-датой или null`);
  }
  const [, year, month, day, hour, minute, second] = match;
  if (
    !validCalendarDate(Number(year), Number(month), Number(day))
    || (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59 || Number(second ?? 0) > 59))
  ) {
    throw new HttpError(400, `${field} должна быть ISO-датой или null`);
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw new HttpError(400, `${field} должна быть ISO-датой или null`);
  }
  return new Date(parsed).toISOString();
}

export function normalizeAnnouncementInput(
  raw: StatusAnnouncementInput,
  existing?: StatusAnnouncement,
): Omit<StatusAnnouncement, 'id' | 'created_at'> {
  const kind = raw.kind !== undefined ? raw.kind : existing?.kind ?? 'announcement';
  if (kind !== 'announcement' && kind !== 'maintenance') {
    throw new HttpError(400, 'Тип записи должен быть announcement или maintenance');
  }
  const severity = raw.severity !== undefined ? raw.severity : existing?.severity ?? 'info';
  if (severity !== 'info' && severity !== 'warn' && severity !== 'bad') {
    throw new HttpError(400, 'Важность должна быть info, warn или bad');
  }

  const titleRaw = raw.title !== undefined ? raw.title : existing?.title;
  const title = typeof titleRaw === 'string' ? titleRaw.trim() : '';
  if (!title || title.length > 160) {
    throw new HttpError(400, 'Заголовок должен быть от 1 до 160 символов');
  }

  const bodyRaw = raw.body !== undefined ? raw.body : existing?.body ?? '';
  if (typeof bodyRaw !== 'string' || bodyRaw.length > 2000) {
    throw new HttpError(400, 'Текст должен быть не длиннее 2000 символов');
  }

  const startsRaw = raw.starts_at !== undefined ? raw.starts_at : existing?.starts_at ?? null;
  const endsRaw = raw.ends_at !== undefined ? raw.ends_at : existing?.ends_at ?? null;
  const startsAt = parseOptionalIsoDate(startsRaw, 'Дата начала');
  const endsAt = parseOptionalIsoDate(endsRaw, 'Дата окончания');
  if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) {
    throw new HttpError(400, 'Дата окончания должна быть позже даты начала');
  }

  if (raw.active !== undefined && typeof raw.active !== 'boolean' && raw.active !== 0 && raw.active !== 1) {
    throw new HttpError(400, 'Поле active должно быть булевым');
  }
  const active = raw.active !== undefined ? Boolean(raw.active) : existing ? Boolean(existing.active) : true;
  return { kind, severity, title, body: bodyRaw, starts_at: startsAt, ends_at: endsAt, active: active ? 1 : 0 };
}

export function sameHistoryScope(before: UptimeMonitorRow, after: UptimeMonitorRow): boolean {
  return before.type === after.type
    && before.target === after.target
    && before.port === after.port
    && before.expected_status === after.expected_status
    && before.keyword === after.keyword;
}

export function sameCheckDefinition(before: UptimeMonitorRow, after: UptimeMonitorRow): boolean {
  return sameHistoryScope(before, after) && before.timeout_ms === after.timeout_ms;
}
