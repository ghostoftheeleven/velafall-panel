import { db } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import { HttpError } from '../utils/http.js';
import { isValidPort } from '../utils/net.js';

/**
 * Общие проверки и выборки серверов для панели и расширений
 */
const MAX_SERVER_TAGS = 16;
const MAX_SERVER_TAG_LEN = 32;

export function parseServerTags(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).slice(0, MAX_SERVER_TAGS);
  } catch {
    return [];
  }
}

export function normalizeServerTags(input: unknown): string[] {
  if (!Array.isArray(input)) throw new HttpError(400, 'Теги должны быть массивом строк');
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== 'string') throw new HttpError(400, 'Каждый тег должен быть строкой');
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_SERVER_TAG_LEN) {
      throw new HttpError(400, `Длина тега не должна превышать ${MAX_SERVER_TAG_LEN} символов`);
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length > MAX_SERVER_TAGS) {
      throw new HttpError(400, `Не более ${MAX_SERVER_TAGS} тегов на сервер`);
    }
  }
  return result;
}

export function getServerOr404(id: number): ServerRow {
  const server = db.prepare('SELECT * FROM server_records WHERE id = ?').get(id) as ServerRow | undefined;
  if (!server) throw new HttpError(404, 'Сервер не найден');
  return server;
}

/**
 * Нодами партнёра управляет панель владельца: SSH, установка и параметры здесь недоступны
 */
export function getLocalServerOr404(id: number): ServerRow {
  const server = getServerOr404(id);
  if (server.remote_panel_id) {
    throw new HttpError(400, 'Это нода партнёра: её настройками управляет владелец. Отключить её можно в разделе «Партнёры».');
  }
  return server;
}

export function validateName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'Имя сервера обязательно');
  if (name.trim().length > 64) throw new HttpError(400, 'Имя сервера не длиннее 64 символов');
  return name.trim();
}

export function validateSshUser(user: unknown): string {
  if (typeof user !== 'string' || !/^[a-z_][a-z0-9_.-]{0,31}$/i.test(user)) {
    throw new HttpError(400, 'Некорректное имя SSH-пользователя');
  }
  return user;
}

export function validatePort(value: unknown, label: string): number {
  const port = Number(value);
  if (!isValidPort(port)) throw new HttpError(400, `${label} должен быть числом от 1 до 65535`);
  return port;
}

export function validateKey(value: unknown): string {
  if (typeof value !== 'string' || !value.includes('PRIVATE KEY')) {
    throw new HttpError(400, 'SSH-ключ должен быть в формате PEM/OpenSSH (-----BEGIN ... PRIVATE KEY-----)');
  }
  return value.trim() + '\n';
}
