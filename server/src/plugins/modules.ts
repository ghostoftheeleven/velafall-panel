import { Router, type RequestHandler } from 'express';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDir } from '../config.js';
import { db, transaction } from '../db/index.js';
import { legacyProfileCondition } from '../db/profile-migration.js';
import { features, type PanelFeatures } from '../features/index.js';
import { MigrationService } from '../services/migration.service.js';
import { compareVersions, validateManifest, validateModuleSpec } from '../services/plugin-manifest.js';
import { Scheduler } from '../services/scheduler.js';
import { HttpError } from '../utils/http.js';
import { downloadVerifiedBundle, writeAtomic } from './bundles.js';
import { OFFICIAL_CATALOG, type PluginModuleSpec } from './official-catalog.js';

type RouteGroup = 'publicRoutes' | 'partnerRoutes' | 'routes';
type Contributions = Omit<PanelFeatures,'workers'|'profiles'|'sensor'|'stores'>;
type Prepared = {
  spec: PluginModuleSpec;
  code: Contributions;
  routers: Record<RouteGroup, Router>;
  client: Buffer;
  persist: () => void;
};

const owners = new Map<string, Prepared>();
const unavailable = new Set<string>();
export function moduleUnavailable(id: string) { return unavailable.has(id); }
const loading = new Map<string, Promise<Prepared>>();
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
let active: Prepared | undefined;
let timer: Scheduler | undefined;
let running = false;
let original: Partial<Contributions> | undefined;
const routes: RouteGroup[] = ['publicRoutes','partnerRoutes','routes'];

function pathFor(hash: string) {
  return join(dataDir, 'modules', hash + '.mjs');
}

// An archive contains the exact bytes that were installed. A cache miss is the
// only reason to fetch the immutable URL. Never follow a moving tag or branch.
async function bytes(spec: PluginModuleSpec, part: 'client' | 'server') {
  const sha = spec[`${part}_sha256`];
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plugin_module_cache'").get();
  const row = table && db.prepare('SELECT content FROM plugin_module_cache WHERE digest=?').get(sha);
  if (row?.content instanceof Uint8Array) {
    const data = Buffer.from(row.content);
    if (digest(data) === sha) return data;
  }
  const path = pathFor(sha);
  if (existsSync(path)) {
    const data = readFileSync(path);
    if (digest(data) === sha) return data;
  }
  return downloadVerifiedBundle(spec[`${part}_url`], sha, spec.id + '/' + part);
}

async function prepare(spec: PluginModuleSpec): Promise<Prepared> {
  const [server, client, { moduleHost }] = await Promise.all([bytes(spec, 'server'), bytes(spec, 'client'), import('./module-host.js')]);
  const path = pathFor(spec.server_sha256);
  if (!existsSync(path) || digest(readFileSync(path)) !== spec.server_sha256) writeAtomic(path, server);
  const mod = await import(/* @vite-ignore */ pathToFileURL(path).href);
  if (mod.abi !== 1 || typeof mod.activate !== 'function' || !Array.isArray(mod.imports) ||
      !mod.imports.every((key: unknown) => typeof key === 'string' && Object.hasOwn(moduleHost, key))) {
    throw new HttpError(409, 'Обновите панель для подключения общего модуля');
  }
  const code: Contributions = mod.activate(moduleHost, (pluginId: string) => owners.has(pluginId));
  if (!code || typeof code !== 'object' || Object.keys(code).some(k => ['workers','profiles','sensor','stores'].includes(k))) {
    throw new HttpError(409, 'Некорректный интерфейс общего модуля');
  }
  const routers = { publicRoutes: Router(), partnerRoutes: Router(), routes: Router() };
  for (const kind of routes) code[kind]?.(routers[kind]);
  return { spec, client, code, routers, persist() {
    // Another provider may have completed its download since preparation began.
    compatibleModule(spec);
    const save = db.prepare(`INSERT INTO plugin_module_cache(digest,content) VALUES (?,?)
      ON CONFLICT(digest) DO UPDATE SET content=excluded.content WHERE content<>excluded.content`);
    save.run(spec.server_sha256, server);
    save.run(spec.client_sha256, client);
  } };
}

// The last pre-module schema must stay readable by the previous release when
// the first upgrade cannot obtain its compatibility files. No migrations yet.
export async function preflightModules() {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (!version || version >= 59) return;
  const has = (table: string, where = '1') =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
    db.prepare('SELECT 1 FROM ' + table + ' WHERE ' + where + ' LIMIT 1').get();
  const other = ['clients','subscribers','bridges','partners','remote_panels'].some(t => has(t));
  const affected = has('servers', version === 58 ? legacyProfileCondition : '1') ||
    has('installed_plugins', "enabled=1 AND id IN ('amneziawg','vless-reality')");
  if (!other && !affected) return;
  const seen = new Set<string>();
  for (const plugin of OFFICIAL_CATALOG.plugins) {
    if (!plugin.runtime?.module || !['amneziawg','vless-reality'].includes(plugin.id)) continue;
    const spec = validateModuleSpec(plugin.runtime.module);
    const key = spec.server_sha256 + spec.client_sha256;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const part of ['server','client'] as const) {
      const file = pathFor(spec[`${part}_sha256`]);
      try {
        const data = await bytes(spec, part);
        if (!existsSync(file) || digest(readFileSync(file)) !== spec[`${part}_sha256`]) writeAtomic(file, data);
      } catch {
        throw new Error('Не удалось подготовить файлы совместимости до миграции. Сохранена прежняя схема. Проверьте доступ к каталогу или используйте npm run modules -- cache.');
      }
    }
    // Validate the interface before taking the first irreversible schema step.
    await prepareModule(spec);
  }
  if (!seen.size) throw new Error('Отсутствует закреплённый модуль совместимости. Прежняя схема сохранена.');
}

function compatibleModule(spec: PluginModuleSpec) {
  for (const current of owners.values()) {
    if (current.spec.id !== spec.id) throw new HttpError(409, 'Общий модуль несовместим с установленным набором');
    if (current.spec.version === spec.version) {
      if (current.spec.server_sha256 !== spec.server_sha256 || current.spec.client_sha256 !== spec.client_sha256) {
        throw new HttpError(409, 'Содержимое уже установленной версии общего модуля изменилось');
      }
      return current;
    }
  }
}

export async function prepareModule(input: PluginModuleSpec) {
  const spec = validateModuleSpec(input);
  const existing = compatibleModule(spec);
  if (existing) return existing;
  const key = [spec.id, spec.version, spec.server_sha256, spec.client_sha256].join(':');
  let promise = loading.get(key);
  if (!promise) {
    promise = prepare(spec).finally(() => loading.delete(key));
    loading.set(key, promise);
  }
  return promise;
}

function schedule() {
  timer?.stop();
  timer = undefined;
  if (!running || !active?.code.background) return;
  timer = new Scheduler(() => MigrationService.isBackgroundPaused());
  active.code.background(timer);
}

export function assignModule(id: string, next?: Prepared) {
  unavailable.delete(id);
  if (next) owners.set(id, next);
  else owners.delete(id);
  const selected = [...owners.values()].sort((a,b) => compareVersions(b.spec.version,a.spec.version))[0];
  if (selected === active) return;
  if (active) {
    for (const key of Object.keys(active.code) as (keyof Contributions)[]) delete features[key];
    Object.assign(features, original);
  }
  active = selected;
  if (selected) {
    original = Object.fromEntries(Object.keys(selected.code).filter(k => Object.hasOwn(features,k))
      .map(k => [k, features[k as keyof Contributions]]));
    Object.assign(features, selected.code);
  }
  schedule();
}

export function startModules() { running = true; schedule(); }
export function stopModules() { running = false; schedule(); }
export function unloadModules() {
  stopModules();
  unavailable.clear();
  for (const id of owners.keys()) assignModule(id);
}

export function moduleRoutes(kind: RouteGroup): RequestHandler {
  // The router itself is stable. A hot update swaps only its immutable target.
  const legacy = Router();
  if (!active) features[kind]?.(legacy);
  return (req,res,next) => (active?.routers[kind] ?? legacy)(req,res,next);
}

export function clientModule() {
  if (!active) return undefined;
  const { id, version, client_sha256 } = active.spec;
  return { id, version, digest: client_sha256, owners: [...owners.keys()].sort() };
}

export function moduleSource(hash: string) {
  if (active?.spec.client_sha256 === hash) return active.client;
}

export function legacyModule(id: string) {
  const row = db.prepare('SELECT descriptor FROM plugin_module_legacy WHERE plugin_id=?').get(id);
  if (!row) return undefined;
  return row.descriptor ? validateModuleSpec(JSON.parse(String(row.descriptor))) :
    OFFICIAL_CATALOG.plugins.find(p => p.id === id)?.runtime?.module;
}

// Called before advertising readiness. Installation never executes a plugin's
// new main module in place of its pinned version. Legacy users get only the
// adapter formerly linked into the panel, including for old subscription URLs.
export async function restoreModules() {
  const links = db.prepare(`SELECT plugin_id FROM plugin_module_legacy UNION
    SELECT id FROM installed_plugins WHERE enabled=1 AND repo_id='official'`).all();
  for (const row of links) {
    const id = String(row.plugin_id);
    try { await restoreOwner(id); }
    catch {
      // A broken optional package must not take down the inventory, login or backups.
      // Keep its data, disable only its hooks and allow explicit recovery via the catalog.
      unavailable.add(id);
      console.error('[PLUGIN] Не удалось восстановить проверенные файлы модуля ' + id + '. Проверьте кеш или переустановите плагин.');
    }
  }
}

async function restoreOwner(id: string) {
  const pin = db.prepare("SELECT version,manifest_json FROM installed_plugins WHERE enabled=1 AND repo_id='official' AND id=?").get(id);
  let manifest;
  try { manifest = JSON.parse(String(pin?.manifest_json ?? '{}')); } catch { manifest = {}; }
  const legacy = !manifest.runtime?.module && legacyModule(id);
  const descriptor = manifest.runtime?.module ?? legacy;
  if (!descriptor) return;
  if (manifest.runtime?.module) {
    const checked = validateManifest(manifest, true);
    if (checked.id !== id || checked.version !== pin?.version) throw new Error('Проверьте закрепление модуля ' + id);
  }
  const prepared = await prepareModule(descriptor);
  transaction(() => {
    prepared.persist();
    if (legacy && !manifest.runtime?.module) {
      db.prepare('UPDATE plugin_module_legacy SET descriptor=? WHERE plugin_id=? AND descriptor IS NULL')
        .run(JSON.stringify(prepared.spec), id);
    }
  });
  assignModule(id, prepared);
}
