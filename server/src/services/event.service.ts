import { db } from '../db/index.js';
import { TelegramService } from './telegram.service.js';
import { eventActor } from './event-context.js';
import { isIP } from 'node:net';

export type EventLevel = 'info' | 'warning' | 'error';

export interface PanelEvent {
  id?: number;
  level: EventLevel;
  type: string;
  message: string;
  entity_kind?: string | null;
  entity_id?: string | null;
  created_at?: string;
}

export class EventService {
  static readonly PRUNE_EVERY = 50;
  private static insertsSincePrune = 0;

  static prune(): void {
    db.prepare('DELETE FROM events WHERE id < (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET 4999)').run();
    this.insertsSincePrune = 0;
  }

  static log(input: EventLevel | 'warn', type: string, message: string, entity?: { kind: string; id: number | string },
    options?: { silent?: boolean; actor?: string; ip?: string; service?: string; port?: number | null }): void {
    // Runtime-плагины, в частности Сирена, также используют короткое имя уровня.
    const level = input === 'warn' ? 'warning' : input;
    const audit = eventActor();
    const ip = options?.ip ?? audit?.ip;
    db.prepare(`INSERT INTO events(level, type, message, entity_kind, entity_id,
      audit_actor, audit_ip, audit_service, audit_port) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      level,
      type.slice(0, 100),
      message.slice(0, 2000),
      entity?.kind.slice(0, 50) ?? null,
      entity ? String(entity.id).slice(0, 100) : null,
      (options?.actor ?? audit?.actor)?.replace(/\p{Cc}/gu, ' ').slice(0, 100) ?? null,
      ip && isIP(ip) ? ip : null,
      options?.service?.slice(0, 64) ?? null,
      options?.port ?? null,
    );
    this.insertsSincePrune++;
    if (this.insertsSincePrune >= this.PRUNE_EVERY) {
      this.prune();
    }
    if (!options?.silent) void TelegramService.deliverEvent({ level, type, message });
  }

  /** `hideAccount` — без событий входа и учётной записи (их не показывают гостю: в них логин администратора и адреса) */
  static list(options: { level?: EventLevel; limit?: number; offset?: number; hideAccount?: boolean }): { items: PanelEvent[]; total: number } {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const offset = Math.min(Math.max(Math.trunc(options.offset ?? 0), 0), 100000);
    const conditions: string[] = [];
    const params: string[] = [];
    if (options.level === 'warning') {
      conditions.push("level IN ('warning', 'warn')");
    } else if (options.level) {
      conditions.push('level = ?');
      params.push(options.level);
    }
    if (options.hideAccount) conditions.push("type NOT LIKE 'auth.%' AND type NOT LIKE 'admin\\_%' ESCAPE '\\'");
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = (db.prepare(`SELECT COUNT(*) AS c FROM events ${where}`).get(...params) as { c: number }).c;
    const items = db.prepare(`SELECT id, CASE level WHEN 'warn' THEN 'warning' ELSE level END AS level,
      type, message, entity_kind, entity_id, created_at FROM events ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as unknown as PanelEvent[];
    return { items, total };
  }
}
