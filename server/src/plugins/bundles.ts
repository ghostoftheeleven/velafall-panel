import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDir } from '../config.js';
import { db, transaction } from '../db/index.js';
import { type PluginManifest, type PluginRuntimeSpec } from './official-catalog.js';
import { HttpError, readBodyLimited } from '../utils/http.js';
import { outboundFetch } from '../utils/outbound-fetch.js';
import type { LoadedPluginModule } from './instance.js';

const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export const pluginsDir = path.join(dataDir, 'plugins');

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function verifySha256(buf: Buffer, expectedHex: string, label: string): void {
  if (!SHA256_RE.test(expectedHex)) {
    throw new HttpError(400, `Некорректный SHA-256 для ${label}`);
  }
  const actual = Buffer.from(sha256Hex(buf), 'hex');
  const expected = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new HttpError(502, `Контрольная сумма SHA-256 для ${label} не совпала`);
  }
}

export async function downloadVerifiedBundle(url: string, expectedSha256: string, label: string): Promise<Buffer> {
  const allowLoopback = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  // outboundFetch закрепляет проверенный DNS-ответ за сокетом: отдельная проверка и следующий за ней fetch
  // оставляли окно для DNS rebinding между ними
  let response: Response;
  try {
    response = await outboundFetch(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }, { allowHttp: allowLoopback, allowLoopback, allowPrivate: false });
  } catch (err) {
    throw new HttpError(502, `Не удалось скачать ${label}: ${err instanceof Error ? err.message : 'сетевая ошибка'}`);
  }
  if (!response.ok) {
    throw new HttpError(502, `Не удалось скачать ${label}: HTTP ${response.status}`);
  }
  const buf = await readBodyLimited(response, MAX_BUNDLE_BYTES, `Бандл ${label}`);
  if (buf.length === 0) {
    throw new HttpError(400, `Некорректный размер бандла ${label}`);
  }
  verifySha256(buf, expectedSha256, label);
  return buf;
}

function bundleDir(pluginId: string, version: string): string {
  return path.join(pluginsDir, safeSegment(pluginId), safeSegment(version));
}

export function writeAtomic(filePath: string, content: Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

const BUNDLE_PARTS = ['server', 'client'] as const;
export type BundleFile = `${typeof BUNDLE_PARTS[number]}.mjs`;
export type SavedBundles = Record<BundleFile, Buffer | null>;

type BundleFileSnapshot = { existed: boolean; content: Buffer | null };

function snapshotBundleFiles(dir: string): Map<BundleFile, BundleFileSnapshot> {
  const result = new Map<BundleFile, BundleFileSnapshot>();
  for (const part of BUNDLE_PARTS) {
    const file = `${part}.mjs` as const;
    try {
      result.set(file, { existed: true, content: fs.readFileSync(path.join(dir, file)) });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      result.set(file, { existed: false, content: null });
    }
  }
  return result;
}

function restoreBundleFiles(dir: string, snapshots: Map<BundleFile, BundleFileSnapshot>, dirExisted: boolean): void {
  if (!dirExisted) {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  for (const [file, snapshot] of snapshots.entries()) {
    const filePath = path.join(dir, file);
    if (snapshot.existed && snapshot.content) writeAtomic(filePath, snapshot.content);
    else fs.rmSync(filePath, { force: true });
  }
}

/** Проверенный бандл дополнительно хранится в БД: data/plugins не входит в архив переноса панели */
function upsertBundleRow(pluginId: string, file: BundleFile, version: string, sha256: string, content: Buffer): void {
  db.prepare(`
    INSERT INTO plugin_bundles (plugin_id, file, version, sha256, content)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(plugin_id, file) DO UPDATE SET
      version = excluded.version,
      sha256 = excluded.sha256,
      content = excluded.content
  `).run(pluginId, file, version, sha256, content);
}

/**
 * Восстанавливает файл бандла из БД, если сохранённые версия и SHA-256 совпадают с установленным манифестом.
 * Содержимое проверяется по хэшу до записи на диск.
 */
function restoreBundleFromDb(pluginId: string, version: string, file: BundleFile, expectedSha256: string): boolean {
  const row = db
    .prepare('SELECT version, sha256, content FROM plugin_bundles WHERE plugin_id = ? AND file = ?')
    .get(pluginId, file) as { version: string; sha256: string; content: Uint8Array } | undefined;
  if (!row || row.version !== version || row.sha256.toLowerCase() !== expectedSha256.toLowerCase()) return false;
  try {
    const buf = Buffer.from(row.content);
    verifySha256(buf, expectedSha256, `${pluginId}/${file}`);
    writeAtomic(path.join(bundleDir(pluginId, version), file), buf);
    return true;
  } catch (err) {
    console.error(`[PLUGIN:${pluginId}] Не удалось восстановить ${file} из БД:`, err);
    return false;
  }
}

/** Кэш проверки SHA-256 клиентского бандла: не хэшируем файл заново на каждый GET /api/plugins */
const verifiedClientBundles = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

function clientBundleVerified(filePath: string, expectedSha256: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  const cached = verifiedClientBundles.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.sha256 === expectedSha256.toLowerCase()) {
    return true;
  }
  try {
    verifySha256(fs.readFileSync(filePath), expectedSha256, filePath);
  } catch {
    verifiedClientBundles.delete(filePath);
    return false;
  }
  verifiedClientBundles.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, sha256: expectedSha256.toLowerCase() });
  return true;
}

export function getClientBundlePath(pluginId: string): string | null {
  const row = db
    .prepare('SELECT version, manifest_json FROM installed_plugins WHERE id = ? AND enabled = 1')
    .get(pluginId) as { version: string; manifest_json: string } | undefined;
  if (!row) return null;
  try {
    const manifest = JSON.parse(row.manifest_json) as Partial<PluginManifest>;
    return installedClientPath(pluginId, row.version, manifest.runtime);
  } catch {
    return null;
  }
}

export function installedClientPath(pluginId: string, version: string, runtime?: PluginRuntimeSpec): string | null {
  if (!runtime?.client_url || !runtime.client_sha256) return null;
  try {
    const filePath = path.join(bundleDir(pluginId, version), 'client.mjs');
    if (!fs.existsSync(filePath)) {
      restoreBundleFromDb(pluginId, version, 'client.mjs', runtime.client_sha256);
    }
    return clientBundleVerified(filePath, runtime.client_sha256) ? filePath : null;
  } catch {
    return null;
  }
}

export function restoreBundles(id: string, version: string, runtime: PluginRuntimeSpec): boolean {
  let complete = true;
  for (const part of BUNDLE_PARTS) {
    const sha = runtime[`${part}_sha256`];
    if (!runtime[`${part}_url`] || !sha) continue;
    const file = `${part}.mjs` as const;
    if (!fs.existsSync(path.join(bundleDir(id, version), file)) && !restoreBundleFromDb(id, version, file, sha)) {
      complete = false;
    }
  }
  return complete;
}

export async function readServerModule(pluginId: string, version: string, runtime: PluginRuntimeSpec) {
  if (!runtime.server_url || !runtime.server_sha256) return null;
  const filePath = path.join(bundleDir(pluginId, version), 'server.mjs');
  if (!fs.existsSync(filePath)) return null;
  verifySha256(fs.readFileSync(filePath), runtime.server_sha256, `${pluginId}/server.mjs`);
  const moduleUrl = `${pathToFileURL(filePath).href}?v=${encodeURIComponent(version)}&t=${Date.now()}`;
  const mod = (await import(moduleUrl)) as Partial<LoadedPluginModule>;
  if (typeof mod.register !== 'function') {
    throw new HttpError(500, `Модуль плагина ${pluginId} не экспортирует функцию register(ctx)`);
  }
  return mod as LoadedPluginModule;
}

export function removeBundles(pluginId: string) {
  fs.rmSync(path.join(pluginsDir, safeSegment(pluginId)), { recursive: true, force: true });
  db.prepare('DELETE FROM plugin_bundles WHERE plugin_id = ?').run(pluginId);
}

export function pruneOtherVersions(pluginId: string, version: string) {
  const parent = path.join(pluginsDir, safeSegment(pluginId));
  try {
    for (const entry of fs.readdirSync(parent)) {
      if (entry !== safeSegment(version)) {
        fs.rmSync(path.join(parent, entry), { recursive: true, force: true });
      }
    }
  } catch {
    // каталога могло не быть — не мешает установке
  }
}

/** Сеть и проверка хешей завершаются до записи. Единственная транзакция фиксирует бандлы и манифест. */
export async function prepareBundles(
  pluginId: string,
  version: string,
  runtime: PluginRuntimeSpec,
  saved?: SavedBundles,
) {
  const verified = new Map<BundleFile, { sha: string; content: Buffer }>();
  for (const part of BUNDLE_PARTS) {
    const url = runtime[`${part}_url`];
    if (!url) continue;
    const file = `${part}.mjs` as const;
    const sha = runtime[`${part}_sha256`];
    if (!sha) throw new HttpError(400, `Для ${part}_url плагина ${pluginId} требуется ${part}_sha256`);
    const content = saved ? saved[file] : await downloadVerifiedBundle(url, sha, `${pluginId}/${file}`);
    if (!content || (saved && sha256Hex(content) !== sha.toLowerCase())) {
      throw new HttpError(500, `Сохранённый ${file} плагина ${pluginId} повреждён`);
    }
    verified.set(file, { sha, content });
  }

  const dir = bundleDir(pluginId, version);
  const existed = fs.existsSync(dir);
  const snapshots = snapshotBundleFiles(dir);
  return {
    write() {
      for (const [file, { content }] of verified) writeAtomic(path.join(dir, file), content);
    },
    commit(persistManifest?: () => void) {
      transaction(() => {
        for (const part of BUNDLE_PARTS) {
          const file = `${part}.mjs` as const;
          const item = verified.get(file);
          if (item) upsertBundleRow(pluginId, file, version, item.sha, item.content);
          else db.prepare('DELETE FROM plugin_bundles WHERE plugin_id = ? AND file = ?').run(pluginId, file);
        }
        persistManifest?.();
      });
    },
    rollback() {
      restoreBundleFiles(dir, snapshots, existed);
    },
  };
}
