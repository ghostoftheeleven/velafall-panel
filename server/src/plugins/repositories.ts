import { panelEnv } from '../utils/env.js';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { OFFICIAL_CATALOG, OFFICIAL_CATALOG_URL, OFFICIAL_REPO_ID, type PluginCatalogDocument, type PluginManifest } from './official-catalog.js';
import { compareVersions, validateCatalog, isLoopbackHost, validateRepoUrl } from '../services/plugin-manifest.js';
import { HttpError, readBodyLimited } from '../utils/http.js';
import { outboundFetch } from '../utils/outbound-fetch.js';
import { EventService } from '../services/event.service.js';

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

const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

function officialCatalogUrl(): string {
  return panelEnv('OFFICIAL_PLUGINS_URL')?.trim() || OFFICIAL_CATALOG_URL;
}

/** Загружает и валидирует JSON-каталог по URL (builtin разрешён только для официального репозитория) */
export async function fetchRemoteCatalog(url: string, allowBuiltin = false): Promise<PluginCatalogDocument> {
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

function loadRepoPlugins(repo: PluginRepoRow): PluginManifest[] {
  if (repo.cached_catalog) {
    try {
      const doc = JSON.parse(repo.cached_catalog) as PluginCatalogDocument;
      if (Array.isArray(doc.plugins)) {
        // Old releases stripped the module descriptor while validating the catalog.
        // Repair the offer only. The installed version and its bytes remain pinned.
        if (repo.id !== OFFICIAL_REPO_ID) return doc.plugins;
        return doc.plugins.map(plugin => {
          if (plugin.runtime?.module || !plugin.runtime?.server_url?.startsWith(
            'https://raw.githubusercontent.com/ghostoftheeleven/velafall-plugins/')) return plugin;
          const compatible = OFFICIAL_CATALOG.plugins.find(p => p.id === plugin.id && p.runtime?.module);
          return compatible && compareVersions(plugin.version, compatible.version) <= 0 ? compatible : plugin;
        });
      }
    } catch {
      // при повреждённом кэше ниже сработает резерв для официального каталога
    }
  }
  if (repo.id === OFFICIAL_REPO_ID || repo.builtin) {
    return OFFICIAL_CATALOG.plugins;
  }
  return [];
}

export function readRepositories() {
  const rows = db.prepare('SELECT * FROM plugin_repos ORDER BY builtin DESC, created_at ASC').all() as unknown as PluginRepoRow[];
  return rows.map(row => {
    const plugins = loadRepoPlugins(row);
    const info: PluginRepoInfo = {
      id: row.id,
      name: row.name,
      url: row.id === OFFICIAL_REPO_ID ? (row.url || officialCatalogUrl()) : row.url,
      description: row.description,
      builtin: Boolean(row.builtin),
      plugin_count: plugins.length,
      last_synced_at: row.last_synced_at,
      last_error: row.last_error,
    };
    return { info, plugins };
  });
}

export function listRepos(): PluginRepoInfo[] {
  return readRepositories().map(repo => repo.info);
}

export async function addRepo(rawUrl: unknown): Promise<PluginRepoInfo> {
  const url = validateRepoUrl(rawUrl);
  const existing = db.prepare('SELECT id FROM plugin_repos WHERE url = ?').get(url);
  if (existing) throw new HttpError(409, 'Этот репозиторий уже добавлен');

  const catalog = await fetchRemoteCatalog(url);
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

export async function syncRepo(repoId: string): Promise<PluginRepoInfo> {
  const repo = db.prepare('SELECT * FROM plugin_repos WHERE id = ?').get(repoId) as PluginRepoRow | undefined;
  if (!repo) throw new HttpError(404, 'Репозиторий не найден');
  const isOfficial = repo.id === OFFICIAL_REPO_ID || Boolean(repo.builtin);
  const targetUrl = isOfficial ? officialCatalogUrl() : repo.url;
  if (!targetUrl) {
    throw new HttpError(400, 'У репозитория не указан URL');
  }

  try {
    const catalog = await fetchRemoteCatalog(validateRepoUrl(targetUrl), isOfficial);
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
export async function syncOfficialQuietly(): Promise<void> {
  try {
    await syncRepo(OFFICIAL_REPO_ID);
  } catch {
    // при отсутствии сети панель продолжает работать на кэше/стартовом снимке
  }
}

export function deleteRepo(repoId: string): void {
  const repo = db.prepare('SELECT * FROM plugin_repos WHERE id = ?').get(repoId) as PluginRepoRow | undefined;
  if (!repo) throw new HttpError(404, 'Репозиторий не найден');
  if (repo.builtin) throw new HttpError(400, 'Официальный каталог нельзя удалить');
  db.prepare('DELETE FROM plugin_repos WHERE id = ?').run(repoId);
  EventService.log('info', 'plugin.repo.deleted', `Удалён репозиторий плагинов «${repo.name}»`);
}
