import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { OFFICIAL_CATALOG } from '../src/plugins/official-catalog.js';
import { PluginRuntime, pluginsDir } from '../src/services/plugin-runtime.service.js';
import { SshService } from '../src/services/ssh.service.js';
import { startTestServer } from './test-app.js';
import { createAdminApi } from './helpers/api.js';

const source = process.env.OFFICIAL_CATALOG_FILE;

// The server CI job supplies the official checkout. Verify both halves against the
// panel snapshot before loading any code. This suite never deploys software.
it.skipIf(!source)('все модули каталога работают вместе на машине без профиля', async () => {
  initDatabase();
  const env = await startTestServer();
  const ssh = vi.spyOn(SshService,'executeCommand').mockRejectedValue(new Error('Обзор не должен запускать SSH'));
  try {
    const { api } = createAdminApi(env, 'inventory_admin');
    const created = await api('/api/servers', 'POST', { name:'Test', host:'case.example.org', ssh_password:'test-only' });
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect(created.body.protocol).toBeNull();
    db.prepare("UPDATE servers SET rustdesk_public_key='test' WHERE id=?").run(id);
    for (const plugin of OFFICIAL_CATALOG.plugins) {
      const { runtime, version, sdk_version, permissions } = plugin;
      const directory = join(pluginsDir, plugin.id, version);
      mkdirSync(directory, { recursive:true });
      for (const part of ['server','client'] as const) {
        if (!runtime?.[`${part}_url`]) continue;
        const file = part + '.mjs';
        if (runtime.module) {
          const module = readFileSync(join(dirname(source!), 'shared/modules', runtime.module.id, file));
          const digest = createHash('sha256').update(module).digest('hex');
          expect(digest).toBe(runtime.module[`${part}_sha256`]);
          db.prepare('INSERT OR IGNORE INTO plugin_module_cache VALUES(?,?)').run(digest, module);
        }
        const data = readFileSync(join(dirname(source!), 'plugins', plugin.id, file));
        expect(createHash('sha256').update(data).digest('hex'), plugin.id + '/' + file).toBe(runtime[`${part}_sha256`]);
        writeFileSync(join(directory,file),data);
      }
      db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES(?,'official',?,?)")
        .run(plugin.id, version, JSON.stringify(plugin));
      if (!runtime?.server_url) continue;
      await PluginRuntime.loadPlugin(plugin.id,version,runtime,{ sdk_version,permissions });
      expect(PluginRuntime.hasLoadedServer(plugin.id),plugin.id).toBe(true);
    }
    db.prepare(`INSERT INTO server_plugin_instances(server_id,plugin_id,status,published_port,container_name)
      VALUES(?,'privatebin','running',18088,'test')`).run(id);
    db.prepare("INSERT INTO plugin_caddy_instances(server_id,installed_at) VALUES(?,datetime('now'))").run(id);
    const caddy = (await api('/api/p/caddy-manager/servers')).body.servers[0];
    expect(caddy.detected_services).toMatchObject([{ id:'privatebin', upstream:'http://127.0.0.1:18088' }]);
    const list = async () => (await api('/api/overview')).body.services.filter((item: {server_id:number}) => item.server_id === id);
    const all = await list();
    expect((await api('/api/overview/services/' + id)).body).toEqual(all);
    expect(all).toHaveLength(3);
    expect(all).toContainEqual(expect.objectContaining({plugin_id:'rustdesk',status:'unknown',source:'runtime'}));
    expect(all).toContainEqual(expect.objectContaining({plugin_id:'caddy-manager',name:'Caddy',source:'badge'}));
    expect((await api('/api/plugins/rustdesk/health')).body.details.unknown).toBe(1);
    expect((await api('/api/servers/' + id, 'DELETE')).status).toBe(200);
    expect(await list()).toEqual([]);
    expect(ssh).not.toHaveBeenCalled();
  } finally {
    await PluginRuntime.shutdown();
    ssh.mockRestore();
    await env.close();
  }
}, 30_000);
