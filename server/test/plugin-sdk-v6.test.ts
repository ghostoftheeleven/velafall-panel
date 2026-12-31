import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { validateCatalog } from '../src/services/plugin.service.js';
import { MigrationService } from '../src/services/migration.service.js';
import { PluginRuntime, pluginsDir, type PluginRuntimeAccess } from '../src/services/plugin-runtime.service.js';
import { createAdminApi, type TestEnv } from './helpers/api.js';
import { startTestServer } from './test-app.js';

const VERSION = '1.0.0';
const RUNTIME_IDS = [
  'sdk6-storage',
  'sdk6-storage-other',
  'sdk6-readonly',
  'sdk6-writeonly',
  'sdk6-no-caps',
  'sdk6-health-services',
  'sdk6-health-timeout',
  'sdk6-backup-timeout',
  'sdk6-tasks',
  'sdk6-lifecycle',
  'sdk6-history',
  'sdk6-register',
  'sdk6-write',
  'sdk6-database',
];

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function writeBundle(id: string, code: string, version = VERSION): void {
  const dir = path.join(pluginsDir, id, version);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.mjs'), code, { mode: 0o600 });
}

async function loadRuntime(id: string, code: string, access: PluginRuntimeAccess, version = VERSION): Promise<void> {
  writeBundle(id, code, version);
  await PluginRuntime.loadPlugin(id, version, {
    server_url: 'https://example.com/server.mjs',
    server_sha256: sha256(code),
  }, access);
}

function runtimeManifest(id: string, sdkVersion = 6, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `SDK6 ${id}`,
    short_description: 'test',
    description: 'test',
    author: 'Dementia Team',
    category: 'utility',
    version: VERSION,
    kind: 'runtime',
    sdk_version: sdkVersion,
    permissions: [],
    runtime: {
      server_url: 'https://example.com/server.mjs',
      server_sha256: '0'.repeat(64),
    },
    changelog: [],
    ...extra,
  };
}

function catalogWith(plugins: Record<string, unknown>[]) {
  return { schema_version: 1, name: 'SDK6 test catalog', description: '', plugins };
}

function captureContextCode(key: string): string {
  return `export function register(ctx) { globalThis[${JSON.stringify(key)}] = ctx; }\n`;
}

function dockerManifest(id: string, dependencies: string[] = []) {
  return {
    id,
    name: `Docker ${id}`,
    short_description: 'test',
    description: 'test',
    author: 'Tester',
    category: 'utility',
    version: '1.0.0',
    kind: 'docker-service',
    dependencies,
    docker: { image: 'nginx:alpine' },
    changelog: [],
  };
}

async function startCatalogServer(getBody: () => unknown, extraHandler?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean) {
  const srv = http.createServer((req, res) => {
    if (extraHandler?.(req, res)) return;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(getBody()));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}/catalog.json`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

let env: TestEnv;
let admin: ReturnType<typeof createAdminApi>;

beforeAll(async () => {
  initDatabase();
  env = await startTestServer();
  admin = createAdminApi(env, 'sdk6_admin');
});

afterAll(async () => {
  await env.close();
});

afterEach(async () => {
  for (const id of RUNTIME_IDS) {
    await PluginRuntime.removeBundles(id).catch(() => {});
  }
  db.prepare('DELETE FROM plugin_kv').run();
  db.prepare('DELETE FROM plugin_version_history').run();
  db.prepare('DELETE FROM server_plugin_instances').run();
  db.prepare('DELETE FROM installed_plugins').run();
  db.prepare('DELETE FROM plugin_repos WHERE builtin = 0').run();
  db.prepare("UPDATE plugin_repos SET cached_catalog = NULL, last_error = NULL WHERE id = 'official'").run();
  for (const key of ['__sdk6StorageCtx', '__sdk6OtherCtx', '__sdk6ReadonlyCtx', '__sdk6WriteonlyCtx', '__sdk6NoCapsCtx', '__sdk6TasksCtx', '__sdk6LifecycleEvents']) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  vi.restoreAllMocks();
});

describe('Plugin SDK v6: манифест', () => {
  it('валидирует dependencies, settings_schema, services и новые разрешения', () => {
    const valid = validateCatalog(catalogWith([
      runtimeManifest('sdk6-valid', 6, {
        permissions: ['storage:read', 'storage:write', 'tasks:register', 'health:register', 'services:register'],
        dependencies: ['base-plugin', 'vendor.helper'],
        settings_schema: [
          { key: 'token', label: 'Токен', type: 'password', required: true, description: 'Секрет' },
          { key: 'mode', label: 'Режим', type: 'select', default: 'safe', options: ['safe', 'fast'] },
          { key: 'retries', label: 'Повторы', type: 'number', default: 3 },
          { key: 'enabled', label: 'Включено', type: 'boolean', default: true },
        ],
        services: [{ id: 'main', name: 'Основной сервис', kind: 'daemon', description: 'Проверка' }],
      }),
    ]), true);

    const plugin = valid.plugins[0];
    expect(plugin.sdk_version).toBe(6);
    expect(plugin.permissions).toEqual(['storage:read', 'storage:write', 'tasks:register', 'health:register', 'services:register']);
    expect(plugin.dependencies).toEqual(['base-plugin', 'vendor.helper']);
    expect(plugin.settings_schema).toHaveLength(4);
    expect(plugin.services).toEqual([{ id: 'main', name: 'Основной сервис', kind: 'daemon', description: 'Проверка' }]);

    expect(() => validateCatalog(catalogWith([runtimeManifest('sdk6-selfdep', 6, { dependencies: ['sdk6-selfdep'] })]), true)).toThrow(/сам от себя/);
    expect(() => validateCatalog(catalogWith([runtimeManifest('sdk6-baddep', 6, { dependencies: ['BAD'] })]), true)).toThrow(/Некорректная зависимость/);
    expect(() => validateCatalog(catalogWith([runtimeManifest('sdk6-manydeps', 6, { dependencies: Array.from({ length: 17 }, (_, i) => `dep-${i}`) })]), true)).toThrow(/до 16/);
    expect(() => validateCatalog(catalogWith([runtimeManifest('sdk6-badsetting', 6, {
      settings_schema: [{ key: 'x', label: 'X', type: 'unknown' }],
    })]), true)).toThrow(/Неизвестный тип настройки/);
    expect(() => validateCatalog(catalogWith([runtimeManifest('sdk6-manysettings', 6, {
      settings_schema: Array.from({ length: 33 }, (_, i) => ({ key: `s${i}`, label: `S${i}`, type: 'text' })),
    })]), true)).toThrow(/до 32/);
    expect(() => validateCatalog(catalogWith([runtimeManifest('sdk6-manyservices', 6, {
      services: Array.from({ length: 17 }, (_, i) => ({ id: `svc-${i}`, name: `Service ${i}`, kind: 'daemon' })),
    })]), true)).toThrow(/до 16/);
  });

  it('сохраняет совместимость манифестов SDK v1–v5', () => {
    for (const sdkVersion of [1, 4]) {
      const legacy = validateCatalog(catalogWith([runtimeManifest(`sdk6-legacy-${sdkVersion}`, sdkVersion, { permissions: undefined })]), true);
      expect(legacy.plugins[0].sdk_version).toBe(sdkVersion);
      expect(legacy.plugins[0].permissions).toBeUndefined();
    }

    const v5 = validateCatalog(catalogWith([
      runtimeManifest('sdk6-v5-compat', 5, {
        permissions: ['db', 'ssh', 'telegram', 'settings', 'scheduler', 'lifecycle', 'tls', 'secrets', 'protocols', 'backups', 'subscriptions'],
      }),
    ]), true);
    expect(v5.plugins[0].permissions).toHaveLength(11);
    expect(() => validateCatalog(catalogWith([runtimeManifest('sdk6-v5-no-perms', 5, { permissions: undefined })]), true)).toThrow(/permissions/);
    expect(() => validateCatalog(catalogWith([runtimeManifest('sdk6-v5-storage-cap', 5, { permissions: ['storage:read'] })]), true)).toThrow(/SDK v6/);
  });

  it('миграция v44 создаёт изолированное KV-хранилище и историю версий', () => {
    for (const table of ['plugin_kv', 'plugin_version_history']) {
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).toBeTruthy();
    }
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_plugin_version_history_plugin'").get()).toBeTruthy();
  });
});

describe('Plugin SDK v6: storage, migrations и разрешения', () => {
  it('изолирует KV по plugin_id и выполняет миграцию только один раз атомарно', async () => {
    await loadRuntime('sdk6-storage', captureContextCode('__sdk6StorageCtx'), {
      sdk_version: 6,
      permissions: ['storage:read', 'storage:write'],
    });
    await loadRuntime('sdk6-storage-other', captureContextCode('__sdk6OtherCtx'), {
      sdk_version: 6,
      permissions: ['storage:read', 'storage:write'],
    });
    const ctx = (globalThis as Record<string, any>).__sdk6StorageCtx;
    const other = (globalThis as Record<string, any>).__sdk6OtherCtx;

    ctx.storage.set('shared', 'first');
    expect(ctx.storage.get('shared')).toBe('first');
    expect(other.storage.get('shared')).toBeNull();
    other.storage.set('shared', 'second');
    expect(ctx.storage.get('shared')).toBe('first');
    expect(other.storage.get('shared')).toBe('second');

    expect(ctx.migrations.run(1, () => ctx.storage.set('migrated', 'yes'))).toBe(true);
    expect(ctx.storage.get('migrated')).toBe('yes');
    expect(ctx.migrations.run(1, () => ctx.storage.set('migrated', 'again'))).toBe(false);
    expect(ctx.storage.get('migrated')).toBe('yes');
    expect(ctx.storage.get('__schema_version')).toBe('1');

    expect(() => ctx.migrations.run(2, () => {
      ctx.storage.set('rolled-back', 'yes');
      throw new Error('migration failed');
    })).toThrow('migration failed');
    expect(ctx.storage.get('rolled-back')).toBeNull();
    expect(ctx.storage.get('__schema_version')).toBe('1');

    const listed = ctx.storage.list();
    expect(listed.map((row: { key: string }) => row.key)).toEqual(expect.arrayContaining(['shared', 'migrated', '__schema_version']));
    expect(listed.find((row: { key: string }) => row.key === 'shared')).toMatchObject({ value: 'first' });
    ctx.storage.delete('shared');
    expect(ctx.storage.get('shared')).toBeNull();
    expect(other.storage.get('shared')).toBe('second');
  });

  it('сохраняет запись и миграции без чтения при единственном разрешении storage:write', async () => {
    await loadRuntime('sdk6-writeonly', captureContextCode('__sdk6WriteonlyCtx'), {
      sdk_version: 6, permissions: ['storage:write'],
    });
    const ctx = (globalThis as Record<string, any>).__sdk6WriteonlyCtx;
    expect(Object.keys(ctx.storage).sort()).toEqual(['delete', 'set']);
    expect(ctx.migrations.run(1, () => ctx.storage.set('key', 'value'))).toBe(true);
    const read = () => db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='sdk6-writeonly' AND key='key'").get();
    expect(read()).toMatchObject({ value: 'value' });
    ctx.storage.delete('key');
    expect(read()).toBeUndefined();
  });

  it('не регистрирует модуль с повреждённой версией SDK из локального манифеста', async () => {
    await expect(loadRuntime('sdk6-no-caps', captureContextCode('__sdk6NoCapsCtx'), {
      sdk_version: 5.5, permissions: [],
    })).rejects.toThrow(/sdk_version/);
    expect(PluginRuntime.hasLoadedServer('sdk6-no-caps')).toBe(false);
    expect('__sdk6NoCapsCtx' in globalThis).toBe(false);
  });

  it('не выдаёт storage, migrations, services, health и tasks без соответствующих разрешений', async () => {
    db.prepare("INSERT INTO plugin_kv (plugin_id, key, value) VALUES ('sdk6-readonly', 'seed', 'value')").run();
    await loadRuntime('sdk6-readonly', captureContextCode('__sdk6ReadonlyCtx'), {
      sdk_version: 6,
      permissions: ['storage:read'],
    });
    const readonlyCtx = (globalThis as Record<string, any>).__sdk6ReadonlyCtx;
    expect(readonlyCtx.storage.get('seed')).toBe('value');
    expect('set' in readonlyCtx.storage).toBe(false);
    expect('delete' in readonlyCtx.storage).toBe(false);
    expect('migrations' in readonlyCtx).toBe(false);
    expect('services' in readonlyCtx).toBe(false);
    expect('health' in readonlyCtx).toBe(false);
    expect('tasks' in readonlyCtx).toBe(false);

    await loadRuntime('sdk6-no-caps', captureContextCode('__sdk6NoCapsCtx'), { sdk_version: 6, permissions: [] });
    const emptyCtx = (globalThis as Record<string, any>).__sdk6NoCapsCtx;
    for (const key of ['storage', 'migrations', 'services', 'health', 'tasks']) {
      expect(key in emptyCtx).toBe(false);
    }
  });
});

describe('Plugin SDK v6: health, services, tasks и lifecycle', () => {
  it('отдаёт здоровье через API и добавляет зарегистрированный сервис в обзор', async () => {
    await loadRuntime('sdk6-health-services', `export function register(ctx) {
  ctx.health.register(async () => ({ status: 'warn', message: 'нужна проверка', details: { nodes: 2, external: true, label: 'main' } }));
  ctx.services.register({ id: 'main', name: 'SDK service', serverId: 42, status: 'degraded', version: '1.2.3', detail: '2 узла' });
}\n`, {
      sdk_version: 6,
      permissions: ['health:register', 'services:register'],
    });

    const health = await admin.api('/api/plugins/sdk6-health-services/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({
      status: 'warn',
      message: 'нужна проверка',
      details: { nodes: 2, external: true, label: 'main' },
    });

    const overview = await admin.api('/api/overview');
    expect(overview.status).toBe(200);
    const declared = overview.body.services.find((service: { plugin_id?: string; id?: string }) =>
      service.plugin_id === 'sdk6-health-services' && service.id === 'main');
    expect(declared).toMatchObject({
      plugin_id: 'sdk6-health-services',
      id: 'main',
      name: 'SDK service',
      server_id: 42,
      status: 'degraded',
      version: '1.2.3',
      detail: '2 узла',
    });

    await PluginRuntime.unloadPlugin('sdk6-health-services');
    const afterUnload = await admin.api('/api/overview');
    expect(afterUnload.body.services.some((service: { plugin_id?: string }) => service.plugin_id === 'sdk6-health-services')).toBe(false);
    expect((await admin.api('/api/plugins/sdk6-health-services/health')).status).toBe(404);
  });

  it('различает серверы и компоненты одного плагина, отмечает устаревшие данные и удаляет нужный экземпляр', async () => {
    await loadRuntime('sdk6-inventory', captureContextCode('__inventoryCtx'), { sdk_version: 6, permissions: ['services:register'] });
    const ctx = (globalThis as Record<string, any>).__inventoryCtx;
    const base = { name: 'Почта', id: 'mail', status: 'running' };
    ctx.services.register({ ...base, serverId: 7 });
    ctx.services.register({ ...base, serverId: 8 });
    ctx.services.register({ ...base, name: 'Веб-почта', id: 'web', serverId: 7, status: 'degraded' });
    ctx.services.register({ ...base, serverId: 8, observedAt: '2021-01-01T00:00:00Z', staleAfterSeconds: 60 });
    const list = async () => (await admin.api('/api/overview')).body.services.filter((s: {plugin_id:string}) => s.plugin_id === 'sdk6-inventory');
    const rows = await list();
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({ server_id: 8, status: 'unknown', detail: 'Нет свежей проверки' });
    expect((await admin.api('/api/overview/services/7')).body.filter((s: {plugin_id:string}) => s.plugin_id === 'sdk6-inventory')).toHaveLength(2);
    ctx.services.unregister('mail', 7);
    expect(await list()).toHaveLength(2);
    expect((await list())[0].server_id).toBe(8);
    await PluginRuntime.unloadPlugin('sdk6-inventory');
    expect(await list()).toHaveLength(0);
    delete (globalThis as Record<string,unknown>).__inventoryCtx;
  });

  it('локальные адреса принадлежат плагину, из пользовательских данных выходят только допустимые поля', async () => {
    await loadRuntime('sdk6-endpoints', captureContextCode('__endpointsCtx'), { sdk_version: 6, permissions: ['lifecycle'] });
    const ctx = (globalThis as Record<string, any>).__endpointsCtx;
    const id = Number(db.prepare("INSERT INTO servers(name,host) VALUES ('one','localhost')").run().lastInsertRowid);
    ctx.registerLocalEndpoints((serverId:number) => serverId === id ? [
      { id:'web', name:'Web', port:1234, scheme:'https', credentials:'private-value', host:'external.example' },
      { id:'bad', name:'Private', port:99999 },
    ] : []);
    expect(ctx.getLocalEndpoints(id).services).toEqual([]);
    const out = PluginRuntime.localEndpoints(id,'reader');
    expect(out.services).toContainEqual({id:'web',name:'Web',port:1234,scheme:'https',source:'runtime',pluginId:'sdk6-endpoints'});
    expect(JSON.stringify(out)).not.toMatch(/external.example|private-value|99999/);
    await PluginRuntime.unloadPlugin('sdk6-endpoints');
    expect(PluginRuntime.localEndpoints(id,'reader').providers).not.toContain('sdk6-endpoints');
    delete (globalThis as Record<string, unknown>).__endpointsCtx;
  });

  it('tasks.run пропускает работу на паузе переноса и выполняет её в обычном состоянии', async () => {
    await loadRuntime('sdk6-tasks', captureContextCode('__sdk6TasksCtx'), {
      sdk_version: 6,
      permissions: ['tasks:register'],
    });
    const ctx = (globalThis as Record<string, any>).__sdk6TasksCtx;
    let ran = 0;
    await expect(ctx.tasks.run('normal', async () => {
      ran += 1;
      return 'done';
    })).resolves.toBe('done');
    expect(ran).toBe(1);

    vi.spyOn(MigrationService, 'isBackgroundPaused').mockReturnValue(true);
    await expect(ctx.tasks.run('paused', async () => {
      ran += 1;
      return 'must-not-run';
    })).resolves.toBeNull();
    expect(ran).toBe(1);
  });

  it('не зависает на проверке здоровья и возвращает bad по таймауту', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadRuntime('sdk6-health-timeout', `export function register(ctx) {
  ctx.health.register(() => new Promise(() => {}));
}\n`, { sdk_version: 6, permissions: ['health:register'] });

    const report = await PluginRuntime.checkPluginHealth('sdk6-health-timeout', 25);
    expect(report.status).toBe('bad');
    expect(report.message).toContain('не завершилась');
    await PluginRuntime.unloadPlugin('sdk6-health-timeout');
  });

  it('не блокирует резервное копирование зависшим backup-хуком', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadRuntime('sdk6-backup-timeout', `export function register(ctx) {
  ctx.registerBackupHook(() => new Promise(() => {}));
}\n`, { sdk_version: 6, permissions: ['backups'] });

    const started = Date.now();
    await expect(PluginRuntime.runBackupHooks(25)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(db.prepare("SELECT 1 FROM events WHERE type = 'plugin.backup_hook.failed'").get()).toBeTruthy();
    await PluginRuntime.unloadPlugin('sdk6-backup-timeout');
  });

  it('вызывает onEnable при загрузке и onDisable/onUnload при выгрузке, не прерываясь на ошибках хуков', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadRuntime('sdk6-lifecycle', `export function register(ctx) {
  globalThis.__sdk6LifecycleEvents = ['register'];
}
export function onEnable() { globalThis.__sdk6LifecycleEvents.push('enable'); }
export function onDisable() { globalThis.__sdk6LifecycleEvents.push('disable'); throw new Error('disable failed'); }
export function onUnload() { globalThis.__sdk6LifecycleEvents.push('unload'); }\n`, {
      sdk_version: 6,
      permissions: [],
    });

    expect((globalThis as Record<string, any>).__sdk6LifecycleEvents).toEqual(['register', 'enable']);
    await PluginRuntime.unloadPlugin('sdk6-lifecycle');
    expect((globalThis as Record<string, any>).__sdk6LifecycleEvents).toEqual(['register', 'enable', 'disable', 'unload']);
    expect(db.prepare("SELECT 1 FROM events WHERE type = 'plugin.lifecycle.failed'").get()).toBeTruthy();
  });
});

describe('Plugin SDK v6: зависимости плагинов', () => {
  it('запрещает установку без включённой зависимости и удаление плагина, от которого зависят', async () => {
    const remote = await startCatalogServer(() => catalogWith([
      dockerManifest('sdk6-base'),
      dockerManifest('sdk6-dependent', ['sdk6-base']),
    ]));
    try {
      const added = await admin.api('/api/plugins/repos', 'POST', { url: remote.url });
      expect(added.status).toBe(201);

      expect((await admin.api('/api/plugins/sdk6-dependent/install', 'POST')).status).toBe(409);
      expect((await admin.api('/api/plugins/sdk6-base/install', 'POST')).status).toBe(200);
      expect((await admin.api('/api/plugins/sdk6-dependent/install', 'POST')).status).toBe(200);

      expect((await admin.api('/api/plugins/sdk6-base', 'DELETE')).status).toBe(409);
      expect((await admin.api('/api/plugins/sdk6-dependent', 'DELETE')).status).toBe(200);
      expect((await admin.api('/api/plugins/sdk6-base', 'DELETE')).status).toBe(200);
    } finally {
      await remote.close();
    }
  });
});

describe('Plugin SDK v6: история версий и откат', () => {
  it.each(['register', 'write', 'database'])('сохраняет рабочую версию при ошибке отката: %s', async failure => {
    const id = `sdk6-${failure}`;
    const active = `export function register(ctx) { ctx.router.get('/ping', (_,res) => res.json({active:true})); }`;
    const target = `export function register() { ${failure === 'register' ? 'throw Error("registration failed")' : ''} }`;
    const manifest = (version: string, code: string) => JSON.stringify(runtimeManifest(id, 6, {
      version, runtime: { server_url: 'https://example.com/server.mjs', server_sha256: sha256(code) },
    }));
    db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official','2.0.0',?)")
      .run(id, manifest('2.0.0', active));
    db.prepare("INSERT INTO plugin_bundles(plugin_id,file,version,sha256,content) VALUES (?,'server.mjs','2.0.0',?,?)")
      .run(id, sha256(active), Buffer.from(active));
    db.prepare("INSERT INTO plugin_version_history(plugin_id,version,manifest_json,server_bundle) VALUES (?,'1.0.0',?,?)")
      .run(id, manifest('1.0.0', target), Buffer.from(target));
    await loadRuntime(id, active, {}, '2.0.0');
    if (failure === 'write') {
      const write = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (String(file).includes(path.join(id, '1.0.0', 'server.mjs'))) throw new Error('test disk full');
        return write(file, data, options);
      });
    }
    if (failure === 'database') db.exec(`CREATE TEMP TRIGGER fail_rollback BEFORE UPDATE ON installed_plugins
      BEGIN SELECT RAISE(ABORT, 'failed write'); END`);
    try {
      const result = await admin.api(`/api/plugins/${id}/rollback`, 'POST', { version: '1.0.0' });
      expect(result.status).toBe(500);
      expect(db.prepare('SELECT version FROM installed_plugins WHERE id=?').get(id)?.version).toBe('2.0.0');
      expect(db.prepare('SELECT sha256 FROM plugin_bundles WHERE plugin_id=?').get(id)?.sha256).toBe(sha256(active));
      expect((await admin.api(`/api/p/${id}/ping`)).body).toEqual({ active: true });
      expect(fs.readFileSync(path.join(pluginsDir, id, '2.0.0', 'server.mjs'), 'utf8')).toBe(active);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_rollback');
    }
  });

  it('сохраняет прежнюю версию при обновлении, откатывает бандл без сети и хранит не более пяти версий', async () => {
    const codeFor = (version: string) => `export function register(ctx) {
  ctx.router.get('/ping', (_req, res) => res.json({ version: ${JSON.stringify(version)} }));
}\n`;
    let catalogVersion = '1.0.0';
    const remote = await startCatalogServer(() => {
      const code = codeFor(catalogVersion);
      return catalogWith([
        runtimeManifest('sdk6-history', 6, {
          version: catalogVersion,
          runtime: {
            server_url: `http://127.0.0.1:${remote.port}/server-${catalogVersion}.mjs`,
            server_sha256: sha256(code),
          },
        }),
      ]);
    }, (req, res) => {
      const match = /^\/server-(\d+\.\d+\.\d+)\.mjs$/.exec(req.url ?? '');
      if (!match) return false;
      res.setHeader('content-type', 'application/javascript');
      res.end(codeFor(match[1]));
      return true;
    });
    const previous = process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
    process.env.VELAFALL_OFFICIAL_PLUGINS_URL = remote.url;

    try {
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      expect((await admin.api('/api/plugins/sdk6-history/install', 'POST')).status).toBe(200);
      expect((await admin.api('/api/p/sdk6-history/ping')).body).toEqual({ version: '1.0.0' });

      catalogVersion = '2.0.0';
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      expect((await admin.api('/api/plugins/sdk6-history/install', 'POST')).status).toBe(200);
      expect((await admin.api('/api/p/sdk6-history/ping')).body).toEqual({ version: '2.0.0' });

      const history = await admin.api('/api/plugins/sdk6-history/history');
      expect(history.status).toBe(200);
      expect(history.body).toHaveLength(1);
      expect(history.body[0]).toMatchObject({ plugin_id: 'sdk6-history', version: '1.0.0', sdk_version: 6 });
      expect(history.body[0]).not.toHaveProperty('server_bundle');
      expect(history.body[0]).not.toHaveProperty('client_bundle');

      // Откат использует сохранённые в БД бандлы: даже если старая директория удалена, сеть не нужна.
      const rollback = await admin.api('/api/plugins/sdk6-history/rollback', 'POST', { version: '1.0.0' });
      expect(rollback.status).toBe(200);
      expect((await admin.api('/api/p/sdk6-history/ping')).body).toEqual({ version: '1.0.0' });
      expect(db.prepare('SELECT version FROM installed_plugins WHERE id = ?').get('sdk6-history')).toEqual({ version: '1.0.0' });

      for (const minor of [2, 3, 4, 5, 6, 7]) {
        catalogVersion = `${minor}.0.0`;
        expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
        expect((await admin.api('/api/plugins/sdk6-history/install', 'POST')).status).toBe(200);
      }
      const capped = await admin.api('/api/plugins/sdk6-history/history');
      expect(capped.body).toHaveLength(5);
      expect(capped.body.map((row: { version: string }) => row.version)).toEqual(['6.0.0', '5.0.0', '4.0.0', '3.0.0', '2.0.0']);
      expect((await admin.api('/api/plugins/sdk6-history/rollback', 'POST', { version: '1.0.0' })).status).toBe(404);
    } finally {
      if (previous === undefined) delete process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
      else process.env.VELAFALL_OFFICIAL_PLUGINS_URL = previous;
      await remote.close();
    }
  });
});
