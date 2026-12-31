export type PluginCategory = 'vpn' | 'service' | 'network' | 'utility';
export type PluginKind = 'builtin' | 'docker-service' | 'runtime';
export type PluginPermission =
  | 'db'
  | 'ssh'
  | 'telegram'
  | 'settings'
  | 'scheduler'
  | 'lifecycle'
  | 'tls'
  | 'secrets'
  | 'protocols'
  | 'backups'
  | 'subscriptions'
  | 'storage:read'
  | 'storage:write'
  | 'tasks:register'
  | 'health:register'
  | 'services:register';

export interface PluginChangelogEntry {
  version: string;
  date: string;
  changes: string[];
}

export interface CatalogPluginMenuItem {
  id: string;
  label: string;
  icon?: string;
  guestAllowed?: boolean;
  parent?: string;
}

export interface DockerInputSpec {
  key: string;
  label: string;
  type: 'text' | 'number' | 'password' | 'boolean';
  default?: string;
  placeholder?: string;
  required?: boolean;
  min?: number;
  max?: number;
}

export interface CatalogPluginItem {
  id: string;
  name: string;
  short_description: string;
  description: string;
  author: string;
  category: PluginCategory;
  version: string;
  kind: PluginKind;
  provides?: string[];
  /** Версия Plugin SDK runtime-плагина (по умолчанию на сервере — 1) */
  sdk_version?: number;
  /** Разрешения, явно запрошенные runtime-плагином Plugin SDK v5 */
  permissions?: PluginPermission[];
  min_panel_version?: string;
  docker?: {
    image: string;
    ports?: { host: number; container: number; protocol?: 'tcp' | 'udp' }[];
    network_mode?: 'bridge' | 'host';
    inputs?: DockerInputSpec[];
    memory_limit?: string;
    cpus?: string;
    cap_drop?: string[];
  };
  changelog: PluginChangelogEntry[];
  repo_id: string;
  repo_name: string;
  repo_builtin: boolean;
  installed: boolean;
  enabled: boolean;
  installed_version: string | null;
  installed_sdk_version?: number;
  installed_permissions?: PluginPermission[];
  update_available: boolean;
  module_unavailable?: boolean;
  has_client_bundle?: boolean;
  menu?: CatalogPluginMenuItem[];
}

export interface PluginRepoInfo {
  id: string;
  name: string;
  url: string | null;
  description: string | null;
  builtin: boolean;
  plugin_count: number;
  last_synced_at: string | null;
  last_error: string | null;
}

export interface ClientModuleDescriptor {
  id: string;
  version: string;
  digest: string;
  owners: string[];
}

export interface PluginsOverview {
  module?: ClientModuleDescriptor;
  catalog: CatalogPluginItem[];
  repos: PluginRepoInfo[];
  installed_ids: string[];
}

export type PluginWidgetTone = 'ok' | 'warn' | 'bad' | 'info';

export interface PluginDashboardWidget {
  plugin_id: string;
  id: string;
  title: string;
  value: string;
  detail: string;
  tone: PluginWidgetTone;
}

export interface PluginWidgetsResponse {
  widgets: PluginDashboardWidget[];
}

export interface ServerPluginInstanceInfo {
  published_port?: number;
  plugin_id: string;
  name: string;
  short_description: string;
  version: string;
  container_name: string;
  status: 'not_installed' | 'running' | 'stopped' | 'missing' | 'error';
  last_error: string | null;
  outputs: { label: string; value: string }[];
}
