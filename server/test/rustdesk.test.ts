import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { PluginRuntime, getUsedPortsForServer, pluginsDir } from '../src/services/plugin-runtime.service.js';
import { createAdminApi } from './helpers/api.js';
import { insertServer } from './helpers/db.js';
import { startTestServer } from './test-app.js';

let env: Awaited<ReturnType<typeof startTestServer>>;
let admin: ReturnType<typeof createAdminApi>;

const PLUGIN_ID = 'rustdesk';
const VERSION = '2.0.0';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Тестовый внешний модуль повторяет контракт RustDesk-плагина: резервирует порты,
 * сообщает бейдж и блокировку удаления, очищает ноду при teardown. Сам RustDesk —
 * уже не код ядра, поэтому здесь проверяется только универсальный SDK.
 */
async function installHookedRuntimePlugin(): Promise<void> {
  const serverCode = `export function register(ctx) {
  const rows = () => ctx.db.prepare('SELECT id, name FROM servers WHERE rustdesk_public_key IS NOT NULL').all();
  ctx.registerReservedPorts((server) => server.rustdesk_public_key ? [21115, 21116, 21117] : []);
  ctx.registerUninstallBlocker(() => rows().map((row) => ({ serverId: row.id, name: row.name })));
  ctx.registerNodeBadges((server) => server.rustdesk_public_key ? ['RustDesk Server'] : []);
  ctx.registerNodeTeardown(async (server) => {
    globalThis.__rustdeskHookTest = globalThis.__rustdeskHookTest || { teardowns: [] };
    globalThis.__rustdeskHookTest.teardowns.push(server.id);
    ctx.db.prepare('UPDATE servers SET rustdesk_public_key = NULL WHERE id = ?').run(server.id);
  });
  ctx.router.get('/used/:id', (req, res) => {
    const server = ctx.db.prepare('SELECT * FROM server_records WHERE id = ?').get(Number(req.params.id));
    res.json({ used: server ? [...ctx.getUsedPorts(server)] : [] });
  });
}\n`;
  const hash = sha256(serverCode);
  const dir = path.join(pluginsDir, PLUGIN_ID, VERSION);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.mjs'), serverCode, { mode: 0o600 });

  const runtime = { server_url: 'https://example.com/server.mjs', server_sha256: hash };
  db.prepare(`
    INSERT OR REPLACE INTO installed_plugins (id, repo_id, version, enabled, manifest_json)
    VALUES (?, 'official', ?, 1, ?)
  `).run(PLUGIN_ID, VERSION, JSON.stringify({
    id: PLUGIN_ID,
    name: 'RustDesk Server',
    short_description: 'test',
    description: 'test',
    author: 'Dementia Team',
    category: 'service',
    version: VERSION,
    kind: 'runtime',
    runtime,
    changelog: [],
  }));
  await PluginRuntime.loadPlugin(PLUGIN_ID, VERSION, runtime);
}

beforeAll(async () => {
  initDatabase();
  env = await startTestServer();
  admin = createAdminApi(env, 'rustdesk-runtime');
  await installHookedRuntimePlugin();
});

afterAll(async () => {
  await PluginRuntime.removeBundles(PLUGIN_ID).catch(() => {});
  db.prepare('DELETE FROM installed_plugins WHERE id = ?').run(PLUGIN_ID);
  delete (globalThis as { __rustdeskHookTest?: unknown }).__rustdeskHookTest;
  await env.close();
});

describe('RustDesk как внешний runtime-плагин: универсальные хуки Plugin SDK', () => {
  it('резервирует порты, исключает их из ctx.getUsedPorts самого плагина, отдаёт бейдж, блокирует удаление и вызывает teardown ноды', async () => {
    const serverId = insertServer({ name: 'rd-runtime-node', status: 'uninstalled' });
    db.prepare('UPDATE servers SET rustdesk_public_key = ? WHERE id = ?').run('test-public-key', serverId);
    const row = db.prepare('SELECT * FROM server_records WHERE id = ?').get(serverId) as any;

    expect(PluginRuntime.getReservedPorts(row)).toEqual([21115, 21116, 21117]);
    // Для самого RustDesk его порты не считаются чужим конфликтом
    const used = await admin.api(`/api/p/rustdesk/used/${serverId}`);
    expect(used.status).toBe(200);
    expect(used.body.used).toContain(22);
    expect(used.body.used).not.toContain(21115);
    expect(used.body.used).not.toContain(21116);
    expect(used.body.used).not.toContain(21117);
    // Для остального ядра зарезервированные порты видны консервативно как TCP и UDP
    expect(PluginRuntime.getReservedPorts(row, 'another-plugin')).toEqual([21115, 21116, 21117]);
    const coreUsed = getUsedPortsForServer(row, 'another-plugin');
    expect(coreUsed).toEqual(expect.arrayContaining([
      { port: 21115, protocol: 'tcp', owner: 'runtime-плагин' },
      { port: 21115, protocol: 'udp', owner: 'runtime-плагин' },
    ]));

    const serialized = await admin.api(`/api/servers/${serverId}`);
    expect(serialized.status).toBe(200);
    expect(serialized.body.plugin_badges).toContain('RustDesk Server');

    const blocked = await admin.api('/api/plugins/rustdesk', 'DELETE');
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toContain('rd-runtime-node');

    const deleted = await admin.api(`/api/servers/${serverId}?teardown=1`, 'DELETE');
    expect(deleted.status).toBe(200);
    const hookState = (globalThis as { __rustdeskHookTest?: { teardowns: number[] } }).__rustdeskHookTest;
    expect(hookState?.teardowns).toContain(serverId);
    expect(db.prepare('SELECT id FROM servers WHERE id = ?').get(serverId)).toBeUndefined();

    // После teardown ноды блокировщик пуст — внешний плагин можно удалить из панели
    const uninstalled = await admin.api('/api/plugins/rustdesk', 'DELETE');
    expect(uninstalled.status).toBe(200);
    expect(PluginRuntime.hasLoadedServer(PLUGIN_ID)).toBe(false);
  });
});
