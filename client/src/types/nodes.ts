export type ServerStatus = 'uninstalled' | 'installing' | 'online' | 'offline' | 'error';
export type ServerMonitorStatus = 'pending' | 'online' | 'offline' | 'error';
export type ServerIndicator = 'ok' | 'warn' | 'bad' | 'idle' | 'installing';

export interface NodeImageState {
  server_id: number;
  name?: string;
  available: number;
  current_image: string | null;
  latest_image: string | null;
  checked_at: string | null;
  attempted_at: string | null;
  updated_at: string | null;
  result: string | null;
  error: string | null;
}

export interface NodeUpdateSettings { auto_update: boolean; hour_utc: number }
export interface NodeUpdatesOverview {
  settings: NodeUpdateSettings;
  running: boolean;
  active_server: number | null;
  nodes: NodeImageState[];
}

export type ProbeStatus = 'ok' | 'partial' | 'fail';

export interface ProbeResult {
  server_id: number;
  country: string;
  /** stub — заглушка с подтверждением по журналу ноды, tcp — подключение к порту (без подтверждения) */
  method: 'stub' | 'tcp' | string;
  ok_nodes: number;
  total_nodes: number;
  /** Сколько узлов дошло до ноды по TCP и по UDP (по журналу заглушки); null — неизвестно */
  tcp_ok: number | null;
  udp_ok: number | null;
  /** Узлы, получившие ответ, хотя до ноды запрос не дошёл (подмена ответа) */
  spoofed: number;
  verified: boolean;
  rtt_ms: number | null;
  checked_at: string;
  status: ProbeStatus;
  /** Globalping: дошло проб / участвовало; gp_eyeball — пробы в сетях провайдеров */
  gp_ok?: number | null;
  gp_total?: number | null;
  gp_eyeball?: boolean | null;
}

export interface ProbeSettings {
  enabled: boolean;
  countries: string[];
  interval_minutes: number;
  show_in_name: boolean;
  show_in_description: boolean;
  /** Второй источник — Globalping (пробы в сетях провайдеров) */
  globalping?: boolean;
}

export interface ProbeCountry {
  code: string;
  name: string;
  nodes: string[];
  cities: string[];
  gp_probes?: number;
  gp_eyeball?: number;
}

export interface ProbesOverview {
  settings: ProbeSettings;
  globalping_budget?: { per_run: number; per_hour: number; limit: number };
  status: { running: boolean; last_run: string | null; error: string | null; next_run: string | null };
  max_countries: number;
  servers: { id: number; name: string; host: string; status: ServerStatus; probe_port: number | null; stub_port: number | null; remote_panel_id: number | null }[];
  results: ProbeResult[];
}
