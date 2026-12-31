import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { db, getSetting, initDatabase } from '../src/db/index.js';
import { PluginService, validateCatalog } from '../src/services/plugin.service.js';
import { replaceDockerService } from '../src/services/plugin-docker-ssh.js';
import { getUsedPortsForServer, PluginRuntime, pluginsDir } from '../src/services/plugin-runtime.service.js';
import { OFFICIAL_CATALOG } from '../src/plugins/official-catalog.js';
import { ProvisionService } from '../src/services/provision.service.js';
import { AuthService } from '../src/services/auth.service.js';
import { createAdminApi } from './helpers/api.js';
import { getServer, insertServer } from './helpers/db.js';
import { stubSsh, type SshResult } from './helpers/ssh-stub.js';
import { startTestServer } from './test-app.js';
import { decryptSecret } from '../src/services/secrets.service.js';

let env: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof createAdminApi>;

beforeAll(async () => {
  initDatabase();
  env = await startTestServer();
  admin = createAdminApi(env, 'plugins');
});

afterAll(async () => {
  await env.close();
});

afterEach(() => {
  vi.restoreAllMocks();
  db.prepare('DELETE FROM server_plugin_instances').run();
  db.prepare('DELETE FROM installed_plugins').run();
  db.prepare('DELETE FROM plugin_repos WHERE builtin = 0').run();
  db.prepare("UPDATE plugin_repos SET cached_catalog = NULL, last_error = NULL WHERE id = 'official'").run();
});

async function startCatalogServer(getBody: () => unknown) {
  const srv = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(getBody()));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/catalog.json`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

describe('Система плагинов и сторонние репозитории', () => {
  const catalogFile = process.env.OFFICIAL_CATALOG_FILE ??
    fileURLToPath(new URL('../../../dementia-plugins/catalog.json', import.meta.url));
  it.skipIf(!process.env.OFFICIAL_CATALOG_FILE && !fs.existsSync(catalogFile))('снимок совпадает с официальным каталогом', () => {
    expect(OFFICIAL_CATALOG).toEqual(JSON.parse(fs.readFileSync(catalogFile, 'utf8')));
  });

  it('отдаёт официальный каталог без builtin-плагинов, устанавливает и отключает docker-service', async () => {
    const initial = await admin.api('/api/plugins');
    expect(initial.status).toBe(200);
    expect(initial.body.installed_ids).toEqual([]);
    expect(initial.body.repos).toEqual([
      expect.objectContaining({ id: 'official', builtin: true }),
    ]);
    expect(initial.body.catalog.map((p: { id: string }) => p.id)).toContain('amneziawg');
    expect(initial.body.catalog.map((p: { id: string }) => p.id)).toContain('vless-reality');
    expect(initial.body.catalog.map((p: { id: string }) => p.id)).toContain('rustdesk');
    expect(initial.body.catalog.some((p: { kind: string }) => p.kind === 'builtin')).toBe(false);
    expect(initial.body.catalog.find((p: { id: string }) => p.id === 'amneziawg')).toMatchObject({
      kind: 'runtime',
      version: '2.8.1',
      min_panel_version: '0.3.67',
      runtime: { module:{ abi:1,id:'vpn' }, worker:{ abi:1 } },
      sdk_version: 5,
      provides: ['vpn', 'subscribers', 'subscription', 'bridges', 'partners'],
    });
    expect(initial.body.catalog.find((p: { id: string }) => p.id === 'vless-reality')).toMatchObject({
      kind: 'runtime',
      version: '2.7.1',
      min_panel_version: '0.3.67',
      runtime: { module:{ abi:1,id:'vpn' }, worker:{ abi:1 } },
      sdk_version: 5,
      provides: ['vpn', 'subscribers', 'subscription', 'bridges', 'partners'],
    });

    const install = vi.spyOn(PluginRuntime, 'installBundles').mockImplementation(async (_id, _version, _runtime, persist) => persist?.());
    const inst = await admin.api('/api/plugins/privatebin/install', 'POST');
    expect(install.mock.calls[0]?.[2]?.client_url).toMatch(/privatebin\/client\.mjs$/);
    expect(inst.status).toBe(200);
    expect(inst.body.installed).toBe(true);
    expect(inst.body.changelog.length).toBeGreaterThan(0);

    const afterInst = await admin.api('/api/plugins');
    expect(afterInst.body.installed_ids).toContain('privatebin');

    const del = await admin.api('/api/plugins/privatebin', 'DELETE');
    expect(del.status).toBe(200);
    const afterDel = await admin.api('/api/plugins');
    expect(afterDel.body.installed_ids).not.toContain('privatebin');
  });

  it('стартовый официальный каталог проходит строгую валидацию и содержит бандлы у всех runtime-плагинов', () => {
    const validated = validateCatalog(OFFICIAL_CATALOG, true);
    expect(validated.plugins.length).toBeGreaterThan(0);
    for (const plugin of validated.plugins.filter((p) => p.kind === 'runtime')) {
      expect(plugin.sdk_version, plugin.id).toBe(plugin.id === 'rustdesk' ? 6 : 5);
      expect(Array.isArray(plugin.permissions), plugin.id).toBe(true);
      expect(plugin.runtime?.server_url, plugin.id).toBeTruthy();
      expect(plugin.runtime?.client_url, plugin.id).toBeTruthy();
      expect(plugin.runtime?.server_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(plugin.runtime?.client_sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(validated.plugins.find((p) => p.id === 'midnight-protocol')).toMatchObject({ kind: 'runtime', version: '2.6.3', sdk_version: 5 });
    expect(validated.plugins.find((p) => p.id === 'caddy-manager')).toMatchObject({ kind: 'runtime', version: '1.5.0', sdk_version: 5 });
    expect(validated.plugins.find((p) => p.id === 'sirena')).toMatchObject({ kind: 'runtime', version: '2.2.1', min_panel_version: '0.3.61', sdk_version: 5, permissions: expect.arrayContaining(['db', 'telegram']) });
  });

  it('операции install/uninstall одного плагина сериализуются per-plugin mutex', async () => {
    const manifest = {
      id: 'mutex-runtime',
      name: 'Mutex Runtime',
      short_description: 'test',
      description: 'test',
      author: 'Dementia Team',
      category: 'utility',
      version: '1.0.0',
      kind: 'runtime',
      runtime: {
        server_url: 'https://example.com/server.mjs',
        server_sha256: '0'.repeat(64),
      },
      changelog: [],
    };
    db.prepare(`
      INSERT INTO plugin_repos (id, name, url, description, builtin, cached_catalog, created_at)
      VALUES ('repo-mutex', 'Mutex Repo', 'https://example.com/catalog.json', '', 0, ?, datetime('now'))
    `).run(JSON.stringify({ schema_version: 1, name: 'Mutex Repo', description: '', plugins: [manifest] }));

    let active = 0;
    let maxActive = 0;
    const track = async (_id?: unknown, _version?: unknown, _runtime?: unknown, onCommit?: () => void) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      onCommit?.();
      active -= 1;
    };
    vi.spyOn(PluginRuntime, 'installBundles').mockImplementation(track);

    await Promise.all([
      PluginService.installPlugin('mutex-runtime'),
      PluginService.installPlugin('mutex-runtime'),
    ]);
    expect(maxActive).toBe(1);

    // install и uninstall тоже используют один ключ очереди, а не только два одинаковых install.
    active = 0;
    maxActive = 0;
    vi.spyOn(PluginRuntime, 'hasLoadedServer').mockReturnValue(true);
    vi.spyOn(PluginRuntime, 'removeBundles').mockImplementation(track);
    await Promise.all([
      PluginService.installPlugin('mutex-runtime'),
      PluginService.uninstallPlugin('mutex-runtime'),
    ]);
    expect(maxActive).toBe(1);
  });

  it('подключает сторонний репозиторий, обновляет индекс, видит новую версию и запускает Docker-плагин на ноде', async () => {
    let version = '1.0.0';
    const remote = await startCatalogServer(() => ({
      schema_version: 1,
      name: 'Community Plugins',
      description: 'Сторонний каталог для теста',
      plugins: [
        {
          id: 'community.echo',
          name: 'Echo Service',
          short_description: 'Тестовый HTTP-сервис',
          description: 'Подробное описание тестового сервиса',
          author: 'Tester',
          category: 'utility',
          version,
          kind: 'docker-service',
          docker: {
            image: 'hashicorp/http-echo:latest',
            ports: [{ host: 9091, container: 5678, protocol: 'tcp' }],
            env: { ECHO_TOKEN: '{{secret:16}}' },
            output: [{ label: 'URL', value: 'http://{{host}}:{{port}}' }],
          },
          changelog: [
            { version, date: '2026-12-01', changes: [`Релиз ${version}`] },
          ],
        },
      ],
    }));

    try {
      const added = await admin.api('/api/plugins/repos', 'POST', { url: remote.url });
      expect(added.status).toBe(201);
      expect(added.body.name).toBe('Community Plugins');
      expect(added.body.plugin_count).toBe(1);

      const installed = await admin.api('/api/plugins/community.echo/install', 'POST');
      expect(installed.status).toBe(200);
      expect(installed.body.installed_version).toBe('1.0.0');

      // Вышла новая версия в стороннем репозитории
      version = '1.1.0';
      const synced = await admin.api(`/api/plugins/repos/${added.body.id}/sync`, 'POST');
      expect(synced.status).toBe(200);
      const detail = await admin.api('/api/plugins/community.echo');
      expect(detail.body.update_available).toBe(true);
      expect(detail.body.version).toBe('1.1.0');

      // Запуск Docker-плагина на ноде по SSH
      const srv = await admin.api('/api/servers', 'POST', {
        name: 'plugin-node',
        host: '198.51.100.55',
        ssh_password: 'plugin-password',
      });
      expect(srv.status).toBe(201);

      const ssh = stubSsh(({ command }) => {
        if (command.includes('docker inspect')) return { stdout: 'running\n' };
        return { stdout: 'container-id\n' };
      });

      const runRes = await admin.api(`/api/servers/${srv.body.id}/plugins/community.echo`, 'POST');
      expect(runRes.status).toBe(200);
      expect(runRes.body.status).toBe('running');
      expect(runRes.body.outputs).toEqual([{ label: 'URL', value: 'http://198.51.100.55:9091' }]);
      expect(ssh.calls[0].command).toContain('hashicorp/http-echo:latest');

      const checkRes = await admin.api(`/api/servers/${srv.body.id}/plugins/community.echo/check`, 'POST');
      expect(checkRes.status).toBe(200);
      expect(checkRes.body.status).toBe('running');

      const rmRes = await admin.api(`/api/servers/${srv.body.id}/plugins/community.echo`, 'DELETE');
      expect(rmRes.status).toBe(200);

      // Удаление официального репозитория запрещено, стороннего — разрешено
      expect((await admin.api('/api/plugins/repos/official', 'DELETE')).status).toBe(400);
      expect((await admin.api(`/api/plugins/repos/${added.body.id}`, 'DELETE')).status).toBe(200);
    } finally {
      await remote.close();
    }
  });

  it('отклоняет сторонний каталог с builtin-плагином или некорректным Docker-образом', () => {
    expect(() =>
      validateCatalog({
        schema_version: 1,
        name: 'Bad',
        description: '',
        plugins: [
          {
            id: 'evil.builtin',
            name: 'Evil',
            short_description: 'test',
            description: 'test',
            category: 'vpn',
            version: '1.0.0',
            kind: 'builtin',
            changelog: [],
          },
        ],
      }),
    ).toThrow(/встроенный плагин/);

    expect(() =>
      validateCatalog({
        schema_version: 1,
        name: 'Bad runtime',
        description: '',
        plugins: [
          {
            id: 'evil.runtime',
            name: 'Evil Runtime',
            short_description: 'test',
            description: 'test',
            category: 'utility',
            version: '1.0.0',
            kind: 'runtime',
            runtime: {
              server_url: 'https://example.com/server.mjs',
              server_sha256: '0'.repeat(64),
            },
            changelog: [],
          },
        ],
      }),
    ).toThrow(/runtime-плагин/);
  });

  it('разрешает provides официальному runtime-плагину', () => {
    const catalog = validateCatalog({
      schema_version: 1,
      name: 'Official runtime with provides',
      description: '',
      plugins: [
        {
          id: 'official.runtime-vpn',
          name: 'Runtime VPN',
          short_description: 'test',
          description: 'test',
          category: 'vpn',
          version: '1.0.0',
          kind: 'runtime',
          provides: ['vpn', 'subscribers', 'subscription'],
          runtime: {
            server_url: 'http://127.0.0.1/server.mjs',
            server_sha256: '0'.repeat(64),
          },
          changelog: [],
        },
      ],
    }, true);
    expect(catalog.plugins[0].provides).toEqual(['vpn', 'subscribers', 'subscription']);
  });

  it('официальный runtime-плагин обязан иметь server_url или client_url', () => {
    expect(() =>
      validateCatalog({
        schema_version: 1,
        name: 'Broken official',
        description: '',
        plugins: [
          {
            id: 'broken-runtime',
            name: 'Broken Runtime',
            short_description: 'test',
            description: 'test',
            category: 'utility',
            version: '1.0.0',
            kind: 'runtime',
            changelog: [],
          },
        ],
      }, true),
    ).toThrow(/server_url или runtime.client_url/);
  });

  it('установка VLESS без зарегистрированного protocol provider отклоняется с 409', async () => {
    const serverId = insertServer({ name: 'vless-no-provider', status: 'uninstalled', awgPort: 443 });
    db.prepare("UPDATE vpn_nodes SET protocol = 'vless', subnet = '', container_name = 'dementia-xray', conf_path = '/opt/dementia-xray/config.json' WHERE id = ?").run(serverId);

    await expect(ProvisionService.installServer(serverId)).rejects.toMatchObject({
      status: 409,
      message: 'Установите плагин «VLESS Reality» в каталоге плагинов',
    });
  });


  it('установка AWG без зарегистрированного protocol provider отклоняется с 409 до SSH и смены статуса', async () => {
    PluginRuntime.registerTestProtocolProvider('awg', null);
    const serverId = insertServer({ name: 'awg-no-provider', status: 'uninstalled', deployedPort: null });
    const ssh = stubSsh();

    await expect(ProvisionService.installServer(serverId)).rejects.toMatchObject({
      status: 409,
      message: 'Установите плагин «AmneziaWG» в каталоге плагинов',
    });
    expect(ssh.calls).toHaveLength(0);
    expect(db.prepare('SELECT status FROM server_records WHERE id = ?').get(serverId)).toEqual({ status: 'uninstalled' });
  });

  it('синхронизирует официальный каталог по постоянной ссылке из внешнего репозитория', async () => {
    const remote = await startCatalogServer(() => ({
      schema_version: 1,
      name: 'Официальный каталог Dementia (remote)',
      description: 'Загружен из публичного репозитория',
      plugins: [
        {
          id: 'amneziawg',
          name: 'AmneziaWG',
          short_description: 'Обновлённое описание из внешнего репозитория',
          description: 'Описание из GitHub',
          author: 'Dementia Team',
          category: 'vpn',
          version: '9.9.9',
          kind: 'builtin',
          changelog: [{ version: '9.9.9', date: '2026-12-02', changes: ['Обновление из внешнего репозитория'] }],
        },
      ],
    }));

    const prev = process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
    process.env.VELAFALL_OFFICIAL_PLUGINS_URL = remote.url;
    try {
      const synced = await admin.api('/api/plugins/repos/official/sync', 'POST');
      expect(synced.status).toBe(200);
      expect(synced.body.builtin).toBe(true);
      expect(synced.body.url).toBe(remote.url);
      expect(synced.body.plugin_count).toBe(1);

      const catalog = await admin.api('/api/plugins');
      const awg = catalog.body.catalog.find((p: { id: string }) => p.id === 'amneziawg');
      expect(awg.version).toBe('9.9.9');
      expect(awg.short_description).toBe('Обновлённое описание из внешнего репозитория');
    } finally {
      if (prev === undefined) delete process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
      else process.env.VELAFALL_OFFICIAL_PLUGINS_URL = prev;
      await remote.close();
    }
  });

  it('PluginRuntime: скачивает server.mjs и client.mjs с проверкой SHA-256, горячо монтирует /api/p/<id>, обновляет до v2 и выгружает', async () => {
    const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
    const serverV1 = `export function register(ctx) {
  ctx.router.get('/ping', (_req, res) => res.json({ version: '1.0.0', plugin: ctx.pluginId }));
  ctx.registerProtocolProvider('vless', { getDeployScript: () => '# demo runtime deploy' });
  ctx.registerSubscriptionFormatter('customfmt', ({ subscriberName }) => ({
    contentType: 'application/json; charset=utf-8',
    ext: 'json',
    body: JSON.stringify({ from: 'plugin-v1', subscriber: subscriberName }),
  }));
}\n`;
    const serverV2 = `export function register(ctx) {
  ctx.router.get('/ping', (_req, res) => res.json({ version: '2.0.0', plugin: ctx.pluginId }));
  ctx.registerSubscriptionFormatter('customfmt', ({ subscriberName }) => ({
    contentType: 'application/json; charset=utf-8',
    ext: 'json',
    body: JSON.stringify({ from: 'plugin-v2', subscriber: subscriberName }),
  }));
}\n`;
    const clientV1 = `export function mount(el) { el.textContent = 'runtime-v1'; }\n`;

    let version = '1.0.0';
    let currentServerCode = serverV1;
    let overrideHash: string | null = null;

    const srv = http.createServer((req, res) => {
      if (req.url === '/server.mjs') {
        res.setHeader('content-type', 'application/javascript');
        res.end(currentServerCode);
        return;
      }
      if (req.url === '/client.mjs') {
        res.setHeader('content-type', 'application/javascript');
        res.end(clientV1);
        return;
      }
      const addr = srv.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        schema_version: 1,
        name: 'Official Runtime Test',
        description: 'test',
        plugins: [
          {
            id: 'demo-runtime',
            name: 'Demo Runtime',
            short_description: 'Тестовый runtime-плагин',
            description: 'Описание',
            author: 'Dementia Team',
            category: 'utility',
            version,
            kind: 'runtime',
            runtime: {
              server_url: `${base}/server.mjs`,
              server_sha256: overrideHash ?? sha256(currentServerCode),
              client_url: `${base}/client.mjs`,
              client_sha256: sha256(clientV1),
            },
            changelog: [{ version, date: '2026-12-02', changes: ['test'] }],
          },
        ],
      }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const catalogUrl = `http://127.0.0.1:${addr.port}/catalog.json`;
    const prev = process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
    process.env.VELAFALL_OFFICIAL_PLUGINS_URL = catalogUrl;

    try {
      // 1. Синхронизация и установка v1
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      const inst1 = await admin.api('/api/plugins/demo-runtime/install', 'POST');
      expect(inst1.status).toBe(200);
      expect(inst1.body.has_client_bundle).toBe(true);
      expect(PluginRuntime.hasProtocolProvider('vless')).toBe(true);
      expect(PluginRuntime.getProtocolProvider('vless')?.getDeployScript()).toBe('# demo runtime deploy');

      // 2. Серверный маршрут /api/p/demo-runtime/ping работает сразу без перезапуска
      const ping1 = await admin.api('/api/p/demo-runtime/ping');
      expect(ping1.status).toBe(200);
      expect(ping1.body).toEqual({ version: '1.0.0', plugin: 'demo-runtime' });

      // 2b. Зарегистрированный плагином формат подписки работает на /sub/:token?format=customfmt
      const subRes = await admin.api('/api/subscribers', 'POST', { name: 'RuntimeSub', server_ids: [] });
      expect(subRes.status).toBe(201);
      const customSub1 = await env.request(`/sub/${subRes.body.token}?format=customfmt`);
      expect(customSub1.status).toBe(200);
      expect(await customSub1.json()).toEqual({ from: 'plugin-v1', subscriber: 'RuntimeSub' });

      // 3. Клиентский бандл отдаётся с того же origin
      const clientResp = await env.request('/plugin-assets/demo-runtime/client.mjs');
      expect(clientResp.status).toBe(200);
      expect(await clientResp.text()).toContain('runtime-v1');

      // 4. Подмена SHA-256 отклоняется с 502
      overrideHash = '0'.repeat(64);
      version = '1.5.0';
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      const badInst = await admin.api('/api/plugins/demo-runtime/install', 'POST');
      expect(badInst.status).toBe(502);

      // 5. Горячее обновление до v2.0.0
      overrideHash = null;
      version = '2.0.0';
      currentServerCode = serverV2;
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      expect((await admin.api('/api/plugins/demo-runtime/install', 'POST')).status).toBe(200);
      const ping2 = await admin.api('/api/p/demo-runtime/ping');
      expect(ping2.status).toBe(200);
      expect(ping2.body).toEqual({ version: '2.0.0', plugin: 'demo-runtime' });
      expect(PluginRuntime.hasProtocolProvider('vless')).toBe(false);

      const customSub2 = await env.request(`/sub/${subRes.body.token}?format=customfmt`);
      expect(customSub2.status).toBe(200);
      expect(await customSub2.json()).toEqual({ from: 'plugin-v2', subscriber: 'RuntimeSub' });

      // 6. Выгрузка при удалении
      expect((await admin.api('/api/plugins/demo-runtime', 'DELETE')).status).toBe(200);
      expect((await admin.api('/api/p/demo-runtime/ping')).status).toBe(404);
      expect((await env.request('/plugin-assets/demo-runtime/client.mjs')).status).toBe(404);
    } finally {
      if (prev === undefined) delete process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
      else process.env.VELAFALL_OFFICIAL_PLUGINS_URL = prev;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});


function dockerCatalog(plugin: Record<string, unknown>) {
  return {
    schema_version: 1,
    name: 'Community Plugins',
    description: 'Сторонний каталог для теста',
    plugins: [plugin],
  };
}

function echoPlugin(docker: Record<string, unknown>, version = '1.0.0') {
  return {
    id: 'community.echo',
    name: 'Echo Service',
    short_description: 'Тестовый HTTP-сервис',
    description: 'Подробное описание тестового сервиса',
    author: 'Tester',
    category: 'utility',
    version,
    kind: 'docker-service',
    docker,
    changelog: [{ version, date: '2026-12-01', changes: ['Релиз'] }],
  };
}

async function createNode(name: string, host: string): Promise<number> {
  const srv = await admin.api('/api/servers', 'POST', { name, host, ssh_password: 'plugin-password' });
  expect(srv.status).toBe(201);
  return srv.body.id as number;
}

describe('Закреплённый манифест и целостность скриптов docker-service', () => {
  it('после обновления репозитория установка на ноду использует Docker-образ установленной версии, а не новый из каталога', async () => {
    let image = 'hashicorp/http-echo:1.0.0';
    let version = '1.0.0';
    const remote = await startCatalogServer(() => dockerCatalog(echoPlugin({
      image,
      ports: [{ host: 9091, container: 5678, protocol: 'tcp' }],
      env: { ECHO_TOKEN: '{{secret:16}}' },
    }, version)));

    try {
      const added = await admin.api('/api/plugins/repos', 'POST', { url: remote.url });
      expect(added.status).toBe(201);
      expect((await admin.api('/api/plugins/community.echo/install', 'POST')).status).toBe(200);

      // В репозитории вышла новая версия с другим образом — установленный манифест меняться не должен
      image = 'hashicorp/http-echo:2.0.0';
      version = '1.1.0';
      expect((await admin.api(`/api/plugins/repos/${added.body.id}/sync`, 'POST')).status).toBe(200);

      const nodeId = await createNode('pin-node', '198.51.100.77');
      const ssh = stubSsh(() => ({ stdout: 'ok\n' }));
      const runRes = await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST');
      expect(runRes.status).toBe(200);
      const commands = ssh.calls.map((c) => c.command).join('\n');
      expect(commands).toContain('hashicorp/http-echo:1.0.0');
      expect(commands).not.toContain('hashicorp/http-echo:2.0.0');
    } finally {
      await remote.close();
    }
  });

  it('script_url без script_sha256 и без встроенной копии запрещает установку (400)', async () => {
    const scriptSrv = http.createServer((_req, res) => res.end('print("hello")\n'));
    await new Promise<void>((resolve) => scriptSrv.listen(0, '127.0.0.1', resolve));
    const scriptPort = (scriptSrv.address() as { port: number }).port;

    const remote = await startCatalogServer(() => dockerCatalog(echoPlugin({
      image: 'python:3.12-alpine',
      ports: [{ host: 9092, container: 8090, protocol: 'tcp' }],
      script_url: `http://127.0.0.1:${scriptPort}/app.py`,
    })));

    try {
      expect((await admin.api('/api/plugins/repos', 'POST', { url: remote.url })).status).toBe(201);
      expect((await admin.api('/api/plugins/community.echo/install', 'POST')).status).toBe(200);

      const nodeId = await createNode('noscriptsha-node', '198.51.100.78');
      stubSsh(() => ({ stdout: 'ok\n' }));
      const runRes = await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST');
      expect(runRes.status).toBe(400);
      expect(runRes.body.error).toContain('script_sha256');
    } finally {
      await remote.close();
      await new Promise<void>((resolve) => scriptSrv.close(() => resolve()));
    }
  });

  it('несовпадение SHA-256 скрипта — 502 без отката на встроенную копию', async () => {
    const scriptSrv = http.createServer((_req, res) => res.end('print("hello")\n'));
    await new Promise<void>((resolve) => scriptSrv.listen(0, '127.0.0.1', resolve));
    const scriptPort = (scriptSrv.address() as { port: number }).port;

    const remote = await startCatalogServer(() => dockerCatalog(echoPlugin({
      image: 'python:3.12-alpine',
      ports: [{ host: 9093, container: 8090, protocol: 'tcp' }],
      script_url: `http://127.0.0.1:${scriptPort}/app.py`,
      script_sha256: '0'.repeat(64),
    })));

    try {
      expect((await admin.api('/api/plugins/repos', 'POST', { url: remote.url })).status).toBe(201);
      expect((await admin.api('/api/plugins/community.echo/install', 'POST')).status).toBe(200);

      const nodeId = await createNode('shamismatch-node', '198.51.100.79');
      const ssh = stubSsh(() => ({ stdout: 'ok\n' }));
      const runRes = await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST');
      expect(runRes.status).toBe(502);
      expect(runRes.body.error).toContain('SHA-256');
      // До SSH дело не дошло: подменённый скрипт на ноду не загружается
      expect(ssh.calls.length).toBe(0);
    } finally {
      await remote.close();
      await new Promise<void>((resolve) => scriptSrv.close(() => resolve()));
    }
  });

  it('отклоняет http-репозиторий вне loopback', async () => {
    const res = await admin.api('/api/plugins/repos', 'POST', { url: 'http://plugins.example.com/catalog.json' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('https');
  });

  it('отклоняет потоковый каталог больше 2 МБ без Content-Length', async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(64 * 1024, 97);
      let sent = 0;
      const writeMore = () => {
        while (sent < 3 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', writeMore);
            return;
          }
        }
        res.end();
      };
      writeMore();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;

    try {
      const res = await admin.api('/api/plugins/repos', 'POST', { url: `http://127.0.0.1:${port}/catalog.json` });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('слишком большой');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('не следует 302-редиректу при загрузке каталога (SSRF через redirect отклоняется)', async () => {
    let followed = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/internal-metadata') {
        followed++;
        res.end('secret');
        return;
      }
      res.writeHead(302, { location: '/internal-metadata' });
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;

    try {
      const res = await admin.api('/api/plugins/repos', 'POST', { url: `http://127.0.0.1:${port}/catalog.json` });
      expect(res.status).toBe(502);
      expect(res.body.error).toContain('Не удалось загрузить каталог');
      expect(followed).toBe(0);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('не следует 302-редиректу при загрузке docker.script_url', async () => {
    let followed = 0;
    const scriptSrv = http.createServer((req, res) => {
      if (req.url === '/internal-metadata') {
        followed++;
        res.end('print("secret")\n');
        return;
      }
      res.writeHead(302, { location: '/internal-metadata' });
      res.end();
    });
    await new Promise<void>((resolve) => scriptSrv.listen(0, '127.0.0.1', resolve));
    const scriptPort = (scriptSrv.address() as { port: number }).port;

    const remote = await startCatalogServer(() => dockerCatalog(echoPlugin({
      image: 'python:3.12-alpine',
      ports: [{ host: 9094, container: 8090, protocol: 'tcp' }],
      script_url: `http://127.0.0.1:${scriptPort}/app.py`,
      script_sha256: '0'.repeat(64),
    })));

    try {
      expect((await admin.api('/api/plugins/repos', 'POST', { url: remote.url })).status).toBe(201);
      expect((await admin.api('/api/plugins/community.echo/install', 'POST')).status).toBe(200);
      const nodeId = await createNode('script-redirect-node', '198.51.100.85');
      const ssh = stubSsh(() => ({ stdout: 'ok\n' }));
      const runRes = await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST');
      expect(runRes.status).toBe(502);
      expect(runRes.body.error).toContain('Не удалось загрузить скрипт плагина');
      expect(followed).toBe(0);
      expect(ssh.calls.length).toBe(0);
    } finally {
      await remote.close();
      await new Promise<void>((resolve) => scriptSrv.close(() => resolve()));
    }
  });

  it('не следует 302-редиректу при загрузке runtime-бандла', async () => {
    let followed = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/server.mjs') {
        res.writeHead(302, { location: '/internal-metadata' });
        res.end();
        return;
      }
      if (req.url === '/internal-metadata') {
        followed++;
        res.end('export function register() {}\n');
        return;
      }
      const addr = srv.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        schema_version: 1,
        name: 'Official Runtime Redirect Test',
        description: 'test',
        plugins: [{
          id: 'redirect-runtime',
          name: 'Redirect Runtime',
          short_description: 'test',
          description: 'test',
          author: 'Dementia Team',
          category: 'utility',
          version: '1.0.0',
          kind: 'runtime',
          runtime: {
            server_url: `${base}/server.mjs`,
            server_sha256: '0'.repeat(64),
          },
          changelog: [],
        }],
      }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const prev = process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
    process.env.VELAFALL_OFFICIAL_PLUGINS_URL = `http://127.0.0.1:${addr.port}/catalog.json`;

    try {
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      const inst = await admin.api('/api/plugins/redirect-runtime/install', 'POST');
      expect(inst.status).toBe(502);
      expect(inst.body.error).toContain('Не удалось скачать redirect-runtime/server.mjs');
      expect(followed).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
      else process.env.VELAFALL_OFFICIAL_PLUGINS_URL = prev;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('Защита отключения плагинов и конфликты портов', () => {
  const POSIX = process.platform !== 'win32';
  it.skipIf(!POSIX).each(['delete', 'missing', 'running', 'exited', 'rollback-error', 'not-running', 'success', 'foreign', 'script'])(
    'выполняет SSH-команды на подменном Docker: %s [только Linux/macOS: нужен POSIX shell]', async mode => {
      vi.spyOn(PluginRuntime, 'installBundles').mockImplementation(async (_id, _version, _runtime, persist) => persist?.());
      expect((await admin.api('/api/plugins/privatebin/install', 'POST')).status).toBe(200);
      const id = insertServer();
      const url = `/api/servers/${id}/plugins/privatebin`;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-ssh-'));
      const name = 'dementia-plg-privatebin';
      const state = () => fs.readFileSync(path.join(dir, name), 'utf8');
      fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh
set -eu
case "$1" in
  ps)
    if [ "$MODE" = down ]; then exit 1; fi
    if [ -f "$NAME" ]; then cat "$NAME"; fi ;;
  rename)
    src=$2
    if [ "$src" = old ]; then src=$(grep -l '^old ' "$NAME"*); fi
    [ ! -e "$3" ] && mv "$src" "$3" ;;
  stop|start)
    file=$(grep -l '^old ' "$NAME"*)
    if [ "$1" = start ]; then
      [ "$MODE" != rollback-error ] || exit 1
      sed 's/ exited / running /' "$file" >tmp
    else sed 's/ running / exited /' "$file" >tmp; fi
    mv tmp "$file" ;;
  rm)
    [ "$MODE" != delete ] || exit 1
    for arg in "$@"; do last=$arg; done
    case "$last" in old|new) rm "$(grep -l "^$last " "$NAME"*)";; *) rm -f "$last";; esac ;;
  run)
    [ ! -e "$NAME" ] || exit 1
    for arg in "$@"; do case "$arg" in dementia.operation=*) op=\${arg#*=};; esac; done
    echo "new exited 1 privatebin \${op:-none}" > "$NAME"
    case "$MODE" in running|exited|rollback-error|script) exit 1;; not-running) exit 0;; esac
    sed 's/ exited / running /' "$NAME" >tmp && mv tmp "$NAME" ;;
  *) exit 2 ;;
esac`, { mode: 0o700 });
      let scenario = 'success';
      // Пока оболочка выполняет откат, Node.js должен обслуживать и клиент, и тестовый HTTP-сервер.
      const execute = (command: string, input?: string) => new Promise<SshResult>((resolve, reject) => {
        const child = execFile('/bin/sh', ['-c', command], {
          cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin`, MODE: scenario, NAME: name }, encoding: 'utf8',
        }, (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') return reject(error);
          resolve({ code: Number(error?.code ?? 0), stdout, stderr });
        });
        child.stdin?.end(input);
      });
      stubSsh(({ command, input }) => execute(command, input));
      try {
        const apply = (port: number) => admin.api(url, 'POST', { inputs: { HOST_PORT: port } });
        expect((await apply(18100)).status).toBe(200);
        const old = `old ${mode === 'exited' ? 'exited' : 'running'} 1 ${mode === 'foreign' ? 'other' : 'privatebin'} none\n`;
        fs.writeFileSync(path.join(dir, name), old);
        const ports = () => getUsedPortsForServer(getServer(id)).map(p => p.port);
        scenario = mode;
        if (mode === 'script') {
          const file = path.join(dir, 'app.py');
          fs.writeFileSync(file, 'previous script');
          const command = replaceDockerService('', name, 'privatebin', ['docker run -d', '--name', name, 'image'], dir);
          expect((await execute(command, 'new script')).code).toBe(1);
          expect(fs.readFileSync(file, 'utf8')).toBe('previous script');
          expect(state()).toBe(old);
          scenario = 'success';
          expect((await execute(command, 'new script')).code).toBe(0);
          expect(fs.readFileSync(file, 'utf8')).toBe('new script');
          expect(fs.readdirSync(dir).sort()).toEqual(['app.py', name, 'docker']);
          return;
        }
        if (mode === 'delete' || mode === 'missing') {
          if (mode === 'delete') {
            for (scenario of ['down', 'delete']) {
              expect((await admin.api(url, 'DELETE')).status).toBe(502);
              expect(state()).toBe(old);
              expect(ports()).toContain(18100);
              expect((await admin.api('/api/plugins/privatebin', 'DELETE')).status).toBe(409);
            }
          } else fs.unlinkSync(path.join(dir, name));
          scenario = 'success';
          expect((await admin.api(url, 'DELETE')).status).toBe(200);
          expect(ports()).not.toContain(18100);
          expect(fs.existsSync(path.join(dir, name))).toBe(false);
          return;
        }
        const result = await apply(18101);
        if (mode === 'success') {
          expect(result.status).toBe(200);
          expect(state()).toMatch(/^new running /);
          expect(ports()).toContain(18101);
        } else {
          expect(result.status).toBe(502);
          if (mode === 'rollback-error') expect(result.body.error).toMatch(/восстановить/);
          else expect(state()).toBe(old);
          expect(ports()).toContain(18100);
          expect(ports()).not.toContain(18101);
        }
        expect(fs.readdirSync(dir).sort()).toEqual([name, 'docker']);
      } finally {
        db.prepare('DELETE FROM servers WHERE id=?').run(id);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

  it('не даёт отключить docker-service плагин, пока он установлен на нодах (409 с именами)', async () => {
    vi.spyOn(PluginRuntime, 'installBundles').mockImplementation(async (_id, _version, _runtime, persist) => persist?.());
    expect((await admin.api('/api/plugins/privatebin/install', 'POST')).status).toBe(200);
    const nodeId = await createNode('pb-node', '198.51.100.81');
    stubSsh(() => ({ stdout: 'ok\n' }));
    expect((await admin.api(`/api/servers/${nodeId}/plugins/privatebin`, 'POST')).status).toBe(200);

    const del = await admin.api('/api/plugins/privatebin', 'DELETE');
    expect(del.status).toBe(409);
    expect(del.body.error).toContain('Сначала удалите плагин с нод');
    expect(del.body.error).toContain('pb-node');

    // После удаления с ноды отключение разрешено
    expect((await admin.api(`/api/servers/${nodeId}/plugins/privatebin`, 'DELETE')).status).toBe(200);
    expect((await admin.api('/api/plugins/privatebin', 'DELETE')).status).toBe(200);
  });

  it('amneziawg runtime регистрирует protocol provider awg и сам блокирует удаление при развёрнутых нодах', async () => {
    const sha256 = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    const serverCode = `export function register(ctx) {
  ctx.registerProtocolProvider('awg', { getDeployScript: () => '# awg runtime deploy' });
  ctx.registerUninstallBlocker(() =>
    ctx.db.prepare("SELECT id, name FROM vpn_nodes WHERE (protocol IS NULL OR protocol = 'awg') AND status != 'uninstalled' AND remote_panel_id IS NULL ORDER BY id LIMIT 5").all()
      .map((row) => ({ serverId: row.id, name: row.name }))
  );
}
`;
    const clientCode = `export function mount(el) { el.textContent = 'awg runtime'; }
`;
    const srv = http.createServer((req, res) => {
      if (req.url === '/server.mjs') {
        res.end(serverCode);
        return;
      }
      if (req.url === '/client.mjs') {
        res.end(clientCode);
        return;
      }
      const addr = srv.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        schema_version: 1,
        name: 'Official AWG Runtime Test',
        description: 'test',
        plugins: [{
          id: 'amneziawg',
          name: 'AmneziaWG',
          short_description: 'test',
          description: 'test',
          author: 'Dementia Team',
          category: 'vpn',
          version: '2.0.0',
          kind: 'runtime',
          provides: ['vpn', 'subscribers', 'subscription', 'bridges', 'partners'],
          runtime: {
            server_url: `${base}/server.mjs`,
            server_sha256: sha256(serverCode),
            client_url: `${base}/client.mjs`,
            client_sha256: sha256(clientCode),
          },
          changelog: [{ version: '2.0.0', date: '2026-12-03', changes: ['test'] }],
        }],
      }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const prev = process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
    process.env.VELAFALL_OFFICIAL_PLUGINS_URL = `http://127.0.0.1:${addr.port}/catalog.json`;

    try {
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      expect((await admin.api('/api/plugins/amneziawg/install', 'POST')).status).toBe(200);
      expect(PluginRuntime.getProtocolProvider('awg')?.getDeployScript()).toBe('# awg runtime deploy');

      insertServer({ name: 'awg-guard-node', status: 'online' });
      const del = await admin.api('/api/plugins/amneziawg', 'DELETE');
      expect(del.status).toBe(409);
      expect(del.body.error).toContain('Сначала удалите ноды AmneziaWG');
      expect(del.body.error).toContain('awg-guard-node');

      db.prepare("UPDATE vpn_nodes SET status = 'uninstalled' WHERE name = 'awg-guard-node'").run();
      expect((await admin.api('/api/plugins/amneziawg', 'DELETE')).status).toBe(200);
      expect(PluginRuntime.hasProtocolProvider('awg')).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
      else process.env.VELAFALL_OFFICIAL_PLUGINS_URL = prev;
      await PluginRuntime.unloadPlugin('amneziawg').catch(() => {});
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('конфликт порта плагина с SSH-портом ноды — 409', async () => {
    const remote = await startCatalogServer(() => dockerCatalog(echoPlugin({
      image: 'hashicorp/http-echo:latest',
      ports: [{ host: 22, container: 5678, protocol: 'tcp' }],
    })));

    try {
      expect((await admin.api('/api/plugins/repos', 'POST', { url: remote.url })).status).toBe(201);
      expect((await admin.api('/api/plugins/community.echo/install', 'POST')).status).toBe(200);
      const nodeId = await createNode('portconf-node', '198.51.100.82');
      stubSsh(() => ({ stdout: 'ok\n' }));
      const runRes = await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST');
      expect(runRes.status).toBe(409);
      expect(runRes.body.error).toContain('Порт 22/tcp');
    } finally {
      await remote.close();
    }
  });

  it('учитывает TCP-порт VLESS-ноды при проверке конфликтов docker-плагина', async () => {
    const remote = await startCatalogServer(() => dockerCatalog(echoPlugin({
      image: 'hashicorp/http-echo:latest',
      ports: [{ host: 443, container: 5678, protocol: 'tcp' }],
    })));

    try {
      expect((await admin.api('/api/plugins/repos', 'POST', { url: remote.url })).status).toBe(201);
      expect((await admin.api('/api/plugins/community.echo/install', 'POST')).status).toBe(200);
      const nodeId = await createNode('vless-port-node', '198.51.100.84');
      db.prepare("INSERT INTO vpn_profiles(server_id,protocol,status,awg_port) VALUES (?,'vless','online',443)").run(nodeId);
      stubSsh(() => ({ stdout: 'ok\n' }));
      const runRes = await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST');
      expect(runRes.status).toBe(409);
      expect(runRes.body.error).toContain('Порт 443/tcp');
      expect(runRes.body.error).toContain('VLESS');
    } finally {
      await remote.close();
    }
  });

  it('секреты env не перевыпускаются при переустановке плагина на ноде', async () => {
    const remote = await startCatalogServer(() => dockerCatalog(echoPlugin({
      image: 'hashicorp/http-echo:latest',
      ports: [{ host: 9091, container: 5678, protocol: 'tcp' }],
      env: { ECHO_TOKEN: '{{secret:16}}' },
    })));

    try {
      expect((await admin.api('/api/plugins/repos', 'POST', { url: remote.url })).status).toBe(201);
      expect((await admin.api('/api/plugins/community.echo/install', 'POST')).status).toBe(200);
      const nodeId = await createNode('secret-node', '198.51.100.83');
      stubSsh(() => ({ stdout: 'ok\n' }));

      expect((await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST')).status).toBe(200);
      const first = db.prepare('SELECT config_json FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?')
        .get(nodeId, 'community.echo') as { config_json: string };
      const firstParsed = JSON.parse(first.config_json) as { env_enc: Record<string, string> };
      const firstToken = decryptSecret(firstParsed.env_enc.ECHO_TOKEN);
      expect(firstToken).toMatch(/^[0-9a-f]{16}$/);

      expect((await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST')).status).toBe(200);
      const second = db.prepare('SELECT config_json FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?')
        .get(nodeId, 'community.echo') as { config_json: string };
      const secondParsed = JSON.parse(second.config_json) as { env_enc: Record<string, string> };
      const secondToken = decryptSecret(secondParsed.env_enc.ECHO_TOKEN);
      expect(secondToken).toBe(firstToken);
    } finally {
      await remote.close();
    }
  });

  it('не даёт удалить runtime-плагин, если его серверный модуль не загрузился (fail-closed)', async () => {
    db.prepare(`
      INSERT INTO installed_plugins (id, repo_id, version, enabled, manifest_json)
      VALUES ('unloaded-runtime', 'official', '1.0.0', 1, ?)
    `).run(JSON.stringify({
      id: 'unloaded-runtime',
      name: 'Unloaded Runtime',
      short_description: 'test',
      description: 'test',
      author: 'Dementia Team',
      category: 'utility',
      version: '1.0.0',
      kind: 'runtime',
      runtime: { server_url: 'https://example.com/server.mjs', server_sha256: '0'.repeat(64) },
      changelog: [],
    }));

    const del = await admin.api('/api/plugins/unloaded-runtime', 'DELETE');
    expect(del.status).toBe(409);
    expect(del.body.error).toContain('серверный модуль не загружен');
    expect(db.prepare("SELECT id FROM installed_plugins WHERE id = 'unloaded-runtime'").get()).toBeTruthy();
  });

  it('amneziawg и vless-reality нельзя удалить при используемых нодах независимо от kind манифеста', async () => {
    const installRow = db.prepare(`
      INSERT INTO installed_plugins (id, repo_id, version, enabled, manifest_json)
      VALUES (?, 'official', '2.0.0', 1, ?)
    `);
    const runtimeManifest = (id: string) => JSON.stringify({
      id,
      name: id,
      short_description: 'test',
      description: 'test',
      author: 'Dementia Team',
      category: 'vpn',
      version: '2.0.0',
      kind: 'runtime',
      runtime: { server_url: 'https://example.com/server.mjs', server_sha256: '0'.repeat(64) },
      changelog: [],
    });

    installRow.run('amneziawg', runtimeManifest('amneziawg'));
    const awgNode = insertServer({ name: 'awg-in-use-node', status: 'online' });
    let del = await admin.api('/api/plugins/amneziawg', 'DELETE');
    expect(del.status).toBe(409);
    expect(del.body.error).toContain('Сначала удалите ноды AmneziaWG');
    expect(del.body.error).toContain('awg-in-use-node');
    db.prepare("UPDATE vpn_nodes SET status = 'uninstalled' WHERE id = ?").run(awgNode);

    installRow.run('vless-reality', runtimeManifest('vless-reality'));
    const vlessNode = insertServer({ name: 'vless-in-use-node', status: 'online' });
    db.prepare("UPDATE vpn_nodes SET protocol = 'vless' WHERE id = ?").run(vlessNode);
    del = await admin.api('/api/plugins/vless-reality', 'DELETE');
    expect(del.status).toBe(409);
    expect(del.body.error).toContain('Сначала удалите ноды VLESS');
    expect(del.body.error).toContain('vless-in-use-node');
    db.prepare("UPDATE vpn_nodes SET status = 'uninstalled' WHERE id = ?").run(vlessNode);
  });
});

describe('Восстановление runtime-бандлов из БД', () => {
  it('после потери data/plugins загружает server.mjs из plugin_bundles, даже если репозиторий отдаёт другие байты', async () => {
    const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
    const serverV1 = `export function register(ctx) {
  ctx.router.get('/ping', (_req, res) => res.json({ version: '1.0.0', plugin: ctx.pluginId }));
}\n`;
    const clientV1 = `export function mount(el) { el.textContent = 'runtime-v1'; }\n`;
    let serverCode = serverV1;

    const srv = http.createServer((req, res) => {
      if (req.url === '/server.mjs') {
        res.end(serverCode);
        return;
      }
      if (req.url === '/client.mjs') {
        res.end(clientV1);
        return;
      }
      const addr = srv.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        schema_version: 1,
        name: 'Official Runtime Test',
        description: 'test',
        plugins: [
          {
            id: 'demo-runtime',
            name: 'Demo Runtime',
            short_description: 'Тестовый runtime-плагин',
            description: 'Описание',
            author: 'Dementia Team',
            category: 'utility',
            version: '1.0.0',
            kind: 'builtin',
            runtime: {
              server_url: `${base}/server.mjs`,
              server_sha256: sha256(serverV1),
              client_url: `${base}/client.mjs`,
              client_sha256: sha256(clientV1),
            },
            changelog: [{ version: '1.0.0', date: '2026-12-02', changes: ['test'] }],
          },
        ],
      }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const prev = process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
    process.env.VELAFALL_OFFICIAL_PLUGINS_URL = `http://127.0.0.1:${addr.port}/catalog.json`;

    try {
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      expect((await admin.api('/api/plugins/demo-runtime/install', 'POST')).status).toBe(200);
      expect(PluginRuntime.hasLoadedServer('demo-runtime')).toBe(true);

      // Бандл сохранён в БД
      const row = db.prepare("SELECT version, sha256 FROM plugin_bundles WHERE plugin_id = 'demo-runtime' AND file = 'server.mjs'")
        .get() as { version: string; sha256: string } | undefined;
      expect(row?.sha256).toBe(sha256(serverV1));

      // Каталог data/plugins потерян (перенос/сбой диска), а репозиторий теперь отдаёт другое содержимое
      await PluginRuntime.unloadPlugin('demo-runtime');
      fs.rmSync(path.join(pluginsDir, 'demo-runtime'), { recursive: true, force: true });
      serverCode = 'export function register() {}\n';
      expect(PluginRuntime.hasLoadedServer('demo-runtime')).toBe(false);

      await PluginRuntime.loadAllInstalled();
      expect(PluginRuntime.hasLoadedServer('demo-runtime')).toBe(true);
      const ping = await admin.api('/api/p/demo-runtime/ping');
      expect(ping.status).toBe(200);
      expect(ping.body).toEqual({ version: '1.0.0', plugin: 'demo-runtime' });
    } finally {
      if (prev === undefined) delete process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
      else process.env.VELAFALL_OFFICIAL_PLUGINS_URL = prev;
      await PluginRuntime.unloadPlugin('demo-runtime').catch(() => {});
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('Гостевой доступ к каталогу плагинов', () => {
  it('гость читает /api/plugins, адреса репозиториев скрыты', async () => {
    const GUEST_PASS = 'GuestPass123!';
    const enable = await admin.api('/api/auth/guest', 'PUT', {
      enabled: true, username: 'guestplug', password: GUEST_PASS, current_password: 'TestPassword123!',
    });
    expect(enable.status).toBe(200);

    const login = await env.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'guestplug', password: GUEST_PASS }),
    });
    expect(login.status).toBe(200);
    const guestToken = ((await login.json()) as { token: string }).token;

    const asAdmin = await admin.api('/api/plugins');
    expect(asAdmin.body.repos[0].url).toBeTruthy();

    const res = await env.request('/api/plugins', { headers: { Authorization: `Bearer ${guestToken}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { catalog: unknown[]; repos: { url: string | null }[]; installed_ids: string[] };
    expect(body.catalog.length).toBeGreaterThan(0);
    expect(body.repos.length).toBeGreaterThan(0);
    for (const repo of body.repos) {
      expect(repo.url).toBeNull();
    }

    // Страничка одного плагина и изменения гостю по-прежнему закрыты
    expect((await env.request('/api/plugins/amneziawg', { headers: { Authorization: `Bearer ${guestToken}` } })).status).toBe(403);
    expect((await env.request('/api/plugins/amneziawg/install', {
      method: 'POST', headers: { Authorization: `Bearer ${guestToken}` },
    })).status).toBe(403);

    await admin.api('/api/auth/guest', 'PUT', { enabled: false, current_password: 'TestPassword123!' });
  });
});

describe('Plugin SDK v4: TLS/Telegram/backup hooks/menu', () => {
  it('runtime-плагин получает ctx.tls и ctx.telegram, backup hooks не ломают backup, меню попадает в каталог', async () => {
    const sha256 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
    db.prepare("DELETE FROM settings WHERE key IN ('sdk_v4_backup_second')").run();
    const serverCode = `export function register(ctx) {
  ctx.router.get('/sdk', (_req, res) => res.json({
    tls: typeof ctx.tls.issueDns01Cert === 'function'
      && typeof ctx.tls.validateCloudflareToken === 'function'
      && typeof ctx.tls.getPanelCloudflareToken === 'function'
      && typeof ctx.tls.checkCertExpiry === 'function'
      && typeof ctx.tls.deployCertToNode === 'function',
    telegram: typeof ctx.telegram.notify === 'function',
  }));
  ctx.registerBackupHook(() => { throw new Error('ожидаемая ошибка первого хука'); });
  ctx.registerBackupHook(() => { ctx.setSetting('sdk_v4_backup_second', '1'); });
  ctx.registerMenu([
    { id: 'Reports', label: '  Отчёты  ', icon: 'activity', guestAllowed: true },
    { id: 'bad id', label: 'Битый пункт' },
    { id: 'detail', label: 'Детали', parent: ' Archive ' },
    { id: 'nested', label: 'Второй уровень', parent: 'detail' },
    { id: 'loop', label: 'Цикл', parent: 'loop' },
    { id: 'missing', label: 'Без родителя', parent: 'unknown' },
    ...Array.from({ length: 9 }, (_, i) => ({ id: 'item-' + i, label: 'Раздел' })),
    { id: 'archive', label: 'Архив' },
    { id: 'overflow', label: 'Сверх лимита' },
  ]);
  ctx.registerMenu([{ id: 'more', label: 'Ещё' }, { id: 'again', label: 'Лишний пункт' }]);
}
`;

    const srv = http.createServer((req, res) => {
      if (req.url === '/server.mjs') {
        res.setHeader('content-type', 'application/javascript');
        res.end(serverCode);
        return;
      }
      const addr = srv.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        schema_version: 1,
        name: 'SDK v4 Runtime Test',
        description: 'test',
        plugins: [{
          id: 'sdk-v4-runtime',
          name: 'SDK v4 Runtime',
          short_description: 'Проверка SDK v4',
          description: 'Проверка SDK v4',
          author: 'Dementia Team',
          category: 'utility',
          version: '1.0.0',
          kind: 'runtime',
          runtime: { server_url: `${base}/server.mjs`, server_sha256: sha256(serverCode) },
          changelog: [],
        }],
      }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const prev = process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
    process.env.VELAFALL_OFFICIAL_PLUGINS_URL = `http://127.0.0.1:${addr.port}/catalog.json`;

    try {
      expect((await admin.api('/api/plugins/repos/official/sync', 'POST')).status).toBe(200);
      expect((await admin.api('/api/plugins/sdk-v4-runtime/install', 'POST')).status).toBe(200);

      const sdk = await admin.api('/api/p/sdk-v4-runtime/sdk');
      expect(sdk.status).toBe(200);
      expect(sdk.body).toEqual({ tls: true, telegram: true });

      const menu = PluginRuntime.getPluginMenu('sdk-v4-runtime');
      expect(menu).toHaveLength(16);
      expect(menu[0]).toEqual({ id: 'reports', label: 'Отчёты', icon: 'activity', guestAllowed: true });
      expect(menu[1]).toEqual({ id: 'detail', label: 'Детали', icon: '', guestAllowed: false, parent: 'archive' });
      expect(menu.filter(m => m.parent)).toEqual([menu[1]]);
      expect(menu.slice(-2).map(m => m.id)).toEqual(['archive', 'more']);
      const catalog = await admin.api('/api/plugins');
      const item = catalog.body.catalog.find((p: { id: string }) => p.id === 'sdk-v4-runtime');
      expect(item.menu).toEqual(menu);

      await expect(PluginRuntime.runBackupHooks()).resolves.toBeUndefined();
      expect(getSetting('sdk_v4_backup_second')).toBe('1');

      expect((await admin.api('/api/plugins/sdk-v4-runtime', 'DELETE')).status).toBe(200);
      expect(PluginRuntime.getPluginMenu('sdk-v4-runtime')).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.VELAFALL_OFFICIAL_PLUGINS_URL;
      else process.env.VELAFALL_OFFICIAL_PLUGINS_URL = prev;
      await PluginRuntime.unloadPlugin('sdk-v4-runtime').catch(() => {});
      db.prepare("DELETE FROM settings WHERE key IN ('sdk_v4_backup_second')").run();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('docker-service SDK v4: inputs, лимиты и lifecycle', () => {
  it('валидирует inputs, memory_limit, cpus и cap_drop в манифесте', () => {
    const valid = validateCatalog(dockerCatalog(echoPlugin({
      image: 'nginx:alpine',
      inputs: [
        { key: 'ADMIN_PASSWORD', label: 'Пароль администратора', type: 'password', required: true },
        { key: 'MAX_CONN', label: 'Максимум соединений', type: 'number', min: 1, max: 100, default: '42' },
        { key: 'PUBLIC_MODE', label: 'Публичный режим', type: 'boolean', default: 'true' },
      ],
      memory_limit: '256M',
      cpus: '0.5',
      cap_drop: ['NET_RAW', 'SYS_ADMIN'],
    })));
    expect(valid.plugins[0].docker).toMatchObject({
      memory_limit: '256m',
      cpus: '0.5',
      cap_drop: ['NET_RAW', 'SYS_ADMIN'],
    });
    expect(valid.plugins[0].docker?.inputs).toHaveLength(3);

    const invalidCases: [string, Record<string, unknown>, RegExp][] = [
      ['слишком много inputs', { inputs: Array.from({ length: 17 }, (_, i) => ({ key: `IN_${i}`, label: `Поле ${i}`, type: 'text' })) }, /до 16 полей/],
      ['не env-style key', { inputs: [{ key: 'bad-key', label: 'Поле', type: 'text' }] }, /Некорректный ключ/],
      ['min/max у text', { inputs: [{ key: 'TEXT', label: 'Поле', type: 'text', min: 1 }] }, /min\/max/],
      ['memory_limit', { memory_limit: '512mb' }, /memory_limit/],
      ['cpus вне диапазона', { cpus: '64' }, /0\.1/],
      ['cap_drop', { cap_drop: ['net_raw'] }, /capability/],
    ];
    for (const [_name, patch, re] of invalidCases) {
      expect(() => validateCatalog(dockerCatalog(echoPlugin({ image: 'nginx:alpine', ...patch })))).toThrow(re);
    }
  });

  it('подставляет inputs в env, хранит их зашифрованными, поддерживает restart/update/logs', async () => {
    const manifest = echoPlugin({
      image: 'nginx:alpine',
      ports: [{ host: 9199, container: 80, protocol: 'tcp' }],
      inputs: [
        { key: 'ADMIN_PASSWORD', label: 'Пароль администратора', type: 'password', required: true },
        { key: 'MAX_CONN', label: 'Максимум соединений', type: 'number', min: 1, max: 100, default: '42' },
        { key: 'PUBLIC_MODE', label: 'Публичный режим', type: 'boolean', default: 'true' },
      ],
      env: {
        API_AUTH: 'token-{{input.ADMIN_PASSWORD}}',
        MAX_CONN: '999',
        FEATURE_FLAG: '{{input.PUBLIC_MODE}}',
        ECHO_TOKEN: '{{secret:16}}',
      },
      memory_limit: '256m',
      cpus: '0.5',
      cap_drop: ['NET_RAW', 'SYS_ADMIN'],
    });
    db.prepare(`
      INSERT INTO plugin_repos (id, name, url, description, builtin, cached_catalog, created_at)
      VALUES ('repo-sdkv4', 'SDK v4 Repo', 'https://example.com/catalog.json', '', 0, ?, datetime('now'))
    `).run(JSON.stringify(dockerCatalog(manifest)));
    expect((await admin.api('/api/plugins/community.echo/install', 'POST')).status).toBe(200);

    const nodeId = await createNode('sdkv4-node', '198.51.100.111');
    const ssh = stubSsh(({ command }) => {
      if (command.includes('docker logs')) return { stdout: 'line1\nline2\n' };
      return { stdout: 'ok\n' };
    });

    const beforeUnknown = ssh.calls.length;
    const bad = await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST', {
      inputs: { ADMIN_PASSWORD: 's3cret', UNKNOWN: 'x' },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain('Неизвестный параметр');
    expect(ssh.calls.length).toBe(beforeUnknown);

    const installed = await admin.api(`/api/servers/${nodeId}/plugins/community.echo`, 'POST', {
      inputs: { ADMIN_PASSWORD: 's3cret', MAX_CONN: '55', PUBLIC_MODE: false },
    });
    expect(installed.status).toBe(200);
    const installCommand = ssh.calls.map((c) => c.command).join('\n');
    expect(installCommand).toContain("--memory '256m'");
    expect(installCommand).toContain("--cpus '0.5'");
    expect(installCommand).toContain("--cap-drop 'NET_RAW'");
    expect(installCommand).toContain("--cap-drop 'SYS_ADMIN'");
    expect(installCommand).toContain("-e 'API_AUTH=token-s3cret'");
    expect(installCommand).toContain("-e 'MAX_CONN=55'");
    expect(installCommand).toContain("-e 'FEATURE_FLAG=0'");

    const configRow = () => db.prepare('SELECT config_json FROM server_plugin_instances WHERE server_id = ? AND plugin_id = ?')
      .get(nodeId, 'community.echo') as { config_json: string };
    const parsed = JSON.parse(configRow().config_json) as {
      env?: unknown;
      inputs?: unknown;
      env_enc: Record<string, string>;
      inputs_enc: Record<string, string>;
    };
    expect(parsed.env).toBeUndefined();
    expect(parsed.inputs).toBeUndefined();
    expect(configRow().config_json).not.toContain('s3cret');
    expect(decryptSecret(parsed.inputs_enc.ADMIN_PASSWORD)).toBe('s3cret');
    expect(decryptSecret(parsed.inputs_enc.MAX_CONN)).toBe('55');
    expect(decryptSecret(parsed.env_enc.API_AUTH)).toBe('token-s3cret');
    const firstSecret = decryptSecret(parsed.env_enc.ECHO_TOKEN);
    expect(firstSecret).toMatch(/^[0-9a-f]{16}$/);

    const logs = await admin.api(`/api/servers/${nodeId}/plugins/community.echo/logs?tail=77`);
    expect(logs.status).toBe(200);
    expect(logs.body.logs).toBe('line1\nline2\n');
    expect(ssh.calls.some((c) => c.command.includes('docker logs --tail 77'))).toBe(true);

    const restart = await admin.api(`/api/servers/${nodeId}/plugins/community.echo/restart`, 'POST');
    expect(restart.status).toBe(200);
    expect(ssh.calls.some((c) => c.command.includes('docker restart'))).toBe(true);

    const update = await admin.api(`/api/servers/${nodeId}/plugins/community.echo/update`, 'POST');
    expect(update.status).toBe(200);
    const updateCommands = ssh.calls.map((c) => c.command).join('\n');
    expect(updateCommands).toContain('docker pull');
    expect(updateCommands).toContain("'nginx:alpine'");

    const updatedParsed = JSON.parse(configRow().config_json) as { env_enc: Record<string, string>; inputs_enc: Record<string, string> };
    expect(decryptSecret(updatedParsed.env_enc.ECHO_TOKEN)).toBe(firstSecret);
    expect(decryptSecret(updatedParsed.inputs_enc.ADMIN_PASSWORD)).toBe('s3cret');
    expect(decryptSecret(updatedParsed.env_enc.API_AUTH)).toBe('token-s3cret');
  });

  it('запрещает network_mode: host в стороннем каталоге, изолирует volumes и проверяет sdk_version/min_panel_version', async () => {
    expect(() => validateCatalog(dockerCatalog(echoPlugin({
      image: 'nginx:alpine',
      network_mode: 'host',
    })), false)).toThrow(/network_mode/);

    // Официальный каталог может использовать network_mode: host
    const officialHost = validateCatalog(dockerCatalog(echoPlugin({
      image: 'nginx:alpine',
      network_mode: 'host',
    })), true);
    expect(officialHost.plugins[0].docker?.network_mode).toBe('host');

    // Валидация sdk_version и min_panel_version сохраняет поля в манифесте
    const withCompat = validateCatalog(dockerCatalog({
      ...echoPlugin({ image: 'nginx:alpine' }),
      sdk_version: 99,
      min_panel_version: '99.0.0',
    }));
    expect(withCompat.plugins[0].sdk_version).toBe(99);
    expect(withCompat.plugins[0].min_panel_version).toBe('99.0.0');

    // Сторонний docker-service с именованным томом получает префикс плагина
    const volPlugin = echoPlugin({
      image: 'nginx:alpine',
      ports: [{ host: 9198, container: 80, protocol: 'tcp' }],
      volumes: ['privatebin_data:/srv/data'],
    });
    const volCatalog = dockerCatalog({ ...volPlugin, id: 'community.vol' });
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(volCatalog));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;
    const ssh = stubSsh(() => ({ code: 0, stdout: 'cid', stderr: '' }));
    try {
      const added = await admin.api('/api/plugins/repos', 'POST', { url: `http://127.0.0.1:${port}/catalog.json` });
      expect(added.status).toBe(201);
      expect((await admin.api('/api/plugins/community.vol/install', 'POST')).status).toBe(200);
      const nodeId = insertServer({ name: 'Vol Node', host: '198.51.100.77', status: 'online' });
      const res = await admin.api(`/api/servers/${nodeId}/plugins/community.vol`, 'POST');
      expect(res.status).toBe(200);
      const runCmd = ssh.calls.map((c) => c.command).join('\n');
      expect(runCmd).toContain('dementia-plg-community-vol-');
      expect(runCmd).toMatch(/-v 'dementia-plg-community-vol-[0-9a-f]{8}-privatebin_data:\/srv\/data'/);
      expect((await admin.api(`/api/servers/${nodeId}/plugins/community.vol`, 'DELETE')).status).toBe(200);
      expect((await admin.api('/api/plugins/community.vol', 'DELETE')).status).toBe(200);
      expect((await admin.api(`/api/plugins/repos/${added.body.id}`, 'DELETE')).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
