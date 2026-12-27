import { db } from '../db/index.js';
import type { PluginManifest } from './official-catalog.js';

export interface InstalledPluginRow {
  id: string;
  repo_id: string;
  version: string;
  enabled: number;
  manifest_json: string;
  installed_at: string;
  updated_at: string;
}

export function parseStoredManifest(raw?: string): PluginManifest | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as PluginManifest; }
  catch { return null; }
}

export function activePlugin(row: InstalledPluginRow, manifest: PluginManifest | null) {
  if (row.enabled === 1 && manifest?.id === row.id && manifest.version === row.version) {
    return { repo: row.repo_id, manifest };
  }
}

// Снимок принадлежит только одному синхронному чтению инвентаря.
// Перед отправкой задания проверяем его плагин заново по id.
export function activePlugins(id?: string) {
  const rows = (id === undefined
    ? db.prepare('SELECT * FROM installed_plugins WHERE enabled=1 ORDER BY id').all()
    : db.prepare('SELECT * FROM installed_plugins WHERE enabled=1 AND id=?').all(id)
  ) as unknown as InstalledPluginRow[];
  const plugins = new Map<string, ActivePlugin>();
  for (const row of rows) {
    const current = activePlugin(row, parseStoredManifest(row.manifest_json));
    if (current) plugins.set(row.id, current);
  }
  return plugins;
}

export type ActivePlugin = NonNullable<ReturnType<typeof activePlugin>>;
