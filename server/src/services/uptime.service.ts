import { normalizeInput, normalizeAnnouncementInput, sameHistoryScope, sameCheckDefinition } from '../monitoring/uptime-input.js';
import { defaultExecuteCheck } from '../monitoring/uptime-check.js';
import { enrichMonitor, publicStatus } from '../monitoring/uptime-history.js';
import { openIncident, closeIncident } from './incident.service.js';
import { db, getSetting, setSetting, transaction } from '../db/index.js';
import { HttpError } from '../utils/http.js';
import { EventService } from './event.service.js';
import { TelegramService } from './telegram.service.js';
import { LiveService } from './live.service.js';
import { encryptSecret, decryptSecret } from './secrets.service.js';
import type { UptimeStatus, UptimeMonitorRow, UptimeCheckRow, UptimeMonitorView, StatusAnnouncement, StatusAnnouncementInput, PublicStatus, UptimeMonitorInput, UptimeCheckOutcome } from '../monitoring/uptime.js';
import { DAY_MS } from '../monitoring/uptime.js';

export type * from '../monitoring/uptime.js';

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}

const revisionFields = {
  name: 'Название', type: 'Тип', target: 'Цель', port: 'Порт', interval_sec: 'Интервал',
  timeout_ms: 'Таймаут', expected_status: 'Код ответа', keyword: 'Ключевое слово',
  check_ssl: 'Сертификат', server_id: 'Сервер', notify_telegram: 'Telegram', enabled: 'Состояние',
  component_group: 'Группа компонентов',
} satisfies Record<keyof UptimeMonitorInput, string>;

function saveRevision(m: UptimeMonitorRow, actor: string, next?: UptimeMonitorRow) {
  const keys = Object.keys(revisionFields) as (keyof UptimeMonitorInput)[];
  const changed = keys.filter(key => !next || next[key] !== m[key]);
  if (!changed.length) return;
  const settings = Object.fromEntries(keys.map(key => [key, m[key]]));
  db.prepare(`INSERT INTO uptime_revisions(monitor_id,name,actor,removed,fields,snapshot)
    VALUES (?,?,?,?,?,?)`).run(m.id, m.name, actor, next ? 0 : 1,
      changed.map(key => revisionFields[key]).join(', '), encryptSecret(JSON.stringify(settings)));
}

const RETENTION_DAYS = 30;
let lastPruneAt = 0;

export class UptimeService {
  /** Переопределяется в тестах для подмены сетевых проверок */
  static executor: (monitor: UptimeMonitorRow) => Promise<UptimeCheckOutcome> = defaultExecuteCheck;

  private static checkChains = new Map<number, Promise<void>>();

  private static enqueueCheck<T>(id: number, fn: () => Promise<T>): Promise<T> {
    const previous = this.checkChains.get(id) ?? Promise.resolve();
    const next = previous.then(fn);
    const stored = next.then(() => undefined, () => undefined);
    this.checkChains.set(id, stored);
    return next.finally(() => {
      if (this.checkChains.get(id) === stored) this.checkChains.delete(id);
    });
  }

  static getSettings(): { status_page_enabled: boolean; status_page_title: string } {
    return {
      status_page_enabled: getSetting('uptime_status_page_enabled') === '1',
      status_page_title: getSetting('uptime_status_page_title') || 'Статус сервисов',
    };
  }

  static saveSettings(input: { status_page_enabled?: boolean; status_page_title?: string }) {
    if (input.status_page_enabled !== undefined) {
      setSetting('uptime_status_page_enabled', input.status_page_enabled ? '1' : '0');
    }
    if (input.status_page_title !== undefined) {
      const title = String(input.status_page_title).trim().slice(0, 80);
      setSetting('uptime_status_page_title', title || 'Статус сервисов');
    }
    return this.getSettings();
  }

  static listAnnouncements(): StatusAnnouncement[] {
    return db.prepare('SELECT * FROM status_announcements ORDER BY id DESC').all() as unknown as StatusAnnouncement[];
  }

  private static getAnnouncementOr404(id: number): StatusAnnouncement {
    const row = db.prepare('SELECT * FROM status_announcements WHERE id = ?').get(id) as StatusAnnouncement | undefined;
    if (!row) throw new HttpError(404, 'Объявление статус-страницы не найдено');
    return row;
  }

  static createAnnouncement(raw: StatusAnnouncementInput): StatusAnnouncement {
    const data = normalizeAnnouncementInput(raw);
    const info = db.prepare(`
      INSERT INTO status_announcements (kind, severity, title, body, starts_at, ends_at, active)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(data.kind, data.severity, data.title, data.body, data.starts_at, data.ends_at, data.active);
    LiveService.notify('uptime');
    return this.getAnnouncementOr404(Number(info.lastInsertRowid));
  }

  static updateAnnouncement(id: number, raw: StatusAnnouncementInput): StatusAnnouncement {
    const existing = this.getAnnouncementOr404(id);
    const data = normalizeAnnouncementInput(raw, existing);
    db.prepare(`
      UPDATE status_announcements
      SET kind = ?, severity = ?, title = ?, body = ?, starts_at = ?, ends_at = ?, active = ?
      WHERE id = ?
    `).run(data.kind, data.severity, data.title, data.body, data.starts_at, data.ends_at, data.active, id);
    LiveService.notify('uptime');
    return this.getAnnouncementOr404(id);
  }

  static deleteAnnouncement(id: number): void {
    this.getAnnouncementOr404(id);
    db.prepare('DELETE FROM status_announcements WHERE id = ?').run(id);
    LiveService.notify('uptime');
  }

  static list(): UptimeMonitorView[] {
    const rows = db.prepare('SELECT * FROM uptime_monitors ORDER BY id ASC').all() as unknown as UptimeMonitorRow[];
    return rows.map(enrichMonitor);
  }

  static getOr404(id: number): UptimeMonitorRow {
    const row = db.prepare('SELECT * FROM uptime_monitors WHERE id = ?').get(id) as unknown as UptimeMonitorRow | undefined;
    if (!row) throw new HttpError(404, 'Проверка мониторинга не найдена');
    return row;
  }

  static create(raw: UptimeMonitorInput): UptimeMonitorView {
    const data = normalizeInput(raw);
    const info = db
      .prepare(
        `INSERT INTO uptime_monitors (name, type, target, port, interval_sec, timeout_ms, expected_status, keyword, check_ssl, server_id, notify_telegram, enabled, component_group)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        data.name,
        data.type,
        data.target,
        data.port ?? null,
        data.interval_sec ?? 60,
        data.timeout_ms ?? 10000,
        data.expected_status ?? 200,
        data.keyword ?? null,
        data.check_ssl ? 1 : 0,
        data.server_id ?? null,
        data.notify_telegram ? 1 : 0,
        data.enabled ? 1 : 0,
        data.component_group ?? null,
      );
    const created = this.getOr404(Number(info.lastInsertRowid));
    LiveService.notify('uptime');
    return enrichMonitor(created);
  }

  static update(id: number, raw: Partial<UptimeMonitorInput>, actor = 'Система'): UptimeMonitorView {
    const existing = this.getOr404(id);
    const data = normalizeInput(raw, existing);
    const keepSslExpiry = data.type === 'http'
      && data.check_ssl
      && data.enabled
      && Boolean(existing.check_ssl)
      && Boolean(existing.enabled)
      && data.type === existing.type
      && data.target === existing.target;
    const sslExpiresAt = keepSslExpiry ? existing.ssl_expires_at : null;
    transaction(() => {
      db.prepare(
        `UPDATE uptime_monitors
         SET name = ?, type = ?, target = ?, port = ?, interval_sec = ?, timeout_ms = ?,
             expected_status = ?, keyword = ?, check_ssl = ?, server_id = ?, notify_telegram = ?, enabled = ?, ssl_expires_at = ?, component_group = ?
         WHERE id = ?`,
      ).run(
        data.name,
        data.type,
        data.target,
        data.port ?? null,
        data.interval_sec ?? 60,
        data.timeout_ms ?? 10000,
        data.expected_status ?? 200,
        data.keyword ?? null,
        data.check_ssl ? 1 : 0,
        data.server_id ?? null,
        data.notify_telegram ? 1 : 0,
        data.enabled ? 1 : 0,
        sslExpiresAt,
        data.component_group ?? null,
        id,
      );
      const updated = this.getOr404(id);
      saveRevision(existing, actor, updated);
      if (!sameCheckDefinition(existing, updated) || existing.enabled !== updated.enabled) {
        db.prepare('UPDATE uptime_monitors SET check_revision=check_revision+1 WHERE id=?').run(id);
      }
      if (!sameHistoryScope(existing, updated)) {
        closeIncident(id, 'changed');
        db.prepare(`UPDATE uptime_monitors SET status='pending',last_checked_at=NULL,last_error=NULL,
          history_after_id=(SELECT COALESCE(MAX(id),0) FROM uptime_checks),
          last_latency_ms=NULL,fail_count=0,maintenance_start=NULL,maintenance_end=NULL,recheck_due=0 WHERE id=?`).run(id);
      }
    });
    EventService.log('info', 'uptime.changed', 'Изменены настройки проверки', { kind: 'uptime', id }, { silent: true });
    const updated = this.getOr404(id);
    LiveService.notify('uptime');
    return enrichMonitor(updated);
  }

  static maintenance(id: number, input: { start?: string; minutes?: number } | null): UptimeMonitorView {
    const m = this.getOr404(id);
    const now = Date.now();
    let start = null;
    let end = null;
    if (input !== null) {
      const time = input.start === undefined ? now : typeof input.start === 'string' ? Date.parse(input.start) : NaN;
      const minutes = input.minutes;
      if ((input.start !== undefined && (typeof input.start !== 'string' || !input.start.includes('T')))
          || !Number.isFinite(time) || time < now - 60000 || time > now + 365 * 86400000
          || !minutes || !Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
        throw new HttpError(400, 'Укажите начало в ближайший год и длительность от 1 до 10080 минут');
      }
      start = new Date(Math.max(time, now)).toISOString();
      end = new Date(Math.max(time, now) + minutes * 60000).toISOString();
    }
    const due = m.recheck_due + (m.maintenance_start && Date.parse(m.maintenance_start) <= now ? 1 : 0);
    db.prepare('UPDATE uptime_monitors SET maintenance_start=?, maintenance_end=?, recheck_due=? WHERE id=?')
      .run(start, end, due, id);
    EventService.log('info', input ? 'uptime.scheduled' : 'uptime.cancelled',
      input ? 'Назначено обслуживание' : 'Обслуживание отменено', { kind: 'uptime', id }, { silent: true });
    LiveService.notify('uptime');
    return enrichMonitor(this.getOr404(id));
  }

  static revisions(removed: boolean) {
    return db.prepare(`SELECT id,monitor_id,name,actor,removed,fields,created_at FROM uptime_revisions
      WHERE removed=? AND created_at >= datetime('now','-30 days')
        AND (removed=1 OR EXISTS (SELECT 1 FROM uptime_monitors WHERE id=uptime_revisions.monitor_id))
      ORDER BY id DESC LIMIT 100`).all(removed ? 1 : 0);
  }

  static restoreRevision(revisionId: number, actor: string) {
    return transaction(() => {
      const entry = db.prepare(`SELECT monitor_id,removed,snapshot FROM uptime_revisions
        WHERE id=? AND created_at >= datetime('now','-30 days')`).get(revisionId) as
        { monitor_id: number; removed: number; snapshot: string } | undefined;
      if (!entry) throw new HttpError(404, 'Версия недоступна или срок хранения истёк');
      const input = JSON.parse(decryptSecret(entry.snapshot)!) as UptimeMonitorInput;
      if (input.server_id && !db.prepare('SELECT 1 FROM servers WHERE id=?').get(input.server_id)) input.server_id = null;
      if (!entry.removed) return this.update(entry.monitor_id, input, actor);
      const restored = this.create({ ...input, enabled: false });
      db.prepare('DELETE FROM uptime_revisions WHERE id=?').run(revisionId);
      EventService.log('info', 'uptime.restored', 'Проверка восстановлена на паузе', { kind: 'uptime', id: restored.id }, { silent: true });
      return restored;
    });
  }

  static remove(id: number, actor = 'Система'): void {
    const monitor = this.getOr404(id);
    transaction(() => {
      saveRevision(monitor, actor);
      closeIncident(id, 'deleted');
      db.prepare('DELETE FROM uptime_monitors WHERE id = ?').run(id);
    });
    LiveService.notify('uptime');
  }

  static getChecks(id: number, limit = 100): UptimeCheckRow[] {
    const monitor = this.getOr404(id);
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return db
      .prepare('SELECT * FROM uptime_checks WHERE monitor_id = ? AND id > ? ORDER BY id DESC LIMIT ?')
      .all(id, monitor.history_after_id, safeLimit) as unknown as UptimeCheckRow[];
  }

  static async checkOne(id: number, manual = false): Promise<UptimeMonitorView> {
    return this.enqueueCheck(id, () => this.performCheck(id, manual));
  }

  private static async performCheck(id: number, manual: boolean): Promise<UptimeMonitorView> {
    const monitor = this.getOr404(id);
    if (!manual && !monitor.enabled) return enrichMonitor(monitor);
    const startedAt = new Date().toISOString();
    const outcome = await this.executor(monitor);
    // Пока шла проверка, монитор могли изменить или удалить — перечитываем актуальную строку
    const fresh = db.prepare('SELECT * FROM uptime_monitors WHERE id = ?').get(id) as unknown as UptimeMonitorRow | undefined;
    if (!fresh) throw new HttpError(404, 'Проверка мониторинга не найдена');
    if (monitor.check_revision !== fresh.check_revision || !sameCheckDefinition(monitor, fresh)) return enrichMonitor(fresh);
    const nowIso = new Date().toISOString();

    const expired = !!fresh.maintenance_end && fresh.maintenance_end <= nowIso;
    // Проверка, начавшаяся до конца окна, не заменяет контрольный запрос после работ.
    const crossed = expired && startedAt < fresh.maintenance_end!;
    // Отмена во время запроса оставляет результат в истории, но требует нового опроса.
    const cancelledDuringCheck = fresh.recheck_due !== monitor.recheck_due;
    const silent = cancelledDuringCheck || (!!fresh.maintenance_start && fresh.maintenance_start <= nowIso && (!expired || crossed));
    const followUp = expired || (!!fresh.recheck_due && !cancelledDuringCheck);
    const entity = { kind: 'uptime', id };
    const prevStatus = fresh.status;
    const nextFailCount = outcome.status === 'down' ? fresh.fail_count + 1 : 0;
    let nextStatus: UptimeStatus = outcome.status;
    // При автоматическом опросе переводим в down со 2-й неудачи подряд (убирает ложные срабатывания)
    if (!manual && outcome.status === 'down' && prevStatus === 'up' && nextFailCount < 2) {
      nextStatus = 'up';
    }

    // Срок SSL применяем только если за время проверки не отключили check_ssl, не поставили паузу и не сменили цель/тип
    const sslMatchesCurrent =
      monitor.type === 'http'
      && fresh.type === 'http'
      && Boolean(fresh.check_ssl)
      && Boolean(fresh.enabled)
      && fresh.target === monitor.target;
    const sslExpiresAt = sslMatchesCurrent ? (outcome.ssl_expires_at ?? null) : null;

    transaction(() => {
      db.prepare(
        `INSERT INTO uptime_checks (monitor_id, status, latency_ms, error, checked_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(id, outcome.status, outcome.latency_ms, outcome.error, nowIso);

      db.prepare(
        `UPDATE uptime_monitors
         SET status = ?, last_checked_at = ?, last_latency_ms = ?, last_error = ?, ssl_expires_at = ?, fail_count = ?
         WHERE id = ?`,
      ).run(nextStatus, nowIso, outcome.latency_ms, outcome.error, sslExpiresAt ?? null, nextFailCount, id);
      if (expired && !crossed) db.prepare('UPDATE uptime_monitors SET maintenance_start=NULL,maintenance_end=NULL WHERE id=?').run(id);
      if (fresh.recheck_due && !cancelledDuringCheck) db.prepare('UPDATE uptime_monitors SET recheck_due=0 WHERE id=?').run(id);
      if (prevStatus !== 'down' && nextStatus === 'down') openIncident(fresh, nowIso, silent);
      if (prevStatus === 'down' && nextStatus === 'up') closeIncident(id, 'recovered', nowIso);
    });

    if ((prevStatus !== 'down' || followUp) && nextStatus === 'down') {
      const msg = `Мониторинг «${fresh.name}» недоступен${outcome.error ? `: ${outcome.error}` : ''}`;
      EventService.log('error', 'uptime.down', msg, entity, { silent });
      if (!silent && fresh.notify_telegram) {
        await TelegramService.notify(`🔴 ${msg}`);
      }
    } else if (prevStatus === 'down' && nextStatus === 'up') {
      const msg = `Мониторинг «${fresh.name}» восстановился (${outcome.latency_ms} мс)`;
      EventService.log('info', 'uptime.up', msg, entity, { silent });
      if (!silent && fresh.notify_telegram) {
        await TelegramService.notify(`🟢 ${msg}`);
      }
    }

    LiveService.notify('uptime');
    return enrichMonitor(this.getOr404(id));
  }

  static pruneOldChecks(nowMs = Date.now()): void {
    db.prepare("DELETE FROM uptime_revisions WHERE created_at < datetime('now','-30 days')").run();
    const cutoffIso = new Date(nowMs - RETENTION_DAYS * DAY_MS).toISOString();
    db.prepare(
      'DELETE FROM uptime_checks WHERE monitor_id IN (SELECT id FROM uptime_monitors) AND checked_at < ?',
    ).run(cutoffIso);
  }

  static async runDueChecks(): Promise<number> {
    const rows = db.prepare('SELECT * FROM uptime_monitors WHERE enabled = 1').all() as unknown as UptimeMonitorRow[];
    const now = Date.now();
    const due = rows.filter((m) => {
      if (this.checkChains.has(m.id)) return false;
      if (m.recheck_due || (m.maintenance_end && Date.parse(m.maintenance_end) <= now) || !m.last_checked_at) return true;
      const last = Date.parse(m.last_checked_at);
      if (!Number.isFinite(last)) return true;
      return now - last >= m.interval_sec * 1000;
    });

    if (due.length > 0) {
      await mapLimit(due, 5, async (m) => {
        try {
          await this.checkOne(m.id, false);
        } catch (err) {
          console.error(`[UPTIME] Ошибка проверки #${m.id}:`, err);
        }
      });
    }

    if (now - lastPruneAt > 3_600_000) {
      lastPruneAt = now;
      this.pruneOldChecks(now);
    }

    return due.length;
  }

  static getPublicStatus(): PublicStatus | null {
    const settings = this.getSettings();
    return settings.status_page_enabled ? publicStatus(settings.status_page_title) : null;
  }
}
