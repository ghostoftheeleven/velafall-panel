import { assertExtensionRemovable } from '../extensions/vpn/compatibility.js';
import { panelEnv } from '../utils/env.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, transaction } from '../db/index.js';
import type { ServerRow } from '../db/types.js';
import {
  OFFICIAL_CATALOG,
  OFFICIAL_CATALOG_URL,
  OFFICIAL_REPO_ID,
  type DockerInputSpec,
  type DockerServiceSpec,
  type PluginCatalogDocument,
  type PluginManifest,
  type PluginPermission,
} from '../plugins/official-catalog.js';
import { validateCatalog, VERSION_RE, ENV_KEY_RE, compareVersions, isLoopbackHost, validateRepoUrl } from './plugin-manifest.js';
export { validateCatalog, validateManifest } from './plugin-manifest.js';
import { HttpError, readBodyLimited } from '../utils/http.js';
import { outboundFetch } from '../utils/outbound-fetch.js';
import { shellQuote } from '../utils/net.js';
import { serviceAgent, serviceProvider } from './service-workers.js';
import { removeDockerService, replaceDockerService } from './plugin-docker-ssh.js';
import { SshService } from './ssh.service.js';
import { ProvisionService, runExclusive } from './provision.service.js';
import { EventService } from './event.service.js';
import { PluginRuntime, getUsedPortsForServer, type PluginMenuItem } from './plugin-runtime.service.js';
import { decryptSecret, encryptSecret } from './secrets.service.js';
import { PANEL_VERSION, parseVersion } from './version.service.js';

export const CURRENT_PLUGIN_SDK_VERSION = 6;

function isPanelVersionBelow(minVersion: string): boolean {
  const cur = parseVersion(PANEL_VERSION);
  const req = parseVersion(minVersion);
  if (!cur || !req) return false;
  for (let i = 0; i < 3; i++) {
    if (cur[i] !== req[i]) return cur[i] < req[i];
  }
  return false;
}

export interface PluginRepoRow {
  id: string;
  name: string;
  url: string | null;
  description: string | null;
  builtin: number;
  cached_catalog: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
}

export interface InstalledPluginRow {
  id: string;
  repo_id: string;
  version: string;
  enabled: number;
  manifest_json: string;
  installed_at: string;
  updated_at: string;
}

export interface ServerPluginInstanceRow {
  published_port: number | null;
  server_id: number;
  plugin_id: string;
  container_name: string;
  config_json: string;
  status: string;
  last_error: string | null;
  installed_at: string;
  updated_at: string;
}

export interface PluginVersionHistoryItem {
  id: number;
  plugin_id: string;
  version: string;
  sdk_version: number | null;
  recorded_at: string;
}

interface PluginVersionSnapshot {
  version: string;
  manifestJson: string;
  serverBundle: Buffer | null;
  clientBundle: Buffer | null;
}

export interface CatalogPluginItem extends PluginManifest {
  repo_id: string;
  repo_name: string;
  repo_builtin: boolean;
  installed: boolean;
  enabled: boolean;
  installed_version: string | null;
  /** Версия Plugin SDK установленного манифеста (для сравнения при обновлении) */
  installed_sdk_version?: number;
  /** Разрешения, выданные установленной версии плагина */
  installed_permissions?: PluginPermission[];
  update_available: boolean;
  /** Установлен и проверен клиентский ESM-бандл (client.mjs) */
  has_client_bundle?: boolean;
  /** Декларативное меню, зарегистрированное загруженным runtime-плагином */
  menu?: PluginMenuItem[];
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

const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

function renderTemplate(template: string, vars: { host: string; port: string; env: Record<string, string> }): string {
  return template
    .replaceAll('{{host}}', vars.host)
    .replaceAll('{{port}}', vars.port)
    .replace(/\{\{env\.([A-Z0-9_]+)\}\}/g, (_, key: string) => vars.env[key] ?? '');
}

function inputValueText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, 'Значение текстового параметра должно быть строкой');
  if (value.length > 512) throw new HttpError(400, 'Значение параметра слишком длинное (максимум 512 символов)');
  return value;
}

function inputValueNumber(spec: DockerInputSpec, value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(numeric)) throw new HttpError(400, `Параметр «${spec.label}» должен быть числом`);
  if ((spec.min !== undefined && numeric < spec.min) || (spec.max !== undefined && numeric > spec.max)) {
    const range = spec.min !== undefined && spec.max !== undefined ? `от ${spec.min} до ${spec.max}` : spec.min !== undefined ? `не меньше ${spec.min}` : `не больше ${spec.max}`;
    throw new HttpError(400, `Параметр «${spec.label}» должен быть ${range}`);
  }
  return String(numeric);
}

function inputValueBoolean(value: unknown): string {
  if (value === undefined || value === null || value === '') return '0';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(clean)) return '1';
    if (['0', 'false', 'no', 'off'].includes(clean)) return '0';
  }
  throw new HttpError(400, 'Значение параметра boolean должно быть true или false');
}

function normalizeDockerInputValues(
  specInputs: DockerInputSpec[] | undefined,
  rawInputs: unknown,
  previousInputs?: Record<string, string>,
): Record<string, string> {
  if (rawInputs !== undefined && (!rawInputs || typeof rawInputs !== 'object' || Array.isArray(rawInputs))) {
    throw new HttpError(400, 'Поле inputs должно быть объектом');
  }
  const rawObject = (rawInputs ?? {}) as Record<string, unknown>;
  const specs = specInputs ?? [];
  const declared = new Set(specs.map((item) => item.key));
  for (const key of Object.keys(rawObject)) {
    if (!declared.has(key)) throw new HttpError(400, `Неизвестный параметр плагина: ${key}`);
  }
  const normalized: Record<string, string> = {};
  for (const spec of specs) {
    const hasRaw = Object.prototype.hasOwnProperty.call(rawObject, spec.key);
    const hasPrevious = Boolean(previousInputs && Object.prototype.hasOwnProperty.call(previousInputs, spec.key));
    const rawValue = hasRaw ? rawObject[spec.key] : hasPrevious ? previousInputs![spec.key] : spec.default;
    let value: string;
    if (spec.type === 'number') value = inputValueNumber(spec, rawValue);
    else if (spec.type === 'boolean') value = inputValueBoolean(rawValue);
    else value = inputValueText(rawValue);
    if (spec.required && value === '') throw new HttpError(400, `Заполните обязательный параметр «${spec.label}»`);
    normalized[spec.key] = value;
  }
  return normalized;
}

function resolveEnv(
  specEnv: Record<string, string> | undefined,
  host: string,
  port: string,
  previousEnv?: Record<string, string>,
  inputs: Record<string, string> = {},
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(specEnv ?? {})) {
    // Секреты не перевыпускаются при переустановке: токены в уже выданных ссылках продолжают работать
    if (previousEnv && previousEnv[key] !== undefined && /\{\{secret:\d+\}\}/.test(rawVal)) {
      resolved[key] = previousEnv[key];
      continue;
    }
    let val = rawVal.replaceAll('{{host}}', host).replaceAll('{{port}}', port);
    val = val.replace(/\{\{input\.([A-Z0-9_]+)\}\}/g, (_, inputKey: string) => inputs[inputKey] ?? '');
    val = val.replace(/\{\{secret:(\d+)\}\}/g, (_, lenStr: string) => {
      const len = Math.min(64, Math.max(8, Number.parseInt(lenStr, 10) || 16));
      return crypto.randomBytes(len).toString('hex').slice(0, len);
    });
    resolved[key] = val;
  }
  // Одноимённый input управляет env-ключом целиком; посторонние input без шаблона в контейнер не попадают
  for (const [key, value] of Object.entries(inputs)) {
    if (Object.prototype.hasOwnProperty.call(resolved, key)) resolved[key] = value;
  }
  return resolved;
}

interface StoredInstanceConfig {
  env: Record<string, string>;
  inputs: Record<string, string>;
}

function copyStringMap(target: Record<string, string>, raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (ENV_KEY_RE.test(key) && typeof value === 'string') target[key] = value;
  }
}

function decryptConfigValue(value: string): string {
  if (!value) return '';
  try {
    return decryptSecret(value) ?? '';
  } catch {
    return '';
  }
}

function copyEncryptedMap(target: Record<string, string>, raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (ENV_KEY_RE.test(key) && typeof value === 'string') target[key] = decryptConfigValue(value);
  }
}

function encryptConfigMap(values: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    result[key] = value === '' ? '' : encryptSecret(value) ?? '';
  }
  return result;
}

function readInstanceConfig(configJson: string): StoredInstanceConfig {
  const result: StoredInstanceConfig = { env: {}, inputs: {} };
  try {
    const parsed = JSON.parse(configJson) as Record<string, unknown>;
    // env/inputs без суффикса — совместимость с установками до SDK v4
    copyStringMap(result.env, parsed.env);
    copyStringMap(result.inputs, parsed.inputs);
    copyEncryptedMap(result.env, parsed.env_enc);
    copyEncryptedMap(result.inputs, parsed.inputs_enc);
  } catch {
    // повреждённый config_json трактуется как пустой; при следующей установке он будет перезаписан
  }
  return result;
}

function writeInstanceConfig(config: StoredInstanceConfig): string {
  return JSON.stringify({
    env_enc: encryptConfigMap(config.env),
    inputs_enc: encryptConfigMap(config.inputs),
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Встроенные скрипты официальных docker-service плагинов, разворачиваемые на ноду по SSH через stdin */
const BUNDLED_PLUGIN_SCRIPTS: Record<string, { scriptFile: string; hostDir: string; containerPath: string; readOnly?: boolean }> = {
  'midnight-protocol': {
    scriptFile: 'midnight-protocol.py',
    hostDir: '/opt/dementia-plugins/midnight-protocol',
    containerPath: '/app/app.py',
    readOnly: true,
  },
};

function containerNameFor(pluginId: string): string {
  if (/^[a-z0-9-]+$/.test(pluginId)) return `dementia-plg-${pluginId}`;
  const sanitized = pluginId.replace(/[^a-z0-9-]/g, '-');
  const hash8 = crypto.createHash('sha256').update(pluginId).digest('hex').slice(0, 8);
  return `dementia-plg-${sanitized}-${hash8}`;
}

function resolveDockerVolumeArg(vol: string, pluginId: string, isOfficial: boolean): string {
  if (isOfficial) return vol;
  const idx = vol.indexOf(':');
  if (idx <= 0) return vol;
  const name = vol.slice(0, idx);
  const rest = vol.slice(idx);
  const prefix = `${containerNameFor(pluginId)}-`;
  if (name.startsWith(prefix)) return vol;
  return `${prefix}${name}${rest}`;
}

const MAX_SCRIPT_BYTES = 512 * 1024;

/** Операции установки/обновления/удаления одного плагина выполняются последовательно */
export function runPluginExclusive<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
  return runExclusive(`plugin:${pluginId}`, fn);
}

function blobToBuffer(value: unknown): Buffer | null {
  if (!value) return null;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return null;
}

function capturePluginVersionSnapshot(pluginId: string): PluginVersionSnapshot | null {
  const installed = db.prepare('SELECT version, manifest_json FROM installed_plugins WHERE id = ?').get(pluginId) as
    | { version: string; manifest_json: string }
    | undefined;
  if (!installed) return null;
  const bundleRows = db.prepare('SELECT file, content FROM plugin_bundles WHERE plugin_id = ?').all(pluginId) as unknown as {
    file: 'server.mjs' | 'client.mjs';
    content: Uint8Array;
  }[];
  const bundles = new Map(bundleRows.map((row) => [row.file, blobToBuffer(row.content)]));
  return {
    version: installed.version,
    manifestJson: installed.manifest_json,
    serverBundle: bundles.get('server.mjs') ?? null,
    clientBundle: bundles.get('client.mjs') ?? null,
  };
}

function recordPluginVersionSnapshot(pluginId: string, snapshot: PluginVersionSnapshot): void {
  db.prepare(`
    INSERT INTO plugin_version_history (plugin_id, version, manifest_json, server_bundle, client_bundle)
    VALUES (?, ?, ?, ?, ?)
  `).run(pluginId, snapshot.version, snapshot.manifestJson, snapshot.serverBundle, snapshot.clientBundle);
  db.prepare(`
    DELETE FROM plugin_version_history
    WHERE plugin_id = ?
      AND id NOT IN (
        SELECT id FROM plugin_version_history
        WHERE plugin_id = ?
        ORDER BY id DESC
        LIMIT 5
      )
  `).run(pluginId, pluginId);
}

function manifestDependencies(manifestJson: string): string[] {
  try {
    const parsed = JSON.parse(manifestJson) as { dependencies?: unknown };
    return Array.isArray(parsed.dependencies) ? parsed.dependencies.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function officialCatalogUrl(): string {
  return panelEnv('OFFICIAL_PLUGINS_URL')?.trim() || OFFICIAL_CATALOG_URL;
}

function pluginHostDir(pluginId: string): string {
  return `/opt/dementia-plugins/${pluginId.replace(/[^a-z0-9._-]/g, '-')}`;
}

/**
 * Проверяет объявленные docker-плагином порты по общему реестру занятых портов ноды.
 * Реестр включает SSH, VPN, запасные порты, CDN, другие docker-плагины и порты,
 * зарезервированные загруженными runtime-плагинами.
 */
function assertPluginPortsFree(
  server: ServerRow,
  spec: DockerServiceSpec,
  pluginId: string,
): void {
  const declared = spec.ports ?? [];
  if (declared.length === 0) return;

  const taken = new Map<string, string>();
  for (const used of getUsedPortsForServer(server, pluginId)) {
    const key = `${used.port}/${used.protocol}`;
    if (!taken.has(key)) taken.set(key, used.owner);
  }

  for (const p of declared) {
    const proto = p.protocol ?? 'tcp';
    const occupant = taken.get(`${p.host}/${proto}`);
    if (occupant) {
      throw new HttpError(409, `Порт ${p.host}/${proto} на ноде уже занят: ${occupant}`);
    }
  }
}

export class PluginService {
  /** Загружает и валидирует JSON-каталог по URL (builtin разрешён только для официального репозитория) */
  static async fetchRemoteCatalog(url: string, allowBuiltin = false): Promise<PluginCatalogDocument> {
    const parsedUrl = new URL(url);
    const allowLoopback = isLoopbackHost(parsedUrl.hostname) || process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
    let response: Response;
    try {
      response = await outboundFetch(url, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }, { allowHttp: allowLoopback, allowLoopback, allowPrivate: false });
    } catch (err) {
      throw new HttpError(502, `Не удалось загрузить каталог: ${err instanceof Error ? err.message : 'сетевая ошибка'}`);
    }
    if (!response.ok) {
      throw new HttpError(502, `Репозиторий ответил ошибкой HTTP ${response.status}`);
    }
    const text = (await readBodyLimited(response, MAX_CATALOG_BYTES, 'Файл каталога')).toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HttpError(400, 'Репозиторий вернул некорректный JSON');
    }
    return validateCatalog(parsed, allowBuiltin);
  }

  private static loadRepoPlugins(repo: PluginRepoRow): PluginManifest[] {
    if (repo.cached_catalog) {
      try {
        const doc = JSON.parse(repo.cached_catalog) as PluginCatalogDocument;
        if (Array.isArray(doc.plugins)) return doc.plugins;
      } catch {
        // при повреждённом кэше ниже сработает резерв для официального каталога
      }
    }
    if (repo.id === OFFICIAL_REPO_ID || repo.builtin) {
      return OFFICIAL_CATALOG.plugins;
    }
    return [];
  }

  static listRepos(): PluginRepoInfo[] {
    const rows = db.prepare('SELECT * FROM plugin_repos ORDER BY builtin DESC, created_at ASC').all() as unknown as PluginRepoRow[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.id === OFFICIAL_REPO_ID ? (r.url || officialCatalogUrl()) : r.url,
      description: r.description,
      builtin: Boolean(r.builtin),
      plugin_count: this.loadRepoPlugins(r).length,
      last_synced_at: r.last_synced_at,
      last_error: r.last_error,
    }));
  }

  static async addRepo(rawUrl: unknown): Promise<PluginRepoInfo> {
    const url = validateRepoUrl(rawUrl);
    const existing = db.prepare('SELECT id FROM plugin_repos WHERE url = ?').get(url);
    if (existing) throw new HttpError(409, 'Этот репозиторий уже добавлен');

    const catalog = await this.fetchRemoteCatalog(url);
    const id = `repo-${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO plugin_repos (id, name, url, description, builtin, cached_catalog, last_synced_at, last_error)
      VALUES (?, ?, ?, ?, 0, ?, ?, NULL)
    `).run(id, catalog.name, url, catalog.description, JSON.stringify(catalog), now);

    EventService.log('info', 'plugin.repo.added', `Добавлен репозиторий плагинов «${catalog.name}»`);
    return {
      id,
      name: catalog.name,
      url,
      description: catalog.description,
      builtin: false,
      plugin_count: catalog.plugins.length,
      last_synced_at: now,
      last_error: null,
    };
  }

  static async syncRepo(repoId: string): Promise<PluginRepoInfo> {
    const repo = db.prepare('SELECT * FROM plugin_repos WHERE id = ?').get(repoId) as PluginRepoRow | undefined;
    if (!repo) throw new HttpError(404, 'Репозиторий не найден');
    const isOfficial = repo.id === OFFICIAL_REPO_ID || Boolean(repo.builtin);
    const targetUrl = isOfficial ? officialCatalogUrl() : repo.url;
    if (!targetUrl) {
      throw new HttpError(400, 'У репозитория не указан URL');
    }

    try {
      const catalog = await this.fetchRemoteCatalog(validateRepoUrl(targetUrl), isOfficial);
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE plugin_repos
        SET name = ?, url = ?, description = ?, cached_catalog = ?, last_synced_at = ?, last_error = NULL
        WHERE id = ?
      `).run(catalog.name, targetUrl, catalog.description, JSON.stringify(catalog), now, repoId);

      return {
        id: repo.id,
        name: catalog.name,
        url: targetUrl,
        description: catalog.description,
        builtin: isOfficial,
        plugin_count: catalog.plugins.length,
        last_synced_at: now,
        last_error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      db.prepare('UPDATE plugin_repos SET last_error = ? WHERE id = ?').run(msg, repoId);
      throw err;
    }
  }

  /** Фоновая синхронизация официального каталога из публичного репозитория (ошибки не роняют панель) */
  static async syncOfficialQuietly(): Promise<void> {
    try {
      await this.syncRepo(OFFICIAL_REPO_ID);
    } catch {
      // при отсутствии сети панель продолжает работать на кэше/стартовом снимке
    }
  }

  static deleteRepo(repoId: string): void {
    const repo = db.prepare('SELECT * FROM plugin_repos WHERE id = ?').get(repoId) as PluginRepoRow | undefined;
    if (!repo) throw new HttpError(404, 'Репозиторий не найден');
    if (repo.builtin) throw new HttpError(400, 'Официальный каталог нельзя удалить');
    db.prepare('DELETE FROM plugin_repos WHERE id = ?').run(repoId);
    EventService.log('info', 'plugin.repo.deleted', `Удалён репозиторий плагинов «${repo.name}»`);
  }

  static checkRequirements(target: string) {
    const version = target.replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new HttpError(400, 'Некорректная версия панели');
    const rows = db.prepare('SELECT id, version, manifest_json FROM installed_plugins ORDER BY id').all() as unknown as InstalledPluginRow[];
    return rows.map(row => {
      const info = { id: row.id, version: row.version };
      try {
        const manifest = JSON.parse(row.manifest_json) as PluginManifest;
        const minimum = manifest.min_panel_version;
        const sdk = manifest.sdk_version ?? 1;
        if (manifest.id !== row.id || manifest.version !== row.version || !Number.isInteger(sdk) || sdk < 1 ||
            (minimum !== undefined && (typeof minimum !== 'string' || !VERSION_RE.test(minimum)))) throw new Error();
        // Проверка выполняется для целевой версии панели: сборки до v0.3.20 знали только SDK v5.
        const targetSdk = compareVersions(version, '0.3.20') >= 0 ? CURRENT_PLUGIN_SDK_VERSION : CURRENT_PLUGIN_SDK_VERSION - 1;
        return { ...info, minimum, sdk, current_sdk: targetSdk, meets_minimum: !minimum || compareVersions(version, minimum) >= 0 };
      } catch {
        return { ...info, meets_minimum: null };
      }
    });
  }

  static getCatalog(): CatalogPluginItem[] {
    const repos = db.prepare('SELECT * FROM plugin_repos ORDER BY builtin DESC, created_at ASC').all() as unknown as PluginRepoRow[];
    const installedRows = db.prepare('SELECT * FROM installed_plugins').all() as unknown as InstalledPluginRow[];
    const installedMap = new Map(installedRows.map((r) => [r.id, r]));

    const items: CatalogPluginItem[] = [];
    const seen = new Set<string>();

    for (const repo of repos) {
      for (const manifest of this.loadRepoPlugins(repo)) {
        if (seen.has(manifest.id)) continue;
        seen.add(manifest.id);
        const inst = installedMap.get(manifest.id);
        let installedManifest: PluginManifest | null = null;
        if (inst) {
          try {
            installedManifest = JSON.parse(inst.manifest_json) as PluginManifest;
          } catch {
            installedManifest = null;
          }
        }
        const runtimeMenu = PluginRuntime.getPluginMenu(manifest.id);
        items.push({
          ...manifest,
          repo_id: repo.id,
          repo_name: repo.name,
          repo_builtin: Boolean(repo.builtin),
          installed: Boolean(inst),
          enabled: inst ? Boolean(inst.enabled) : false,
          installed_version: inst?.version ?? null,
          ...(installedManifest ? {
            installed_sdk_version: installedManifest.sdk_version ?? 1,
            ...(Array.isArray(installedManifest.permissions) ? { installed_permissions: installedManifest.permissions } : {}),
          } : {}),
          update_available: inst ? compareVersions(manifest.version, inst.version) > 0 : false,
          has_client_bundle: Boolean(inst && inst.enabled && PluginRuntime.getClientBundlePath(manifest.id)),
          ...(runtimeMenu.length > 0 ? { menu: runtimeMenu } : {}),
        });
      }
    }

    // Установленные плагины, чей сторонний репозиторий был удалён, всё равно остаются видимы
    for (const inst of installedRows) {
      if (seen.has(inst.id)) continue;
      let parsed: PluginManifest | null = null;
      try {
        parsed = JSON.parse(inst.manifest_json) as PluginManifest;
      } catch {
        parsed = null;
      }
      if (!parsed || !parsed.id) continue;
      const runtimeMenu = PluginRuntime.getPluginMenu(parsed.id);
      items.push({
        ...parsed,
        repo_id: inst.repo_id,
        repo_name: 'Установлен локально',
        repo_builtin: false,
        installed: true,
        enabled: Boolean(inst.enabled),
        installed_version: inst.version,
        update_available: false,
        ...(runtimeMenu.length > 0 ? { menu: runtimeMenu } : {}),
      });
    }

    return items;
  }

  static getPlugin(id: string): CatalogPluginItem {
    const item = this.getCatalog().find((p) => p.id === id);
    if (!item) throw new HttpError(404, 'Плагин не найден в каталоге');
    return item;
  }

  static getInstalledIds(): string[] {
    const rows = db.prepare('SELECT id FROM installed_plugins WHERE enabled = 1').all() as unknown as { id: string }[];
    return rows.map((r) => r.id);
  }

  static isEnabled(id: string): boolean {
    return Boolean(db.prepare('SELECT 1 FROM installed_plugins WHERE id = ? AND enabled = 1').get(id));
  }

  private static assertDependenciesSatisfied(manifest: PluginManifest): void {
    for (const dependency of manifest.dependencies ?? []) {
      const row = db.prepare('SELECT enabled FROM installed_plugins WHERE id = ?').get(dependency) as { enabled: number } | undefined;
      if (!row || !row.enabled) {
        throw new HttpError(409, `Плагин «${manifest.name}» требует установленный и включённый плагин «${dependency}»`);
      }
    }
  }

  private static assertNoInstalledDependents(pluginId: string): void {
    const rows = db.prepare('SELECT id, manifest_json FROM installed_plugins WHERE id != ? ORDER BY id').all(pluginId) as unknown as {
      id: string;
      manifest_json: string;
    }[];
    const dependents = rows.filter((row) => manifestDependencies(row.manifest_json).includes(pluginId)).map((row) => row.id);
    if (dependents.length > 0) {
      throw new HttpError(409, `Сначала отключите зависимые плагины: ${dependents.map((item) => `«${item}»`).join(', ')}`);
    }
  }

  static async installPlugin(id: string): Promise<CatalogPluginItem> {
    return runPluginExclusive(id, async () => {
      const item = this.getPlugin(id);
      const now = new Date().toISOString();
      const manifest: PluginManifest = {
        id: item.id,
        name: item.name,
        short_description: item.short_description,
        description: item.description,
        author: item.author,
        category: item.category,
        version: item.version,
        kind: item.kind,
        provides: item.provides,
        docker: item.docker,
        runtime: item.runtime,
        sdk_version: item.sdk_version,
        permissions: item.permissions,
        dependencies: item.dependencies,
        settings_schema: item.settings_schema,
        services: item.services,
        min_panel_version: item.min_panel_version,
        changelog: item.changelog,
      };

      this.assertDependenciesSatisfied(manifest);

      if (manifest.sdk_version && manifest.sdk_version > CURRENT_PLUGIN_SDK_VERSION) {
        throw new HttpError(
          409,
          `Плагин «${item.name}» требует Plugin SDK v${manifest.sdk_version} (текущая панель поддерживает SDK v${CURRENT_PLUGIN_SDK_VERSION}). Обновите панель.`,
        );
      }
      if (manifest.min_panel_version && isPanelVersionBelow(manifest.min_panel_version)) {
        throw new HttpError(
          409,
          `Плагин «${item.name}» требует Velafall Panel версии не ниже v${manifest.min_panel_version} (установлена ${PANEL_VERSION}). Обновите панель.`,
        );
      }

      if (manifest.kind === 'runtime' && !manifest.runtime) {
        throw new HttpError(400, 'Каталог не содержит runtime-бандлы плагина. Обновите официальный репозиторий плагинов.');
      }
      const previousSnapshot = capturePluginVersionSnapshot(item.id);
      const persistManifest = () => {
        transaction(() => {
          if (previousSnapshot && previousSnapshot.version !== item.version) {
            recordPluginVersionSnapshot(item.id, previousSnapshot);
          }
          db.prepare(`
            INSERT INTO installed_plugins (id, repo_id, version, enabled, manifest_json, installed_at, updated_at)
            VALUES (?, ?, ?, 1, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              repo_id = excluded.repo_id,
              version = excluded.version,
              enabled = 1,
              manifest_json = excluded.manifest_json,
              updated_at = excluded.updated_at
          `).run(item.id, item.repo_id, item.version, JSON.stringify(manifest), now, now);
        });
      };

      if (manifest.runtime) {
        await PluginRuntime.installBundles(item.id, item.version, manifest.runtime, persistManifest, {
          sdk_version: manifest.sdk_version,
          permissions: manifest.permissions,
        });
      } else {
        persistManifest();
      }

      EventService.log('info', 'plugin.installed', `Установлен плагин «${item.name}» (${item.version})`, undefined, { service:item.id });
      return this.getPlugin(id);
    });
  }

  static async uninstallPlugin(id: string): Promise<void> {
    return runPluginExclusive(id, async () => {
      const inst = db.prepare('SELECT * FROM installed_plugins WHERE id = ?').get(id) as InstalledPluginRow | undefined;
      if (!inst) throw new HttpError(404, 'Плагин не установлен');
      this.assertNoInstalledDependents(id);

      // Плагин нельзя отключить, пока он используется нодами: сервисы на них остались бы без управления.
      // Проверка протокольных нод выполняется ядром для любой версии манифеста (builtin или runtime),
      // а дополнительные блокирующие ноды runtime-плагины сообщают через PluginRuntime.registerUninstallBlocker.
      const namesOf = (rows: { name: string }[]) => rows.map((r) => `«${r.name}»`).join(', ');
      let installedKind: string | undefined;
      let installedHasServerBundle = false;
      try {
        const installedManifest = JSON.parse(inst.manifest_json) as { kind?: string; runtime?: { server_url?: string } };
        installedKind = installedManifest.kind;
        installedHasServerBundle = Boolean(installedManifest.runtime?.server_url);
      } catch {
        installedKind = undefined;
      }

      assertExtensionRemovable(id, namesOf);

      // Если объявленный server_url runtime-модуль не загрузился, его хуки недоступны и панель не может
      // узнать, какие ноды он обслуживает. Удаление в таком состоянии запрещено (fail-closed), иначе сервисы
      // остались бы на нодах без управляющего плагина.
      if (installedKind === 'runtime' && installedHasServerBundle && !PluginRuntime.hasLoadedServer(id)) {
        throw new HttpError(409, 'Нельзя удалить runtime-плагин: его серверный модуль не загружен. Перезапустите панель или переустановите плагин, затем повторите удаление.');
      }

      const rows = db
        .prepare(`
          SELECT srv.id AS serverId, srv.name FROM server_plugin_instances spi
          JOIN servers srv ON srv.id = spi.server_id
          WHERE spi.plugin_id = ? ORDER BY srv.id LIMIT 5
        `)
        .all(id) as unknown as { serverId: number; name: string }[];
      const blockers = PluginRuntime.getUninstallBlockers(id);
      const seen = new Set<number>();
      const usedOn = [...rows, ...blockers].filter((row) => {
        if (seen.has(row.serverId)) return false;
        seen.add(row.serverId);
        return true;
      }).slice(0, 5);
      if (usedOn.length > 0) {
        throw new HttpError(409, `Сначала удалите плагин с нод: ${namesOf(usedOn)}`);
      }

      await PluginRuntime.removeBundles(id);
      db.prepare('DELETE FROM installed_plugins WHERE id = ?').run(id);
      EventService.log('info', 'plugin.uninstalled', `Отключён плагин «${id}»`, undefined, { service:id });
    });
  }

  static listVersionHistory(pluginId: string): PluginVersionHistoryItem[] {
    const rows = db.prepare(`
      SELECT id, plugin_id, version, manifest_json, recorded_at
      FROM plugin_version_history
      WHERE plugin_id = ?
      ORDER BY id DESC
      LIMIT 5
    `).all(pluginId) as unknown as {
      id: number;
      plugin_id: string;
      version: string;
      manifest_json: string;
      recorded_at: string;
    }[];
    return rows.map((row) => {
      let sdkVersion: number | null = null;
      try {
        const parsed = JSON.parse(row.manifest_json) as { sdk_version?: unknown };
        sdkVersion = Number.isInteger(parsed.sdk_version) ? Number(parsed.sdk_version) : null;
      } catch {
        sdkVersion = null;
      }
      return {
        id: row.id,
        plugin_id: row.plugin_id,
        version: row.version,
        sdk_version: sdkVersion,
        recorded_at: row.recorded_at,
      };
    });
  }

  /** Восстанавливает закреплённые манифест и проверенные бандлы версии из истории без обращения к внешнему репозиторию */
  static async rollbackVersion(pluginId: string, version: string): Promise<CatalogPluginItem> {
    return runPluginExclusive(pluginId, async () => {
      if (typeof version !== 'string' || !version.trim()) throw new HttpError(400, 'Укажите версию плагина для отката');
      const targetVersion = version.trim();
      const installed = db.prepare('SELECT id FROM installed_plugins WHERE id = ?').get(pluginId) as { id: string } | undefined;
      if (!installed) throw new HttpError(404, 'Плагин не установлен');
      const history = db.prepare(`
        SELECT id, version, manifest_json, server_bundle, client_bundle
        FROM plugin_version_history
        WHERE plugin_id = ? AND version = ?
        ORDER BY id DESC
        LIMIT 1
      `).get(pluginId, targetVersion) as {
        id: number;
        version: string;
        manifest_json: string;
        server_bundle: Uint8Array | null;
        client_bundle: Uint8Array | null;
      } | undefined;
      if (!history) throw new HttpError(404, 'Эта версия не найдена в истории плагина');

      let manifest: PluginManifest;
      try {
        manifest = JSON.parse(history.manifest_json) as PluginManifest;
      } catch {
        throw new HttpError(500, 'Сохранённый манифест версии повреждён');
      }
      if (manifest.id !== pluginId || manifest.version !== targetVersion) {
        throw new HttpError(500, 'Сохранённая версия плагина повреждена');
      }

      const persist = () => {
        db.prepare(`
          UPDATE installed_plugins
          SET version = ?, manifest_json = ?, enabled = 1, updated_at = ?
          WHERE id = ?
        `).run(targetVersion, history.manifest_json, new Date().toISOString(), pluginId);
      };
      await PluginRuntime.installBundles(pluginId, targetVersion, manifest.runtime ?? {}, persist, {
        sdk_version: manifest.sdk_version,
        permissions: manifest.permissions,
      }, {
        'server.mjs': blobToBuffer(history.server_bundle),
        'client.mjs': blobToBuffer(history.client_bundle),
      });

      EventService.log('info', 'plugin.rollback', `Плагин «${pluginId}» откачен на версию ${targetVersion}`, undefined, { service:pluginId });
      return this.getPlugin(pluginId);
    });
  }

  // ============================================================================
  // Движок декларативных docker-service плагинов на удалённых нодах по SSH
  // ============================================================================

  /**
   * Манифест установленной версии плагина из installed_plugins.manifest_json.
   * Устаревшие строки '{}' (миграция v26) не содержат docker — тогда берётся элемент каталога.
   */
  private static installedManifest(pluginId: string): PluginManifest | null {
    const row = db.prepare('SELECT manifest_json FROM installed_plugins WHERE id = ?').get(pluginId) as
      | { manifest_json: string }
      | undefined;
    let parsed: Partial<PluginManifest> | null = null;
    if (row) {
      try {
        parsed = JSON.parse(row.manifest_json) as Partial<PluginManifest>;
      } catch {
        parsed = null;
      }
    }
    if (parsed && parsed.id && (parsed.kind !== 'docker-service' || parsed.docker)) {
      return parsed as PluginManifest;
    }
    const catalogItem = this.getCatalog().find((item) => item.id === pluginId);
    if (catalogItem) {
      const { id, name, short_description, description, author, category, version, kind, provides, docker, runtime, sdk_version, permissions, dependencies, settings_schema, services, min_panel_version, changelog } = catalogItem;
      const manifest = { id, name, short_description, description, author, category, version, kind, provides, docker, runtime, sdk_version, permissions, dependencies, settings_schema, services, min_panel_version, changelog };
      if (row && row.manifest_json.trim() === '{}') {
        db.prepare('UPDATE installed_plugins SET manifest_json = ? WHERE id = ?').run(JSON.stringify(manifest), pluginId);
      }
      return manifest;
    }
    return parsed && parsed.id ? (parsed as PluginManifest) : null;
  }

  static listServerPlugins(serverId: number): ServerPluginInstanceInfo[] {
    const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId) as ServerRow | undefined;
    if (!server || server.remote_panel_id) return [];

    const installedDocker = this.getCatalog().filter((p) => p.installed && p.enabled && p.kind === 'docker-service' && p.docker);
    const instances = db.prepare('SELECT * FROM server_plugin_instances WHERE server_id = ?').all(serverId) as unknown as ServerPluginInstanceRow[];
    const instMap = new Map(instances.map((i) => [i.plugin_id, i]));

    return installedDocker.map((plugin) => {
      const row = instMap.get(plugin.id);
      const spec = this.installedManifest(plugin.id)?.docker ?? plugin.docker!;
      const primaryPort = String(row?.published_port ?? spec.ports?.[0]?.host ?? '');
      const env = row ? readInstanceConfig(row.config_json).env : {};
      const outputs = row
        ? (spec.output ?? []).map((o) => ({
            label: o.label,
            value: renderTemplate(o.value, { host: server.host, port: primaryPort, env }),
          }))
        : [];
      const st = row?.status;
      const status: ServerPluginInstanceInfo['status'] =
        st === 'running' || st === 'stopped' || st === 'missing' || st === 'error'
          ? st
          : row
            ? 'running'
            : 'not_installed';

      return {
        plugin_id: plugin.id,
        ...(serviceProvider(plugin.id) ? { published_port: Number(primaryPort) } : {}),
        name: plugin.name,
        short_description: plugin.short_description,
        version: plugin.installed_version ?? plugin.version,
        container_name: row?.container_name ?? containerNameFor(plugin.id),
        status,
        last_error: row?.last_error ?? null,
        outputs,
      };
    });
  }

  static async installOnServer(serverId: number, pluginId: string, rawInputs?: unknown): Promise<ServerPluginInstanceInfo> {
    return runPluginExclusive(pluginId, () => this.installOnServerInternal(serverId, pluginId, rawInputs, false));
  }

  private static async installOnServerInternal(serverId: number, pluginId: string, rawInputs: unknown, pullFirst: boolean): Promise<ServerPluginInstanceInfo> {
    const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId) as ServerRow | undefined;
    if (!server) throw new HttpError(404, 'Сервер не найден');
    if (server.remote_panel_id) throw new HttpError(400, 'Нельзя устанавливать плагины на ноду партнёра');

    const plugin = this.getPlugin(pluginId);
    if (!plugin.installed || !plugin.enabled) throw new HttpError(400, 'Сначала установите плагин в каталоге панели');
    if (plugin.kind !== 'docker-service' || !plugin.docker) {
      throw new HttpError(400, 'Этот плагин управляется встроенным модулем панели');
    }

    let spec = this.installedManifest(plugin.id)?.docker ?? plugin.docker;
    const isOfficialPlugin = plugin.repo_id === OFFICIAL_REPO_ID;
    const container = containerNameFor(plugin.id);
    const existingRow = db
      .prepare('SELECT config_json FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?')
      .get(serverId, plugin.id) as { config_json: string } | undefined;
    const previousConfig = existingRow ? readInstanceConfig(existingRow.config_json) : undefined;
    const configurable = isOfficialPlugin && !!serviceProvider(plugin.id);
    const inputSpec: DockerInputSpec[] | undefined = configurable
      ? [{ key: 'HOST_PORT', label: 'Порт на сервере', type: 'number', required: true,
           min: 1024, max: 65535, default: String(spec.ports?.[0]?.host) }] : spec.inputs;
    const inputs = normalizeDockerInputValues(inputSpec, rawInputs, previousConfig?.inputs);
    const publishedPort = configurable ? Number(inputs.HOST_PORT) : null;
    if (publishedPort !== null) {
      if (!Number.isInteger(publishedPort) || spec.ports?.length !== 1) throw new HttpError(400, 'Проверьте порт сервиса');
      spec = { ...spec, ports: [{ ...spec.ports[0], host: publishedPort }] };
    }
    const primaryPort = String(spec.ports?.[0]?.host ?? '');
    const env = resolveEnv(spec.env, server.host, primaryPort, previousConfig?.env, inputs);
    const instanceConfig: StoredInstanceConfig = { env, inputs };
    const bundled = BUNDLED_PLUGIN_SCRIPTS[plugin.id];
    const hasScript = Boolean(spec.script_url || bundled);
    const hostDir = bundled?.hostDir ?? pluginHostDir(plugin.id);
    const containerPath = bundled?.containerPath ?? '/app/app.py';
    const useReadOnly = Boolean(spec.read_only || bundled?.readOnly);

    const runArgs: string[] = [
      'docker run -d --restart unless-stopped',
      `--name ${shellQuote(container)}`,
      `--label ${shellQuote('dementia.managed=1')}`,
      `--label ${shellQuote(`dementia.plugin=${plugin.id}`)}`,
    ];
    if (useReadOnly) {
      runArgs.push('--read-only', '--tmpfs /tmp:rw,noexec,nosuid,size=128m');
    }
    if (spec.memory_limit) runArgs.push(`--memory ${shellQuote(spec.memory_limit)}`);
    if (spec.cpus) runArgs.push(`--cpus ${shellQuote(spec.cpus)}`);
    for (const cap of spec.cap_drop ?? []) runArgs.push(`--cap-drop ${shellQuote(cap)}`);
    if (spec.network_mode === 'host') {
      runArgs.push('--network host');
    } else {
      for (const p of spec.ports ?? []) {
        const proto = p.protocol ?? 'tcp';
        runArgs.push(`-p ${shellQuote(`${p.host}:${p.container}/${proto}`)}`);
      }
    }
    for (const [k, v] of Object.entries(env)) {
      runArgs.push(`-e ${shellQuote(`${k}=${v}`)}`);
    }
    if (hasScript) {
      runArgs.push(`-v ${shellQuote(`${hostDir}/app.py:${containerPath}:ro`)}`);
    }
    for (const vol of spec.volumes ?? []) {
      runArgs.push(`-v ${shellQuote(resolveDockerVolumeArg(vol, plugin.id, isOfficialPlugin))}`);
    }
    runArgs.push(shellQuote(spec.image));
    for (const arg of spec.command ?? []) {
      runArgs.push(shellQuote(arg));
    }

    // Источник скрипта: скачанный по script_url допускается только с закреплённым SHA-256;
    // подмена содержимого — жёсткая ошибка без отката на встроенную копию, сбой сети — откат, если копия есть
    const readBundledScript = () => {
      const content = fs.readFileSync(path.resolve(__dirname, '../scripts', bundled!.scriptFile));
      if (spec.script_sha256) {
        const actualSha = crypto.createHash('sha256').update(content).digest('hex');
        if (actualSha !== spec.script_sha256.toLowerCase()) {
          throw new HttpError(502, `Контрольная сумма SHA-256 встроенного скрипта «${plugin.name}» не совпала — установка запрещена`);
        }
      }
      return content.toString('utf8');
    };
    let scriptContent: string | null = null;
    if (spec.script_url && spec.script_sha256) {
      const repoRow = db.prepare('SELECT url FROM plugin_repos WHERE id = ?').get(plugin.repo_id) as { url: string | null } | undefined;
      let repoIsLoopback = false;
      if (repoRow?.url) {
        try {
          repoIsLoopback = isLoopbackHost(new URL(repoRow.url).hostname);
        } catch {
          repoIsLoopback = false;
        }
      }
      const allowScriptLoopback = repoIsLoopback || (process.env.VITEST === 'true' && isOfficialPlugin);
      let buf: Buffer | null = null;
      let networkError: string | null = null;
      try {
        const resp = await outboundFetch(spec.script_url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }, {
          allowHttp: allowScriptLoopback,
          allowLoopback: allowScriptLoopback,
          allowPrivate: false,
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        buf = await readBodyLimited(resp, MAX_SCRIPT_BYTES, 'Скрипт плагина');
      } catch (err) {
        if (err instanceof HttpError && err.status === 400) throw err;
        networkError = err instanceof Error ? err.message : 'ошибка сети';
      }
      if (buf) {
        const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
        if (actualSha !== spec.script_sha256.toLowerCase()) {
          throw new HttpError(502, `Контрольная сумма SHA-256 скрипта «${plugin.name}» не совпала — установка запрещена`);
        }
        scriptContent = buf.toString('utf8');
      } else if (bundled) {
        scriptContent = readBundledScript();
      } else {
        throw new HttpError(502, `Не удалось загрузить скрипт плагина: ${networkError ?? 'ошибка сети'}`);
      }
    } else if (spec.script_url) {
      if (!bundled) {
        throw new HttpError(400, 'Скрипт плагина не закреплён SHA-256 (script_sha256) — установка запрещена');
      }
      scriptContent = readBundledScript();
    } else if (bundled) {
      scriptContent = readBundledScript();
    }

    const credentials = ProvisionService.getCredentials(server);
    const sudo = SshService.sudo(credentials);

    await runExclusive(serverId, async () => {
      assertPluginPortsFree(server, spec, plugin.id);
      const agentResult = await serviceAgent(pluginId).run(server,
        pullFirst ? 'update' : existingRow ? 'apply' : 'install', { image: spec.image, port: publishedPort });
      if (!agentResult && pullFirst) {
        const pull = await SshService.executeCommand(credentials, `${sudo}docker pull ${shellQuote(spec.image)}`, { timeoutMs: 300_000 });
        if (pull.code !== 0) {
          const errText = pull.stderr.trim() || `код ${pull.code}`;
          throw new HttpError(502, `Не удалось обновить образ «${spec.image}»: ${errText}`);
        }
      }
      const res = agentResult ?? await SshService.executeCommand(credentials,
        replaceDockerService(sudo, container, plugin.id, runArgs, scriptContent !== null ? hostDir : null),
        { input: scriptContent ?? undefined, timeoutMs: 180_000 });
      if (res.code !== 0) {
        const errText = agentResult ? `Исполнитель Docker завершился с кодом ${res.code}`
          : res.code === 42 ? 'Не удалось восстановить прежнее состояние. Проверьте контейнер на сервере.'
          : res.stderr.trim() || `код ${res.code}`;
        db.prepare(`
          INSERT INTO server_plugin_instances (server_id, plugin_id, container_name, config_json, status, last_error, updated_at)
          VALUES (?, ?, ?, ?, 'error', ?, datetime('now'))
          ON CONFLICT(server_id, plugin_id) DO UPDATE SET status = 'error', last_error = excluded.last_error, updated_at = excluded.updated_at
        `).run(serverId, plugin.id, container, writeInstanceConfig(instanceConfig), errText);
        throw new HttpError(502, `Не удалось запустить «${plugin.name}»: ${errText}`);
      }

      const warning = res.stdout.trim().split('\n').includes('cleanup-pending')
        ? 'Сервис запущен, но не удалось удалить предыдущий контейнер или его файлы. Проверьте сервер.'
        : null;
      db.prepare(`
        INSERT INTO server_plugin_instances (server_id, plugin_id, container_name, config_json, published_port, status, last_error, updated_at)
        VALUES (?, ?, ?, ?, ?, 'running', ?, datetime('now'))
        ON CONFLICT(server_id, plugin_id) DO UPDATE SET
          container_name = excluded.container_name,
          config_json = excluded.config_json,
          published_port = excluded.published_port,
          status = 'running',
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `).run(serverId, plugin.id, container, writeInstanceConfig(instanceConfig), publishedPort, warning);
      if (warning) EventService.log('warning', 'server.plugin.cleanup', `${plugin.name}: ${warning}`, { kind: 'server', id: serverId });
    });

    EventService.log(
      'info',
      pullFirst ? 'server.plugin.updated' : 'server.plugin.installed',
      pullFirst ? `На ноде «${server.name}» обновлён плагин «${plugin.name}»` : `На ноду «${server.name}» установлен плагин «${plugin.name}»`,
      { kind: 'server', id: serverId },
      { service: plugin.id, port: publishedPort ?? (spec.ports?.length === 1 ? Number(spec.ports[0].host) || null : null) },
    );
    return this.listServerPlugins(serverId).find((p) => p.plugin_id === plugin.id)!;
  }

  private static dockerInstanceContext(serverId: number, pluginId: string): {
    server: ServerRow;
    plugin: CatalogPluginItem;
    spec: DockerServiceSpec;
    row: ServerPluginInstanceRow;
  } {
    const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId) as ServerRow | undefined;
    if (!server) throw new HttpError(404, 'Сервер не найден');
    if (server.remote_panel_id) throw new HttpError(400, 'Это нода партнёра');
    const plugin = this.getPlugin(pluginId);
    if (!plugin.installed || !plugin.enabled) throw new HttpError(400, 'Сначала установите плагин в каталоге панели');
    if (plugin.kind !== 'docker-service' || !plugin.docker) throw new HttpError(400, 'Этот плагин управляется встроенным модулем панели');
    const row = db.prepare('SELECT * FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?').get(serverId, pluginId) as ServerPluginInstanceRow | undefined;
    if (!row) throw new HttpError(400, 'Плагин не установлен на этой ноде');
    return { server, plugin, spec: this.installedManifest(plugin.id)?.docker ?? plugin.docker, row };
  }

  static async restartOnServer(serverId: number, pluginId: string): Promise<ServerPluginInstanceInfo> {
    return runPluginExclusive(pluginId, async () => {
      const { server, plugin, row } = this.dockerInstanceContext(serverId, pluginId);
      const credentials = ProvisionService.getCredentials(server);
      const sudo = SshService.sudo(credentials);

      await runExclusive(serverId, async () => {
        const agentResult = await serviceAgent(pluginId).run(server, 'apply', { restart: true });
        const res = agentResult ?? await SshService.executeCommand(credentials, `${sudo}docker restart ${shellQuote(row.container_name)}`, { timeoutMs: 60_000 });
        if (res.code !== 0) {
          const errText = agentResult ? `Исполнитель Docker завершился с кодом ${res.code}` : res.stderr.trim() || `код ${res.code}`;
          db.prepare("UPDATE server_plugin_instances SET status = 'error', last_error = ?, updated_at = datetime('now') WHERE server_id = ? AND plugin_id = ?").run(errText, serverId, pluginId);
          throw new HttpError(502, `Не удалось перезапустить «${plugin.name}»: ${errText}`);
        }
        db.prepare("UPDATE server_plugin_instances SET status = 'running', last_error = NULL, updated_at = datetime('now') WHERE server_id = ? AND plugin_id = ?").run(serverId, pluginId);
      });

      EventService.log('info', 'server.plugin.restarted', `На ноде «${server.name}» перезапущен плагин «${plugin.name}»`, { kind: 'server', id: serverId }, { service: plugin.id });
      return this.listServerPlugins(serverId).find((p) => p.plugin_id === plugin.id)!;
    });
  }

  /** docker pull + переустановка контейнера с сохранением {{secret:N}} и inputs из config_json */
  static async updateOnServer(serverId: number, pluginId: string): Promise<ServerPluginInstanceInfo> {
    return runPluginExclusive(pluginId, () => {
      this.dockerInstanceContext(serverId, pluginId);
      return this.installOnServerInternal(serverId, pluginId, undefined, true);
    });
  }

  static async logsOnServer(serverId: number, pluginId: string, tail = 100): Promise<{ logs: string }> {
    const { server, row } = this.dockerInstanceContext(serverId, pluginId);
    const safeTail = Math.min(500, Math.max(1, Number.isFinite(tail) ? Math.trunc(tail) : 100));
    const credentials = ProvisionService.getCredentials(server);
    const sudo = SshService.sudo(credentials);
    const res = await runExclusive(serverId, async () =>
      await serviceAgent(pluginId).run(server, 'inspect', { tail: safeTail }) ?? SshService.executeCommand(
      credentials,
      `${sudo}docker logs --tail ${safeTail} ${shellQuote(row.container_name)} 2>&1`,
      { timeoutMs: 30_000 },
    ));
    if (res.code !== 0) {
      const detail = `${res.stdout}\n${res.stderr}`.trim() || `код ${res.code}`;
      throw new HttpError(502, `Не удалось получить логи плагина: ${detail}`);
    }
    return { logs: res.stdout };
  }

  static async checkOnServer(serverId: number, pluginId: string): Promise<ServerPluginInstanceInfo> {
    const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId) as ServerRow | undefined;
    if (!server) throw new HttpError(404, 'Сервер не найден');
    if (server.remote_panel_id) throw new HttpError(400, 'Это нода партнёра');

    const container = containerNameFor(pluginId);
    const credentials = ProvisionService.getCredentials(server);
    const sudo = SshService.sudo(credentials);

    await runExclusive(serverId, async () => {
      const agentResult = await serviceAgent(pluginId).run(server, 'inspect', {});
      if (agentResult?.code) throw new HttpError(502, 'Агент не смог проверить контейнер');
      const res = agentResult ?? await SshService.executeCommand(
        credentials,
        `${sudo}docker inspect -f '{{.State.Status}}' ${shellQuote(container)} 2>/dev/null || echo missing`,
        { timeoutMs: 20_000 },
      );
      const out = res.stdout.trim();
      const status = out === 'running' ? 'running' : out === 'missing' || !out ? 'missing' : 'stopped';
      db.prepare(`
        UPDATE server_plugin_instances SET status = ?, last_error = NULL, updated_at = datetime('now')
        WHERE server_id = ? AND plugin_id = ?
      `).run(status, serverId, pluginId);
    });

    const item = this.listServerPlugins(serverId).find((p) => p.plugin_id === pluginId);
    if (!item) throw new HttpError(404, 'Плагин не найден');
    return item;
  }

  static async removeFromServer(serverId: number, pluginId: string): Promise<void> {
    return runPluginExclusive(pluginId, async () => {
      const server = db.prepare('SELECT * FROM servers WHERE id = ?').get(serverId) as ServerRow | undefined;
      if (!server) throw new HttpError(404, 'Сервер не найден');
      if (server.remote_panel_id) throw new HttpError(400, 'Это нода партнёра');

      const container = containerNameFor(pluginId);
      const bundled = BUNDLED_PLUGIN_SCRIPTS[pluginId];
      const installedSpec = this.installedManifest(pluginId)?.docker;
      const hostDir = bundled?.hostDir ?? (installedSpec?.script_url ? pluginHostDir(pluginId) : null);
      const credentials = ProvisionService.getCredentials(server);
      const sudo = SshService.sudo(credentials);

      await runExclusive(serverId, async () => {
        const result = await serviceAgent(pluginId).run(server, 'remove', {}) ??
          await SshService.executeCommand(credentials, removeDockerService(sudo, container, pluginId, hostDir), { timeoutMs: 30_000 });
        if (result.code !== 0) throw new HttpError(502, 'Не удалось удалить сервис. Проверьте Docker и файлы на сервере.');
        db.prepare('DELETE FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?').run(serverId, pluginId);
      });

      EventService.log('info', 'server.plugin.removed', `С ноды «${server.name}» удалён плагин «${pluginId}»`, { kind: 'server', id: serverId }, { service:pluginId });
    });
  }
}
