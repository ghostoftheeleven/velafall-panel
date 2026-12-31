import type { ProviderItem } from './providers';

export interface AdminUser {
  id: number;
  username: string;
  /** guest — гостевой доступ только для просмотра; нет поля у старых ответов — администратор */
  role?: 'admin' | 'operator' | 'guest';
}

export interface GuestAccess {
  enabled: boolean;
  username: string;
  has_password: boolean;
}

/** Версия панели и последний релиз на GitHub (GET /api/version) */
export interface VersionInfo {
  current: string;
  latest: string | null;
  latest_url: string | null;
  published_at: string | null;
  update_available: boolean;
  releases_url: string;
  checked_at: string | null;
  check_enabled: boolean;
  error: string | null;
}

/** Обновление панели из интерфейса: GET/POST /api/version/update */
export interface PanelUpdateStatus {
  available: boolean;
  reason: string | null;
  current: string;
  state: 'idle' | 'running' | 'success' | 'failed' | 'rolled_back';
  from: string | null;
  to: string | null;
  started_at: string | null;
  finished_at: string | null;
  message: string | null;
  log: string;
}

export interface Fail2banStatus {
  installed: boolean;
  active: boolean;
  jail: string;
  totalFailed: number;
  totalBanned: number;
  currentlyBanned: string[];
  maxRetry: number;
  banTime: number;
  findTime: number;
}

export interface PanelSettings {
  public_url: string;
  /** База ссылок подписок (резервный домен), пусто — от public_url */
  subscription_url?: string;
  client_dns: string;
  client_mtu: number;
}

/** Перенос панели на другой сервер (GET /api/migration/status) */
export interface MigrationStatus {
  /** idle — обычная работа; prepared — выдан код; exporting — архив передан, изменения блокируются; migrated — панель заморожена */
  state: 'idle' | 'prepared' | 'exporting' | 'migrated';
  expiresAt: string | null;
  exportedAt: string | null;
  migratedAt: string | null;
  newUrl: string | null;
}

export type EventLevel = 'info' | 'warning' | 'error';
export interface PanelEvent {
  id: number;
  level: EventLevel;
  type: string;
  message: string;
  entity_kind: string | null;
  entity_id: string | null;
  created_at: string;
}
export interface EventsPage { items: PanelEvent[]; total: number }

export interface ServiceInstance {
  server_id: number | null;
  plugin_id: string;
  id?: string;
  name?: string;
  version?: string | null;
  plugin_version?: string | null;
  status: string;
  updated_at: string | null;
  source?: 'docker' | 'runtime' | 'protocol' | 'badge';
  transport?: 'panel' | 'partner' | 'agent' | 'ssh' | null;
  detail?: string | null;
}

export interface Overview {
  monitors: { up: number; total: number };
  hour: number;
  since: number;
  traffic: { hour: number; rx: number; tx: number }[];
  payments: (Pick<ProviderItem, 'name' | 'amount' | 'currency' | 'next_due' | 'days_left'> & { annual: boolean })[];
  backups: { enabled: boolean; last: string | null; verified: string | null; failed: boolean; verificationFailed: boolean };
  service_inventory?: number;
  services: ServiceInstance[];
}

export interface TelegramSettings {
  enabled: boolean;
  chat_id: string;
  bot_token_saved: boolean;
  notify_info: boolean;
}

export interface NotificationSettings {
  webhook_enabled: boolean;
  webhook_url_saved: boolean;
  webhook_secret_saved: boolean;
  quiet_hours_enabled: boolean;
  quiet_start_hour: number;
  quiet_end_hour: number;
}

export type ApiKeyScope = 'subscribers:read' | 'subscribers:token' | 'subscribers:write' | 'servers:read' | 'uptime:read' | 'metrics:read';

export interface ApiKeyInfo {
  id: number;
  name: string;
  key_prefix: string;
  scopes: ApiKeyScope[];
  last_used_at: string | null;
  expires_at: string | null;
  created_at: string;
}
