import { features } from '../features/index.js';
import { db } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import { decryptSecret, encryptSecret } from './secrets.service.js';

const fields = {
  get panel() { return ['public_url', ...(features.settings?.fields ?? [])]; },
  appearance: ['title', 'description', 'update_interval', 'remind_days', 'remind_usage', 'announce', 'announce_url',
    'support_url', 'support_email', 'web_page_url', 'sort_order', 'hide_url', 'clash_auto'],
  budgets: ['RUB', 'USD', 'EUR'],
};
type Scope = keyof typeof fields;
export function parseScope(value: unknown): Scope {
  if (typeof value !== 'string' || !Object.hasOwn(fields, value)) throw new HttpError(404, 'Раздел истории не найден');
  return value as Scope;
}

function pick(scope: Scope, source: object) {
  return Object.fromEntries(fields[scope].map(key => [key, (source as Record<string, unknown>)[key]]));
}

// Вызывается внутри той же транзакции, что и запись настроек.
export function recordSettings(scope: Scope, actor: string, before: object, after: object) {
  const snapshot = pick(scope, before);
  const current = pick(scope, after);
  const changed = fields[scope].filter(key => snapshot[key] !== current[key]);
  if (!changed.length) return;
  db.prepare('INSERT INTO settings_history(scope,actor,fields,snapshot) VALUES(?,?,?,?)')
    .run(scope, actor, JSON.stringify(changed), encryptSecret(JSON.stringify(snapshot)));
  db.prepare("DELETE FROM settings_history WHERE created_at < datetime('now','-30 days')").run();
  db.prepare('DELETE FROM settings_history WHERE scope=? AND id NOT IN (SELECT id FROM settings_history WHERE scope=? ORDER BY id DESC LIMIT 50)')
    .run(scope, scope);
}

const recent = "scope=? AND created_at >= datetime('now','-30 days')";
export function listSettingsHistory(scope: Scope) {
  return db.prepare(`SELECT id, actor, fields, comment, strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS created_at
    FROM settings_history WHERE ${recent} ORDER BY id DESC LIMIT 50`).all(scope)
    .map(row => ({ ...row, fields: JSON.parse(String(row.fields)) }));
}

export function previewSettings(scope: Scope, id: number) {
  const row = db.prepare(`SELECT snapshot FROM settings_history WHERE ${recent} AND id=?`).get(scope, id);
  if (!row) throw new HttpError(404, 'Версия настроек не найдена');
  const snapshot = JSON.parse(decryptSecret(String(row.snapshot)) ?? 'null');
  if (!snapshot || typeof snapshot !== 'object') throw new HttpError(409, 'Снимок недоступен');
  return pick(scope, snapshot);
}

export function commentSettings(scope: Scope, id: number, comment: unknown) {
  if (typeof comment !== 'string' || comment.length > 300) throw new HttpError(400, 'Комментарий должен быть не длиннее 300 символов');
  if (!db.prepare(`UPDATE settings_history SET comment=? WHERE ${recent} AND id=?`).run(comment.trim(), scope, id).changes) {
    throw new HttpError(404, 'Версия настроек не найдена');
  }
}
