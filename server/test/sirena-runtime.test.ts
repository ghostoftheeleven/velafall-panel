import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, initDatabase } from '../src/db/index.js';
import { sirenaFile } from '../src/services/sirena-store.js';
import { OFFICIAL_CATALOG, type PluginCatalogDocument } from '../src/plugins/official-catalog.js';
import { pluginsDir, PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { createAdminApi, type TestEnv } from './helpers/api.js';
import { insertServer } from './helpers/db.js';
import { startTestServer } from './test-app.js';

// The runtime and VPN extensions ship independently. Check the current
// bundle against the panel's own SHA-256 pins in CI and sibling checkouts.
// Standalone checkouts also exercise the older, SHA-512 pinned npm snapshot.
const checkout = process.env.OFFICIAL_CATALOG_FILE
  ? path.dirname(process.env.OFFICIAL_CATALOG_FILE)
  : fileURLToPath(new URL('../../../dementia-plugins/', import.meta.url));
const current = !!process.env.OFFICIAL_CATALOG_FILE || fs.existsSync(path.join(checkout,'plugins/sirena/server.mjs'));
const root = current ? checkout : fileURLToPath(new URL('../node_modules/@velafall/plugin-extensions/', import.meta.url));
const catalog: PluginCatalogDocument = current ? OFFICIAL_CATALOG : JSON.parse(fs.readFileSync(path.join(root,'catalog.json'),'utf8'));
const plugin = catalog.plugins.find(p => p.id === 'sirena')!;
const version = plugin.version;
const source = path.join(root, 'plugins/sirena');
let env: TestEnv;
const load = () => PluginRuntime.loadPlugin('sirena', version, plugin.runtime!, {
  permissions: plugin.permissions, sdk_version: plugin.sdk_version,
});

beforeAll(async () => {
  initDatabase();
  env = await startTestServer();
  db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES ('sirena','official',?,?)")
    .run(version, JSON.stringify(plugin));
  const dir = path.join(pluginsDir, 'sirena', version);
  fs.mkdirSync(dir, {recursive:true});
  for (const name of ['server.mjs', 'client.mjs']) fs.copyFileSync(path.join(source, name), path.join(dir, name));
  await load();
});
afterAll(async () => {
  await PluginRuntime.unloadPlugin('sirena');
  await env.close();
});

it('установленный бандл использует собственный WAL, сохраняет правила и ограничивает API по ролям', async () => {
  const {api} = createAdminApi(env, 'sirena-runtime');
  const menu = PluginRuntime.getPluginMenu('sirena');
  expect(menu.map(m => m.id)).toContain('entities');
  if (current) {
    expect(menu.filter(item => !item.parent).map(item => item.id)).toEqual(['overview', 'alerts', 'events', 'manage']);
    expect(menu).toContainEqual(expect.objectContaining({id:'fail2ban',parent:'manage',guestAllowed:false}));
    expect(menu).toContainEqual(expect.objectContaining({id:'entities',parent:'events',guestAllowed:false}));
    expect(menu).toContainEqual(expect.objectContaining({id:'security',parent:'overview',guestAllowed:false}));
  }
  const call = (route: string, body?: unknown, headers?: Record<string,string>) =>
    api('/api/p/sirena/' + route, body === undefined ? 'GET' : 'POST', body, headers);
  const state = await call('sources');
  expect(state.status).toBe(200);
  if (current) expect((await call('fail2ban')).status).toBe(200);
  expect(state.body.storage.database).toBe('dedicated');
  expect(fs.existsSync(sirenaFile)).toBe(true);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name GLOB 'plg_sirena_*'").get()).toBeUndefined();
  const text = JSON.stringify({ts:new Date().toISOString(),event_type:'demo',category:'exec',username:'demo',
    title:'Проверка',cmdline:'private input',raw_log:'private input',summary:'private input'});
  expect((await call('sources/import',{name:'demo',format:'jsonl',text})).body.inserted).toBe(1);
  const rule={name:'Тестовое правило',steps:[{event_type:'demo'}],threshold:1};
  expect((await call('detection',{rule})).body.rule.version).toBe(1);
  await PluginRuntime.unloadPlugin('sirena');
  await load();
  expect((await call('detection')).body.rules[0].name).toBe(rule.name);
  const replay = await call('detection/replay',{origin:'import',rule,from:new Date(Date.now()-60000).toISOString(),to:new Date().toISOString()});
  expect(replay.status, JSON.stringify(replay.body)).toBe(200);
  expect(replay.body.matches).toHaveLength(1);
  const overview=await call('overview');
  expect(overview.status,JSON.stringify(overview.body)).toBe(200);
  expect((await call('alerts')).body.alerts).toHaveLength(0);
  expect((await api('/api/auth/operator','PUT',{enabled:true,username:'ops_sirena',password:'OperatorPassword123!',
    current_password:'TestPassword123!'})).status).toBe(200);
  const login=await api('/api/auth/login','POST',{username:'ops_sirena',password:'OperatorPassword123!'});
  expect(login.body.user.role).toBe('operator');
  const auth={Authorization:'Bearer '+login.body.token};
  if (current) expect((await call('fail2ban',undefined,auth)).status).toBe(403);
  for (const path of ['sources','detection','packages/tool']) expect((await call(path,undefined,auth)).status).toBe(403);
  expect((await call('sources/import',{name:'blocked',format:'jsonl',text},auth)).status).toBe(403);
  const search=await call('hunt',{q:'user=demo',origin:'import'},auth);
  expect(search.status).toBe(200);
  expect(search.body.total).toBe(1);
  expect(JSON.stringify(search.body)).not.toContain('private input');
  expect((await call('hunt',{q:'user=demo',origin:'import'})).body.events[0].cmdline).toBe('private input');
});

it('изменения доступа VPN оставляют в журнале автора, ноду и номер клиента без имени и секретов', async () => {
  const {api} = createAdminApi(env, 'sirena-audit');
  const server = insertServer({status:'uninstalled'});
  const name = 'sensitive-client-alias';
  const created = await api(`/api/servers/${server}/clients`, 'POST', {name});
  expect(created.status,JSON.stringify(created.body)).toBe(201);
  const key = created.body.id;
  for (const enabled of [false,false,true]) {
    expect((await api(`/api/clients/${key}`, 'PUT', {enabled})).status).toBe(200);
  }
  expect((await api(`/api/clients/${key}`, 'DELETE')).status).toBe(200);
  const rows = db.prepare(`SELECT type, audit_actor, audit_service, entity_kind, entity_id, message FROM events
    WHERE type LIKE 'vpn.client.%' ORDER BY id`).all();
  expect(rows.map(r => r.type)).toEqual(['vpn.client.created','vpn.client.disabled','vpn.client.enabled','vpn.client.deleted']);
  for (const row of rows) {
    expect(row).toMatchObject({audit_actor:'admin:sirena-audit',audit_service:'client#'+key,entity_kind:'server',entity_id:String(server)});
  }
  expect(JSON.stringify(rows)).not.toContain(name);
  expect(JSON.stringify(rows)).not.toContain(created.body.client_public_key);
});

it('закрывает БД только после последней записи HTTP, фоновой задачи и проверки здоровья, даже если выгрузка уже вернулась', async () => {
  const fixtureVersion = '2.0.0-lifecycle';
  const dir = path.join(pluginsDir, 'sirena', fixtureVersion);
  fs.mkdirSync(dir, {recursive:true});
  const bundle = `
    export function register(ctx) {
      const fixture = globalThis[Symbol.for('sirena.lifecycle')];
      ctx.db.exec('CREATE TABLE plg_sirena_lifecycle(kind TEXT)');
      fixture.read = () => ctx.db.prepare('SELECT kind FROM plg_sirena_lifecycle').all().map(r => r.kind);
      const hold = async kind => {
        fixture.started.add(kind);
        await fixture[kind];
        ctx.transaction(() => ctx.db.prepare('INSERT INTO plg_sirena_lifecycle VALUES(?)').run(kind));
        fixture.written.add(kind);
      };
      ctx.scheduleInterval(() => hold('poll'), 10);
      ctx.health.register(async () => {
        await hold('health');
        return {status:'ok'};
      });
      ctx.router.get('/waiting', ctx.asyncHandler(async (req, res) => {
        await hold('http');
        res.json({ok:true});
      }));
    }`;
  fs.writeFileSync(path.join(dir, 'server.mjs'), bundle);
  const {api} = createAdminApi(env, 'sirena-lifecycle');
  let finishPoll!: () => void, finishRequest!: () => void, finishHealth!: () => void;
  const fixture = {
    started: new Set<string>(), written: new Set<string>(), read: (): string[] => [],
    poll: new Promise<void>(resolve => { finishPoll = resolve; }),
    health: new Promise<void>(resolve => { finishHealth = resolve; }),
    http: new Promise<void>(resolve => { finishRequest = resolve; }),
  };
  const key = Symbol.for('sirena.lifecycle');
  Reflect.set(globalThis, key, fixture);
  let request: ReturnType<typeof api> | undefined;
  try {
    await PluginRuntime.loadPlugin('sirena', fixtureVersion, {
      ...plugin.runtime!, server_sha256: createHash('sha256').update(bundle).digest('hex'),
    }, { permissions: [...plugin.permissions!, 'health:register'], sdk_version: 6 });
    request = api('/api/p/sirena/waiting', 'GET');
    const result = await PluginRuntime.checkPluginHealth('sirena', 25);
    expect(result.status).toBe('bad');
    await expect.poll(() => fixture.started.size).toBe(3);
    await PluginRuntime.unloadPlugin('sirena');
    expect(fixture.read()).toEqual([]);
    finishPoll();
    await expect.poll(() => fixture.written.has('poll')).toBe(true);
    expect(fixture.read()).toEqual(['poll']);
    finishRequest();
    expect((await request).status).toBe(200);
    expect(fixture.written.has('http')).toBe(true);
    expect(fixture.read()).toEqual(['poll', 'http']);
    finishHealth();
    await expect.poll(() => fixture.written.has('health')).toBe(true);
    expect(() => fixture.read()).toThrow(/closed|not open/i);
  } finally {
    finishPoll();
    finishRequest();
    finishHealth();
    await request;
    await PluginRuntime.unloadPlugin('sirena');
    Reflect.deleteProperty(globalThis, key);
    await load();
  }
});
