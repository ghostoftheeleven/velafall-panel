import { db, transaction } from '../db/index.js';
import type { PluginServerContext, PluginStorageEntry } from './sdk.js';

function assertPluginKvKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > 128) {
    throw new Error('Ключ хранилища плагина должен быть строкой длиной 1–128 символов');
  }
  return key;
}

function pluginKvGet(pluginId: string, key: string): string | null {
  const row = db.prepare('SELECT value FROM plugin_kv WHERE plugin_id = ? AND key = ?').get(pluginId, assertPluginKvKey(key)) as { value: string } | undefined;
  return row?.value ?? null;
}

function pluginKvSet(pluginId: string, key: string, value: string): void {
  if (typeof value !== 'string') throw new Error('Значение хранилища плагина должно быть строкой');
  db.prepare(`
    INSERT INTO plugin_kv (plugin_id, key, value, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(pluginId, assertPluginKvKey(key), value);
}

function pluginKvDelete(pluginId: string, key: string): void {
  db.prepare('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?').run(pluginId, assertPluginKvKey(key));
}

function pluginKvList(pluginId: string): PluginStorageEntry[] {
  return db.prepare('SELECT key, value, updated_at FROM plugin_kv WHERE plugin_id = ? ORDER BY key').all(pluginId) as unknown as PluginStorageEntry[];
}

function runPluginDataMigration(pluginId: string, version: number, fn: () => void): boolean {
  if (!Number.isInteger(version) || version < 1 || version > 1_000_000) {
    throw new Error('Версия миграции плагина должна быть целым положительным числом');
  }
  if (typeof fn !== 'function') throw new Error('Миграция плагина должна быть функцией');
  const currentRaw = pluginKvGet(pluginId, '__schema_version');
  const current = currentRaw === null ? 0 : Number(currentRaw);
  if (!Number.isFinite(current) || version <= current) return false;
  transaction(() => {
    fn();
    pluginKvSet(pluginId, '__schema_version', String(version));
  });
  return true;
}

export function pluginStorage(pluginId: string): Pick<PluginServerContext, 'storage' | 'migrations'> {
  return {
    storage: {
      get: key => pluginKvGet(pluginId, key),
      set: (key, value) => pluginKvSet(pluginId, key, value),
      delete: key => pluginKvDelete(pluginId, key),
      list: () => pluginKvList(pluginId),
    },
    migrations: {
      run: (version, fn) => runPluginDataMigration(pluginId, version, fn),
    },
  };
}
