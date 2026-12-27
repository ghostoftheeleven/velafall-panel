export const DAY_MS = 86_400_000;

export type UptimeMonitorType = 'http' | 'tcp' | 'dns';
export type UptimeStatus = 'pending' | 'up' | 'down';

export interface UptimeMonitorRow {
  maintenance_start: string | null;
  maintenance_end: string | null;
  recheck_due: number;
  check_revision: number;
  history_after_id: number;
  id: number;
  name: string;
  component_group: string | null;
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
  fail_count: number;
  created_at: string;
}

export interface UptimeCheckRow {
  id: number;
  monitor_id: number;
  status: 'up' | 'down';
  latency_ms: number | null;
  error: string | null;
  checked_at: string;
}

export interface UptimeMonitorView extends UptimeMonitorRow {
  uptime_24h: number | null;
  uptime_7d: number | null;
  uptime_30d: number | null;
  avg_latency_24h: number | null;
  ssl_days_remaining: number | null;
  recent_checks: Array<{ status: 'up' | 'down'; latency_ms: number | null; checked_at: string }>;
}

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
  kind?: 'announcement' | 'maintenance';
  severity?: 'info' | 'warn' | 'bad';
  title?: string;
  body?: string;
  starts_at?: string | null;
  ends_at?: string | null;
  active?: boolean | number;
}

export interface PublicDailyHistoryItem {
  date: string;
  uptime_percent: number | null;
  checks: number;
  down_checks: number;
}

export interface PublicMonitorStatus {
  id: number;
  name: string;
  type: UptimeMonitorType;
  status: UptimeStatus;
  uptime_24h: number | null;
  uptime_30d: number | null;
  last_latency_ms: number | null;
  last_checked_at: string | null;
  recent_checks: Array<{ status: 'up' | 'down'; latency_ms: number | null; checked_at: string }>;
  group: string | null;
  in_maintenance: boolean;
  daily_history: PublicDailyHistoryItem[];
}

export interface PublicStatusGroup {
  name: string;
  status: 'operational' | 'degraded' | 'maintenance' | 'pending';
  monitor_ids: number[];
}

export interface PublicStatus {
  title: string;
  updated_at: string;
  overall_status: 'operational' | 'degraded' | 'pending';
  monitors: PublicMonitorStatus[];
  groups: PublicStatusGroup[];
  announcements: Array<Pick<StatusAnnouncement, 'id' | 'severity' | 'title' | 'body' | 'created_at'>>;
  maintenances: Array<{
    id: number;
    title: string;
    body: string;
    starts_at: string | null;
    ends_at: string | null;
    status: 'active' | 'scheduled';
  }>;
}

export interface UptimeMonitorInput {
  name: string;
  type: UptimeMonitorType;
  target: string;
  component_group?: string | null;
  port?: number | null;
  interval_sec?: number;
  timeout_ms?: number;
  expected_status?: number;
  keyword?: string | null;
  check_ssl?: boolean | number;
  server_id?: number | null;
  notify_telegram?: boolean | number;
  enabled?: boolean | number;
}

export interface UptimeCheckOutcome {
  status: 'up' | 'down';
  latency_ms: number;
  error: string | null;
  ssl_expires_at?: string | null;
}
