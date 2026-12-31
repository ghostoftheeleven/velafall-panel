import { moduleUnavailable } from './modules.js';
import { features } from '../features/index.js';
import { db, transaction } from '../db/index.js';
import type { PluginManifest } from './official-catalog.js';
import { HttpError } from '../utils/http.js';
import { EventService } from '../services/event.service.js';
import { PluginRuntime } from '../services/plugin-runtime.service.js';
import { PANEL_VERSION, compareVersions as comparePanelVersions } from '../services/version.service.js';
import { runPluginExclusive } from '../services/provision-queue.js';
import { getPlugin, getCatalogEntry, CURRENT_PLUGIN_SDK_VERSION, type CatalogPluginItem } from './catalog.js';
import { parseStoredManifest, type InstalledPluginRow } from './installed.js';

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

function blobToBuffer(value: unknown): Buffer | null {
  if (!value) return null;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return null;
}

function capturePluginVersionSnapshot(installed: InstalledPluginRow): PluginVersionSnapshot {
  const bundleRows = db.prepare('SELECT file, content FROM plugin_bundles WHERE plugin_id = ?').all(installed.id) as unknown as {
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

function assertDependenciesSatisfied(manifest: PluginManifest): void {
  for (const dependency of manifest.dependencies ?? []) {
    const row = db.prepare('SELECT enabled FROM installed_plugins WHERE id = ?').get(dependency) as { enabled: number } | undefined;
    if (!row || !row.enabled) {
      throw new HttpError(409, `Плагин «${manifest.name}» требует установленный и включённый плагин «${dependency}»`);
    }
  }
}

function dependsOn(manifestJson: string, pluginId: string): boolean {
  const deps = parseStoredManifest(manifestJson)?.dependencies;
  return Array.isArray(deps) && deps.includes(pluginId);
}

function assertNoInstalledDependents(pluginId: string): void {
  const rows = db.prepare('SELECT id, manifest_json FROM installed_plugins WHERE id != ? ORDER BY id').all(pluginId) as unknown as {
    id: string;
    manifest_json: string;
  }[];
  const dependents = rows.filter((row) => dependsOn(row.manifest_json, pluginId)).map((row) => row.id);
  if (dependents.length > 0) {
    throw new HttpError(409, `Сначала отключите зависимые плагины: ${dependents.map((item) => `«${item}»`).join(', ')}`);
  }
}

export async function installPlugin(id: string): Promise<CatalogPluginItem> {
  return runPluginExclusive(id, async () => {
    const { manifest, repo, installed } = getCatalogEntry(id);
    const now = new Date().toISOString();
    assertDependenciesSatisfied(manifest);

    if (manifest.sdk_version && manifest.sdk_version > CURRENT_PLUGIN_SDK_VERSION) {
      throw new HttpError(
        409,
        `Плагин «${manifest.name}» требует Plugin SDK v${manifest.sdk_version} (текущая панель поддерживает SDK v${CURRENT_PLUGIN_SDK_VERSION}). Обновите панель.`,
      );
    }
    if (manifest.min_panel_version && comparePanelVersions(PANEL_VERSION, manifest.min_panel_version) < 0) {
      throw new HttpError(
        409,
        `Плагин «${manifest.name}» требует Velafall Panel версии не ниже v${manifest.min_panel_version} (установлена ${PANEL_VERSION}). Обновите панель.`,
      );
    }

    if (manifest.kind === 'runtime' && !manifest.runtime) {
      throw new HttpError(400, 'Каталог не содержит runtime-бандлы плагина. Обновите официальный репозиторий плагинов.');
    }
    const previousSnapshot = installed && installed.version !== manifest.version
      ? capturePluginVersionSnapshot(installed) : null;
    const persistManifest = () => {
      transaction(() => {
        if (previousSnapshot) recordPluginVersionSnapshot(manifest.id, previousSnapshot);
        db.prepare(`
          INSERT INTO installed_plugins (id, repo_id, version, enabled, manifest_json, installed_at, updated_at)
          VALUES (?, ?, ?, 1, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            repo_id = excluded.repo_id,
            version = excluded.version,
            enabled = 1,
            manifest_json = excluded.manifest_json,
            updated_at = excluded.updated_at
        `).run(manifest.id, repo.id, manifest.version, JSON.stringify(manifest), now, now);
      });
    };

    if (manifest.runtime) {
      await PluginRuntime.installBundles(manifest.id, manifest.version, manifest.runtime, persistManifest, {
        sdk_version: manifest.sdk_version,
        permissions: manifest.permissions,
      });
    } else {
      persistManifest();
    }

    EventService.log('info', 'plugin.installed', `Установлен плагин «${manifest.name}» (${manifest.version})`, undefined, { service:manifest.id });
    return getPlugin(id);
  });
}

export async function uninstallPlugin(id: string): Promise<void> {
  return runPluginExclusive(id, async () => {
    const inst = db.prepare('SELECT * FROM installed_plugins WHERE id = ?').get(id) as InstalledPluginRow | undefined;
    if (!inst) throw new HttpError(404, 'Плагин не установлен');
    assertNoInstalledDependents(id);
    if (moduleUnavailable(id)) throw new HttpError(409, 'Сначала восстановите файлы плагина, чтобы проверить его связи');

    // Плагин нельзя отключить, пока он используется нодами: сервисы на них остались бы без управления.
    // Совместимость с закреплёнными версиями проверяет подключённый модуль. Другие экземпляры
    // регистрируют свои ограничения через PluginRuntime.registerUninstallBlocker.
    const namesOf = (rows: { name: string }[]) => rows.map((r) => `«${r.name}»`).join(', ');
    const installed = parseStoredManifest(inst.manifest_json);
    features.beforeUninstall?.(id, namesOf);

    // Если объявленный server_url runtime-модуль не загрузился, его хуки недоступны и панель не может
    // узнать, какие ноды он обслуживает. Удаление в таком состоянии запрещено (fail-closed), иначе сервисы
    // остались бы на нодах без управляющего плагина.
    if (installed?.kind === 'runtime' && installed.runtime?.server_url && !PluginRuntime.hasLoadedServer(id)) {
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
    db.prepare('DELETE FROM plugin_module_legacy WHERE plugin_id=?').run(id);
    db.prepare('DELETE FROM installed_plugins WHERE id = ?').run(id);
    EventService.log('info', 'plugin.uninstalled', `Отключён плагин «${id}»`, undefined, { service:id });
  });
}

export function listVersionHistory(pluginId: string): PluginVersionHistoryItem[] {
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
export async function rollbackVersion(pluginId: string, version: string): Promise<CatalogPluginItem> {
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
    return getPlugin(pluginId);
  });
}
