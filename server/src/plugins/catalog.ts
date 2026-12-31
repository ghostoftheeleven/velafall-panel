import { requiresFullBuild } from '../features/index.js';
import { db } from '../db/index.js';
import type { PluginManifest, PluginPermission } from './official-catalog.js';
import { VERSION_RE, compareVersions } from '../services/plugin-manifest.js';
import { HttpError } from '../utils/http.js';
import { PluginRuntime, type PluginMenuItem } from '../services/plugin-runtime.service.js';
import { readRepositories, type PluginRepoInfo } from './repositories.js';
import { parseStoredManifest, type InstalledPluginRow } from './installed.js';
import { installedClientPath } from './bundles.js';

export const CURRENT_PLUGIN_SDK_VERSION = 6;

export interface CatalogPluginItem extends PluginManifest {
  repo_id: string;
  repo_name: string;
  repo_builtin: boolean;
  installed: boolean;
  requires_full_build?: boolean;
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

export function checkRequirements(target: string) {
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

/** Доступный манифест и закреплённая версия живут отдельно от публичной карточки. */
export interface CatalogEntry {
  manifest: PluginManifest;
  repo: Pick<PluginRepoInfo, 'id' | 'name' | 'builtin'>;
  local?: boolean;
  installed?: InstalledPluginRow;
  pinned: PluginManifest | null;
}

// Один снимок на запрос. Сначала официальный источник, затем сторонние и осиротевшие установки.
export function readCatalog(onlyId?: string) {
  const sources = readRepositories();
  const rows = db.prepare('SELECT * FROM installed_plugins').all() as unknown as InstalledPluginRow[];
  const byId = new Map(rows.map(row => [row.id, row]));
  const entries = new Map<string, CatalogEntry>();
  for (const { info: repo, plugins } of sources) {
    for (const manifest of plugins) {
      if ((onlyId && manifest.id !== onlyId) || entries.has(manifest.id)) continue;
      const installed = byId.get(manifest.id);
      entries.set(manifest.id, { manifest, repo, installed, pinned: parseStoredManifest(installed?.manifest_json) });
    }
  }
  for (const installed of rows) {
    if ((onlyId && installed.id !== onlyId) || entries.has(installed.id)) continue;
    const pinned = parseStoredManifest(installed.manifest_json);
    if (pinned?.id === installed.id) {
      const repo = { id: installed.repo_id, name: 'Установлен локально', builtin: false };
      entries.set(installed.id, { manifest: pinned, installed, pinned, repo, local: true });
    }
  }
  return { entries, repos: sources.map(repo => repo.info), rows };
}

export function catalogItem({ manifest, repo, installed, pinned, local }: CatalogEntry): CatalogPluginItem {
  const menu = PluginRuntime.getPluginMenu(manifest.id);
  return {
    ...manifest,
    repo_id: repo.id,
    repo_name: repo.name,
    repo_builtin: repo.builtin,
    installed: Boolean(installed),
    ...(requiresFullBuild(manifest.id) ? { requires_full_build: true } : {}),
    enabled: Boolean(installed?.enabled),
    installed_version: installed?.version ?? null,
    update_available: Boolean(!local && installed && compareVersions(manifest.version, installed.version) > 0),
    ...(!local && pinned ? {
      installed_sdk_version: pinned.sdk_version ?? 1,
      ...(Array.isArray(pinned.permissions) ? { installed_permissions: pinned.permissions } : {}),
    } : {}),
    ...(!local && {
      has_client_bundle: Boolean(installed?.enabled && installedClientPath(installed.id, installed.version, pinned?.runtime)),
    }),
    ...(menu.length > 0 ? { menu } : {}),
  };
}

export function getCatalogOverview() {
  const { entries, repos, rows } = readCatalog();
  return {
    catalog: Array.from(entries.values(), catalogItem),
    repos,
    installed_ids: rows.filter(row => row.enabled === 1 && !requiresFullBuild(row.id)).map(row => row.id),
  };
}

export function getCatalog(): CatalogPluginItem[] {
  return getCatalogOverview().catalog;
}

export function getCatalogEntry(id: string) {
  const entry = readCatalog(id).entries.get(id);
  if (!entry) throw new HttpError(404, 'Плагин не найден в каталоге');
  return entry;
}

export function getPlugin(id: string): CatalogPluginItem {
  return catalogItem(getCatalogEntry(id));
}

export function getInstalledIds(): string[] {
  const rows = db.prepare('SELECT id FROM installed_plugins WHERE enabled = 1').all() as unknown as { id: string }[];
  return rows.map((r) => r.id).filter(id => !requiresFullBuild(id));
}

export function isEnabled(id: string): boolean {
  return !requiresFullBuild(id) && Boolean(db.prepare('SELECT 1 FROM installed_plugins WHERE id = ? AND enabled = 1').get(id));
}
