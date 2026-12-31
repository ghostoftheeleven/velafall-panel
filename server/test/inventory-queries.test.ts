import '../src/features/network.js';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { agentServices } from '../src/services/agent-management.js';
import { pluginWorkers } from '../src/services/agent-tasks.js';
import { getUsedPortsForServer } from '../src/services/plugin-runtime.service.js';
import { PluginService } from '../src/services/plugin.service.js';
import { UptimeService } from '../src/services/uptime.service.js';
import { getServer, insertServer } from './helpers/db.js';

const plugins = ['privatebin', 'librespeed'];
const servers: number[] = [];

beforeAll(() => {
  initDatabase();
  db.exec("INSERT INTO hosts (id, name, hostname) VALUES (1, 'a', 'a'), (2, 'b', 'b')");
  for (const id of plugins) {
    const manifest = { id, version: '1.0.5', kind: 'docker-service', docker: { ports: [{ host: 9090 }] } };
    db.prepare("INSERT INTO installed_plugins (id, repo_id, version, manifest_json) VALUES (?, 'official', ?, ?)")
      .run(id, manifest.version, JSON.stringify(manifest));
  }
  for (let i = 0; i < 9; i++) {
    const server = insertServer();
    servers.push(server);
    db.prepare('UPDATE servers SET host_id = ? WHERE id = ?').run(i < 8 ? 1 : 2, server);
    for (const [index, id] of plugins.entries()) {
      db.prepare(`INSERT INTO server_plugin_instances (server_id, plugin_id, container_name, published_port)
        VALUES (?, ?, ?, ?)`).run(server, id, `${id}-${server}`, 8100 + index);
    }
  }
  db.prepare("UPDATE server_plugin_instances SET status='error', published_port=NULL WHERE server_id=? AND plugin_id='privatebin'").run(servers[1]);
});

afterEach(() => { vi.restoreAllMocks(); });

it('читает контейнеры одного агента одним запросом, сохраняя фильтр ноды и неудачных установок', () => {
  const spy = vi.spyOn(db, 'prepare');
  const all = agentServices(1);
  expect(all).toHaveLength(15);
  expect(all.some(item => item.serverId === servers[8])).toBe(false);
  expect(spy.mock.calls.filter(([sql]) => sql.includes('server_plugin_instances'))).toHaveLength(1);
  expect(agentServices(1, servers[1])).toMatchObject([{ pluginId: 'librespeed', serverId: servers[1] }]);
  expect(agentServices(1, servers[8])).toEqual([]);
  expect(agentServices(2)).toHaveLength(2);
});

it('получает порты из закреплённых манифестов вместе с экземплярами', () => {
  const server = getServer(servers[0]);
  const spy = vi.spyOn(db, 'prepare');
  const ports = getUsedPortsForServer(server).map(row => row.port);
  expect(ports).toEqual(expect.arrayContaining([8100, 8101]));
  expect(ports).not.toContain(9090);
  expect(spy.mock.calls.filter(([sql]) => /installed_plugins|server_plugin_instances/.test(sql))).toHaveLength(1);
});

it('использует уже прочитанные манифесты для проверки клиентских бандлов', () => {
  const spy = vi.spyOn(db, 'prepare');
  const items = PluginService.getCatalog().filter(item => plugins.includes(item.id));
  expect(items).toHaveLength(2);
  expect(items.every(item => item.installed && !item.has_client_bundle)).toBe(true);
  expect(spy.mock.calls.filter(([sql]) => sql.includes('installed_plugins'))).toHaveLength(1);
});

it('не читает манифест повторно для каждого Docker-плагина в карточке ноды', () => {
  const spy = vi.spyOn(db, 'prepare');
  const rows = PluginService.listServerPlugins(servers[0]);
  expect(rows.map(item => item.plugin_id).sort()).toEqual([...plugins].sort());
  expect(rows.map(item => item.published_port).sort()).toEqual([8100, 8101]);
  expect(spy.mock.calls.filter(([sql]) => sql.includes('installed_plugins'))).toHaveLength(1);
});

it('читает привязки и манифесты всех исполнителей один раз, отдельно для каждого хоста', () => {
  const add = db.prepare("INSERT INTO agent_service_bindings (plugin_id, server_id, host_id) VALUES ('privatebin', ?, ?)");
  add.run(servers[0], 1);
  add.run(servers[8], 2);
  const spy = vi.spyOn(db, 'prepare');
  const first = pluginWorkers(1);
  expect(first.map(item => item.pluginId).sort()).toEqual([...plugins].sort());
  expect(first.find(item => item.pluginId === 'privatebin')!.servers.filter(server => server.enabled))
    .toMatchObject([{ id: servers[0] }]);
  expect(spy.mock.calls.filter(([sql]) => sql.includes('installed_plugins'))).toHaveLength(1);
  expect(spy.mock.calls.filter(([sql]) => sql.includes('agent_service_bindings')).length).toBeLessThanOrEqual(2);
  expect(pluginWorkers(2).find(item => item.pluginId === 'privatebin')!.servers)
    .toMatchObject([{ id: servers[8], enabled: true }]);
});

it('не материализует пустой манифест старой установки при запросе логов отсутствующего экземпляра', async () => {
  const id = insertServer();
  const read = () => db.prepare("SELECT manifest_json FROM installed_plugins WHERE id='privatebin'").get()!.manifest_json;
  const write = db.prepare("UPDATE installed_plugins SET manifest_json=? WHERE id='privatebin'");
  const saved = read();
  try {
    write.run('{}');
    await expect(PluginService.logsOnServer(id, 'privatebin')).rejects.toThrow('Плагин не установлен на этой ноде');
    expect(read()).toBe('{}');
  } finally {
    write.run(saved);
    db.prepare('DELETE FROM servers WHERE id=?').run(id);
  }
});

it('собирает каталог, источники и список активных плагинов из одного снимка', () => {
  const spy = vi.spyOn(db, 'prepare');
  const { catalog, repos, installed_ids } = PluginService.getCatalogOverview();
  expect(catalog.filter(item => item.enabled).map(item => item.id).sort()).toEqual([...plugins].sort());
  expect(repos[0].plugin_count).toBe(catalog.length);
  expect(installed_ids.sort()).toEqual([...plugins].sort());
  for (const table of ['plugin_repos', 'installed_plugins']) {
    expect(spy.mock.calls.filter(([sql]) => sql.includes(table))).toHaveLength(1);
  }
});

it('не рассчитывает историю скрытых мониторов для публичной страницы', () => {
  UptimeService.saveSettings({ status_page_enabled: true });
  for (const enabled of [true, false, false]) {
    UptimeService.create({ name: 'Сервис', type: 'tcp', target: '192.0.2.1', port: 443, enabled });
  }
  const spy = vi.spyOn(db, 'prepare');
  expect(UptimeService.getPublicStatus()?.monitors).toHaveLength(1);
  expect(spy.mock.calls.filter(([sql]) => sql.includes('AVG('))).toHaveLength(1);
});
