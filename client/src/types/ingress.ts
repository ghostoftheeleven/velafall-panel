export interface SslStatus {
  enabled: boolean;
  hasCert: boolean;
  domain: string | null;
  mode: 'letsencrypt_cf' | 'letsencrypt_http' | 'selfsigned_ip' | 'custom' | null;
  expiresAt: string | null;
  autoRenew: boolean;
  cfTokenSaved?: boolean;
  email?: string | null;
}

export interface CloudflarePanelStatus {
  enabled: boolean;
  domain: string;
  origin_ip: string;
  port: number;
  url: string | null;
  token_saved: boolean;
  email: string;
  listener_ready: boolean;
  error: string | null;
  https_ports: number[];
}

export interface CloudflareZone {
  id: string;
  name: string;
}

/** Публичный IP панели и что от него зависит (GET /api/security/panel-ip) */
export interface PanelIpStatus {
  known: string | null;
  detected: string | null;
  changed: boolean;
  /** Адрес, на который не удалось перевести A-запись домена панели (домен пока ведёт на старый IP) */
  dns_pending: string | null;
  auto: boolean;
  checked_at: string | null;
  uses: { cloudflare_domain: string | null; bridges: number; failover_domain: string | null; public_url_by_ip: boolean; certificate_ip: string | null };
}

export interface PanelIpApplyResult {
  ip: string;
  previous: string | null;
  steps: { ok: boolean; title: string; detail: string }[];
}

/** Диагностика пути «мост → панель» (POST /api/bridges/:id/panel-check) */
export interface PanelPathCheck {
  ok: boolean;
  host: string;
  port: number;
  name: string | null;
  steps: { ok: boolean; title: string; detail: string }[];
}

export interface FailoverDnsCheck {
  domain: string;
  resolved: string[];
  published: string[];
  missing: string[];
  extra: string[];
  error: string | null;
}

/** Резервный домен подписок (docs/bridges.md#failover) */
export interface FailoverStatus {
  enabled: boolean;
  domain: string;
  url: string | null;
  port: number;
  include_panel: boolean;
  origin_ip: string;
  /** Адреса, опубликованные в DNS */
  published: string[];
  /** Адреса, которые должны быть опубликованы сейчас */
  desired: string[];
  error: string | null;
  token_saved: boolean;
  email: string;
  bridges: { id: number; name: string; host: string; status: string; panel_forward: boolean; ipv4: boolean }[];
}

export interface FailoverInput {
  domain: string;
  include_panel?: boolean;
  origin_ip?: string;
  token?: string;
  email?: string;
}
