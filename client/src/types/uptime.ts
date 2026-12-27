export type UptimeMonitorType = 'http' | 'tcp' | 'dns';
export type UptimeStatus = 'pending' | 'up' | 'down';

export interface UptimeCheckPoint {
  status: 'up' | 'down';
  latency_ms: number | null;
  checked_at: string;
}

export interface UptimeMonitor {
  id: number;
  name: string;
  /** Группа компонентов на публичной статус-странице; null — общий список */
  component_group?: string | null;
  type: UptimeMonitorType;
  target: string;
  port: number | null;
  interval_sec: number;
  timeout_ms: number;
  expected_status: number;
  keyword: string | null;
  check_ssl: number;
  server_id: number | null;
  notify_telegram: number;
  enabled: number;
  status: UptimeStatus;
  last_checked_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  ssl_expires_at: string | null;
  ssl_days_remaining: number | null;
  fail_count: number;
  uptime_24h: number | null;
  uptime_7d: number | null;
  uptime_30d: number | null;
  avg_latency_24h: number | null;
  /** Начало и конец запланированного обслуживания (ISO UTC); во время него проверки идут, уведомления Telegram отключены */
  maintenance_start: string | null;
  maintenance_end: string | null;
  recent_checks: UptimeCheckPoint[];
}

export interface UptimeIncident {
  id: number;
  monitor_id: number;
  name: string;
  opened_at: string;
  closed_at: string | null;
  /** 1 — сбой попал в окно обслуживания */
  maintenance: number;
  /** Причина закрытия: recovered/deleted/changed; null у открытого инцидента */
  reason: string | null;
}

export interface UptimeIncidentsPage {
  items: UptimeIncident[];
  total: number;
}

/** Безопасная запись хронологии инцидента: без цели монитора, текстов ошибок и внутренних данных */
export interface UptimeIncidentTimelineEntry {
  at: string;
  kind: string;
  state: string;
}

export interface UptimeSettings {
  status_page_enabled: boolean;
  status_page_title: string;
}

export interface UptimeMonitorInput {
  name: string;
  /** Группа компонентов на публичной статус-странице; null/пусто — общий список */
  component_group?: string | null;
  type: UptimeMonitorType;
  target: string;
  port?: number | null;
  interval_sec?: number;
  timeout_ms?: number;
  expected_status?: number;
  keyword?: string | null;
  check_ssl?: boolean;
  server_id?: number | null;
  notify_telegram?: boolean;
  enabled?: boolean;
}

/** Объявление или плановые работы на публичной статус-странице */
export interface StatusAnnouncement {
  id: number;
  kind: 'announcement' | 'maintenance';
  severity: 'info' | 'warn' | 'bad';
  title: string;
  body: string;
  starts_at: string | null;
  ends_at: string | null;
  active: number;
  created_at: string;
}

export interface StatusAnnouncementInput {
  kind: 'announcement' | 'maintenance';
  severity: 'info' | 'warn' | 'bad';
  title: string;
  body: string;
  starts_at?: string | null;
  ends_at?: string | null;
  active?: boolean;
}
