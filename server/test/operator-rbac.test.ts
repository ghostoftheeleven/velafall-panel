import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { createAdminApi, type TestEnv } from './helpers/api.js';
import { startTestServer } from './test-app.js';

describe('Роль доступа «Оператор» (RBAC)', () => {
  let env: TestEnv;
  let admin: ReturnType<typeof createAdminApi>;

  beforeAll(async () => {
    initDatabase();
    env = await startTestServer();
    admin = createAdminApi(env, 'rbacadmin', 'AdminSecret123!');
  });

  afterAll(async () => {
    await env.close();
  });

  it('включает оператора, разрешает управление подписчиками и блокирует админские разделы', async () => {
    const save = await admin.api('/api/auth/operator', 'PUT', {
      enabled: true,
      username: 'ops_user',
      password: 'OperatorPassword123!',
      current_password: 'AdminSecret123!',
    });
    expect(save.status).toBe(200);
    expect(save.body).toEqual({ enabled: true, username: 'ops_user', has_password: true });

    const loginRes = await env.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops_user', password: 'OperatorPassword123!' }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json();
    expect(loginBody.user).toEqual({ id: 0, username: 'ops_user', role: 'operator' });
    const opToken: string = loginBody.token;

    const opApi = (path: string, method = 'GET', body?: unknown) =>
      env.request(path, {
        method,
        headers: { Authorization: `Bearer ${opToken}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });

    // Разрешено: чтение серверов, создание/управление подписчиками, выход
    expect((await opApi('/api/auth/me')).status).toBe(200);
    const srvCreate = await admin.api('/api/servers', 'POST', {
      name: 'OpsCheckNode',
      host: '203.0.113.55',
      ssh_user: 'root',
      ssh_password: 'secret-ssh-password',
    });
    expect(srvCreate.status).toBe(201);
    const serverId = srvCreate.body.id;
    db.prepare('UPDATE vpn_nodes SET stub_token = ?, host_key = ? WHERE id = ?').run('super-secret-stub-token', 'SHA256:fakehostkey', serverId);

    // stub_token не должен отдаваться ни администратору, ни оператору
    const adminServers = await admin.api('/api/servers');
    expect(adminServers.status).toBe(200);
    const adminNode = adminServers.body.find((s: any) => s.id === serverId);
    expect(adminNode.stub_token).toBeUndefined();

    // Оператору скрываются служебные поля SSH/хоста и stub_token на /api/servers
    const opServersRes = await opApi('/api/servers');
    expect(opServersRes.status).toBe(200);
    const opServers = await opServersRes.json();
    const opNode = opServers.find((s: any) => s.id === serverId);
    expect(opNode.stub_token).toBeUndefined();
    expect(opNode.ssh_user).toBeUndefined();
    expect(opNode.ssh_port).toBeUndefined();
    expect(opNode.host_key).toBeUndefined();

    // На /api/subscribers оператору по-прежнему доступен token подписки
    const subRes = await opApi('/api/subscribers', 'POST', { name: 'OpsSubscriber' });
    expect(subRes.status).toBe(201);
    const subBody = await subRes.json();
    expect(typeof subBody.token).toBe('string');
    expect(subBody.token.length).toBeGreaterThan(10);

    // Оператор не видит события входа/учётной записи (auth.*)
    const opEventsRes = await opApi('/api/events');
    expect(opEventsRes.status).toBe(200);
    const opEvents = await opEventsRes.json();
    expect((opEvents.events || []).some((e: any) => String(e.type || '').startsWith('auth.'))).toBe(false);

    // Оператору скрываются URL сторонних репозиториев плагинов
    db.prepare("INSERT INTO plugin_repos (id, name, url) VALUES ('ext-test', 'Ext', 'https://token@example.com/catalog.json')").run();
    const opPluginsRes = await opApi('/api/plugins');
    expect(opPluginsRes.status).toBe(200);
    const opPlugins = await opPluginsRes.json();
    expect(opPlugins.repos.every((r: any) => r.url === null)).toBe(true);

    // В списке активных сессий роль оператора отображается как operator, а не admin
    const sessionsRes = await admin.api('/api/auth/sessions');
    expect(sessionsRes.status).toBe(200);
    expect(sessionsRes.body.sessions.some((s: any) => s.role === 'operator')).toBe(true);

    // Запрещено: создание/удаление серверов, бэкапы, API-ключи, установка плагинов, настройки оператора
    expect((await opApi('/api/servers', 'POST', { name: 'Bad', host: '1.2.3.4' })).status).toBe(403);
    expect((await opApi('/api/backups/settings')).status).toBe(403);
    expect((await opApi('/api/api-keys')).status).toBe(403);
    expect((await opApi('/api/plugins/privatebin/install', 'POST')).status).toBe(403);
    expect((await opApi('/api/auth/operator')).status).toBe(403);

    // Отключение оператора мгновенно завершает его сессию (401)
    const disable = await admin.api('/api/auth/operator', 'PUT', {
      enabled: false,
      username: 'ops_user',
      current_password: 'AdminSecret123!',
    });
    expect(disable.status).toBe(200);
    expect((await opApi('/api/auth/me')).status).toBe(401);
  });
});
