import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

const root = fileURLToPath(new URL('../build/core/', import.meta.url));
for (const part of ['client', 'server']) {
  for (const dir of ['src/extensions', 'dist/extensions', 'node_modules/@velafall/plugin-extensions']) {
    assert.equal(existsSync(join(root, part, dir)), false, part + '/' + dir);
  }
}
const temp = mkdtempSync(join(tmpdir(), 'velafall-core-'));
process.env.VELAFALL_DATA_DIR = temp;
await import('../build/core/server/dist/features/official.js');
const { initDatabase, db } = await import('../build/core/server/dist/db/index.js');
const { AuthService } = await import('../build/core/server/dist/services/auth.service.js');
const { createPanelApp } = await import('../build/core/server/dist/app.js');
initDatabase();
const password = randomUUID();
AuthService.resetAdmin('core_test', password);
const token = AuthService.login('core_test', password).token;
const server = createPanelApp(join(root, 'client/dist'), () => false).listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const request = async (path, method = 'GET', body, status = 200) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path + ' returned ' + response.status);
    return response.headers.get('content-type')?.includes('json') ? response.json() : response.text();
  };
  assert.match(await request('/'), /id="root"/);
  assert.equal((await request('/api/health')).status, 'ok');
  assert.equal((await request('/api/servers')).length, 0);
  assert.equal((await request('/api/overview')).services.length, 0);
  assert.deepEqual(await request('/api/settings'), {public_url:''});
  const schema = await request('/api/settings/openapi.json');
  assert(!Object.keys(schema.paths).some(path=>path.startsWith('/api/subscribers')));
  assert.doesNotMatch(await request('/api/metrics'), /velafall_subscribers/);
  const catalog = await request('/api/plugins');
  assert.deepEqual(catalog.installed_ids, []);
  assert.equal(catalog.module, undefined);
  assert.equal(db.prepare('SELECT count(*) AS n FROM plugin_module_cache').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM plugin_module_legacy').get().n, 0);
  const machine = await request('/api/servers', 'POST',
    { name: 'core', host: 'core.example.org', ssh_password: randomUUID() }, 201);
  assert.equal(machine.protocol, null);
  assert.equal(machine.has_ssh_password, true);
  assert.equal(machine.ssh_password, undefined);
  const row = db.prepare('SELECT * FROM servers WHERE id=?').get(machine.id);
  for (const key of ['protocol','server_private_key','server_public_key','preshared_key','deployed_port','container_name','agent_plugin_id','awg_port','reality_sni']) {
    assert(!Object.hasOwn(row,key),key);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM vpn_profiles').get().n, 0);
  await request('/api/servers', 'POST',{name:'No provider',host:'test.invalid',protocol:'awg',ssh_password:randomUUID()},409);
  const path = '/api/servers/' + machine.id;
  await request(path, 'PUT', {awg_port: 51000}, 409);
  assert.equal((await request(path, 'PUT', { name: 'renamed' })).name, 'renamed');
  assert.deepEqual((await request(path + '/tags', 'PUT', { tags: ['core'] })).tags, ['core']);
  assert.deepEqual((await request(path + '/metrics')).points, []);
  await request('/api/subscribers', 'GET', undefined, 404);
  await request(path, 'DELETE');
  assert.equal((await request('/api/servers')).length, 0);
  console.log('Core OK · UI, авторизация, серверы, теги, метрики, сводка, пустой реестр.');
} finally {
  server.close();
  await once(server, 'close');
  db.close();
  rmSync(temp, { recursive: true, force: true });
}
