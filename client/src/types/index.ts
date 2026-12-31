import type { NodeProtocol, ProtocolFields, ProtocolUpdate, BridgeDestination } from '#profile/index';
import type { ServerMetricsPoint } from './metrics';
import type { NodeImageState, ProbeResult, ServerIndicator, ServerMonitorStatus, ServerStatus } from './nodes';

export type * from '#profile/index';
export type * from './backups';
export type * from './ingress';
export type * from './metrics';
export type * from './nodes';
export type * from './panel';
export type * from './plugins';
export type * from './providers';
export type * from './uptime';

// Расширения VPN импортируют Server и ServerStatus из этого модуля.
// Зависимые от протокола контракты оставляем здесь, чтобы остальные типы не зависели от расширений.
export interface Server extends ProtocolFields {
  profile_unavailable?: boolean;
  country?: string | null;
  id: number;
  name: string;
  host: string;
  ssh_port?: number;
  ssh_user?: string;
  agent_managed?: boolean;
  has_ssh_password: boolean;
  has_ssh_key: boolean;
  host_key?: string | null;
  container_name: string;
  /** Нода партнёрской панели (управляется владельцем, без SSH) */
  remote_panel_id: number | null;
  remote_panel_name: string | null;
  remote_panel_status: string | null;
  status: ServerStatus;
  /** Базовая связность хоста по SSH/метрикам, независимо от того, установлен ли на нём VPN-плагин */
  monitor_status?: ServerMonitorStatus;
  monitor_fail_count?: number;
  monitor_error?: string | null;
  /** Вычисленный сервером цветовой индикатор: ok/warn/bad/idle/installing */
  indicator?: ServerIndicator;
  needs_sync: boolean;
  needs_apply: boolean;
  installing: boolean;
  last_error: string | null;
  /** Последний снимок ресурсов сервера (ЦП, ОЗУ, диск); для партнёрских нод — null */
  metrics?: ServerMetricsPoint | null;
  client_count?: number;
  active_client_count?: number;
  last_seen?: string;
  created_at: string;
  node_image: string | null;
  node_image_created: string | null;
  node_info_at: string | null;
  node_update?: NodeImageState | null;
  /** Доступность из выбранных стран (пусто, пока проверка выключена) */
  probes?: ProbeResult[];
  /** Порт заглушки проверки доступности на ноде (null — не установлена) */
  stub_port: number | null;
  /** Бейджи сервисов внешних runtime-плагинов на этой ноде */
  plugin_badges?: string[];
  /** Пользовательские теги сервера для группировки и фильтрации */
  tags?: string[];
}

export interface ServerUpdate extends ProtocolUpdate {
  name?: string;
  host?: string;
  ssh_port?: number;
  ssh_user?: string;
  auth_type?: 'password' | 'key';
  ssh_password?: string;
  ssh_key?: string;
  reset_host_key?: boolean;
}

/** Мост в стране пользователей (docs/bridges.md) */
export type BridgeStatus = 'uninstalled' | 'installing' | 'online' | 'offline' | 'error';
/** main — мост основной (+ запасной прямой адрес), auto — при недоступности, always — только мост, off — не использовать */
export type BridgeLinkMode = 'main' | 'auto' | 'always' | 'off';

export interface BridgeLink extends BridgeDestination {
  server_id: number;
  server_name: string;
  server_host: string;
  listen_port: number;
  mode: BridgeLinkMode;
  /** TCP-порт XHTTP Reality на ноде. null — обычная пересылка DNAT. */
  cascade_port?: number | null;
  cascade_pending?: boolean;
  /** Сквозная проверка пересылки до заглушки ноды; null — ещё не проверялось */
  check_ok: boolean | null;
  checked_at: string | null;
  /** Мост сейчас выдаётся пользователям страны моста (режим auto) */
  active: boolean;
  /** probe — по проверке из страны, clients — по обрыву рукопожатий клиентов */
  reason: 'probe' | 'clients' | null;
  changed_at: string | null;
}

export interface Bridge {
  id: number;
  name: string;
  host: string;
  ssh_port?: number;
  ssh_user?: string;
  host_key?: string | null;
  has_ssh_password: boolean;
  has_ssh_key: boolean;
  country: string;
  status: BridgeStatus;
  installing: boolean;
  needs_apply: boolean;
  last_error: string | null;
  last_seen: string | null;
  created_at: string;
  /** Мост пересылает порт панели (резервный путь к панели и подпискам) */
  panel_forward: number | boolean;
  links: BridgeLink[];
}

export interface BridgeInput {
  name?: string;
  host?: string;
  ssh_port?: number;
  ssh_user?: string;
  protocol?: NodeProtocol;
  ssh_password?: string;
  ssh_key?: string;
  country?: string;
  panel_forward?: boolean;
  links?: { server_id: number; mode: BridgeLinkMode }[];
}

export interface BridgeOperationResult {
  success: boolean;
  error?: string;
  log?: string;
  bridge: Bridge;
}
