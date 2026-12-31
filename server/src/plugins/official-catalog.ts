import snapshot from './catalog.snapshot.json' with { type: 'json' };

/**
 * Единый формат плагинов Velafall Panel и встроенный «Официальный каталог Velafall».
 * Тот же JSON-формат используется для сторонних репозиториев (catalog.json).
 */

export type PluginCategory = 'vpn' | 'service' | 'network' | 'utility';
export type PluginKind = 'builtin' | 'docker-service' | 'runtime';

const BASE_PERMISSIONS = [
  'db', 'ssh', 'telegram', 'settings', 'scheduler', 'lifecycle',
  'tls', 'secrets', 'protocols', 'backups', 'subscriptions',
] as const;

export const SDK6_PERMISSIONS = [
  'storage:read', 'storage:write', 'tasks:register', 'health:register', 'services:register',
] as const;

export const PLUGIN_PERMISSIONS = [...BASE_PERMISSIONS, ...SDK6_PERMISSIONS] as const;
export type PluginPermission = typeof PLUGIN_PERMISSIONS[number];

export interface PluginChangelogEntry {
  version: string;
  date: string;
  changes: string[];
}

export interface DockerPortSpec {
  host: number;
  container: number;
  protocol?: 'tcp' | 'udp';
}

export interface DockerOutputSpec {
  label: string;
  /** Шаблон со значениями {{host}}, {{port}}, {{env.KEY}} */
  value: string;
}

export interface DockerInputSpec {
  /** Имя переменной для шаблона {{input.KEY}} и/или совпадающего ключа env */
  key: string;
  label: string;
  type: 'text' | 'number' | 'password' | 'boolean';
  default?: string;
  placeholder?: string;
  required?: boolean;
  min?: number;
  max?: number;
}

export interface DockerServiceSpec {
  image: string;
  ports?: DockerPortSpec[];
  env?: Record<string, string>;
  volumes?: string[];
  network_mode?: 'bridge' | 'host';
  /** Аргументы командной строки контейнера (каждый элемент экранируется отдельно) */
  command?: string[];
  /** HTTPS-ссылка на скрипт приложения (загружается на ноду в /opt/dementia-plugins/<id>/app.py и монтируется :ro в /app/app.py) */
  script_url?: string;
  /** SHA-256 хэш скрипта в hex: без него script_url не скачивается (используется встроенная копия панели, либо установка запрещена) */
  script_sha256?: string;
  /** Запуск контейнера в режиме --read-only с --tmpfs /tmp */
  read_only?: boolean;
  /** Поля формы перед установкой; значения подставляются в env как {{input.KEY}} и/или переопределяют одноимённый ключ env */
  inputs?: DockerInputSpec[];
  /** Ограничение памяти контейнера (`--memory`), формат 128m/1g/512k */
  memory_limit?: string;
  /** Ограничение CPU контейнера (`--cpus`), 0.1–32 */
  cpus?: string;
  /** Linux capabilities, отбрасываемые у контейнера (`--cap-drop`) */
  cap_drop?: string[];
  output?: DockerOutputSpec[];
}

/** Separately published, immutable shared code. No source tree or compiler is required. */
export interface PluginModuleSpec {
  id: string;
  version: string;
  abi: 1;
  server_url: string;
  server_sha256: string;
  client_url: string;
  client_sha256: string;
}

export interface PluginRuntimeSpec {
  module?: PluginModuleSpec;
  worker?: { commit: string; sha256: string; abi: 1 };
  /** HTTPS-ссылка на серверный ESM-модуль (server.mjs) */
  server_url?: string;
  /** SHA-256 хэш server.mjs в hex (обязателен при server_url) */
  server_sha256?: string;
  /** HTTPS-ссылка на клиентский ESM-модуль (client.mjs) */
  client_url?: string;
  /** SHA-256 хэш client.mjs в hex (обязателен при client_url) */
  client_sha256?: string;
}

export interface PluginSettingField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'select' | 'password';
  default?: string | number | boolean;
  options?: string[];
  required?: boolean;
  description?: string;
}

export interface PluginDeclaredService {
  id: string;
  name: string;
  kind: string;
  description?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  short_description: string;
  description: string;
  author: string;
  category: PluginCategory;
  version: string;
  kind: PluginKind;
  /** Какие разделы/возможности панели открывает встроенный плагин */
  provides?: string[];
  /** Только для kind === 'docker-service' */
  docker?: DockerServiceSpec;
  /** Загружаемые ESM-бандлы плагина (только для официального репозитория) */
  runtime?: PluginRuntimeSpec;
  /** Минимально требуемая версия Plugin SDK (по умолчанию 1) */
  sdk_version?: number;
  permissions?: PluginPermission[];
  /** Идентификаторы включённых плагинов, необходимые для установки и работы */
  dependencies?: string[];
  /** Декларативная схема настроек плагина (Plugin SDK v6) */
  settings_schema?: PluginSettingField[];
  /** Сервисы, которые плагин может показывать в общем инвентаре (Plugin SDK v6) */
  services?: PluginDeclaredService[];
  /** Минимально требуемая версия Velafall Panel (X.Y.Z) */
  min_panel_version?: string;
  changelog: PluginChangelogEntry[];
}

export interface PluginCatalogDocument {
  schema_version: 1;
  name: string;
  description: string;
  plugins: PluginManifest[];
}

export const OFFICIAL_REPO_ID = 'official';

/** Постоянная ссылка на официальный публичный репозиторий плагинов Velafall Panel */
export const OFFICIAL_CATALOG_URL =
  'https://raw.githubusercontent.com/ghostoftheeleven/velafall-plugins/main/catalog.json';

/** Резервный стартовый снимок каталога на случай первого запуска без доступа к GitHub */
export const OFFICIAL_CATALOG = snapshot as PluginCatalogDocument;
