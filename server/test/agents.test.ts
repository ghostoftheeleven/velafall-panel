import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { Application } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { db, initDatabase, setSetting } from '../src/db/index.js';
import { AgentJobs } from '../src/services/agent-jobs.js';
import { resolveAgentTarget } from '../src/services/agent-management.js';
import { ApiKeyService } from '../src/services/api-key.service.js';
import { ensureAgentAssets } from '../src/services/agent-assets.js';
import { getServer, insertServer } from './helpers/db.js';
import { createRemotePanel, newRemote } from './helpers/remote-panel.js';
import { createInvitation, sshUpgradeInstaller } from '../src/services/agents.service.js';
import { createAdminApi, type TestEnv } from './helpers/api.js';
import { startTestServer } from './test-app.js';

const mockAgentDir = process.env.VELAFALL_DATA_DIR!;
const agentFiles = {
  script: join(mockAgentDir, 'install.sh'),
  powershell: join(mockAgentDir, 'install.ps1'),
  win64: join(mockAgentDir, 'windows-amd64.exe'),
  winArm: join(mockAgentDir, 'windows-arm64.exe'),
  amd64: join(mockAgentDir, 'linux-amd64'),
  arm64: join(mockAgentDir, 'linux-arm64'),
};
let mockAgentRelease = 'v1.6.0';

vi.mock('../src/services/agent-assets.js', () => ({
  AGENT_MIN_RELEASE: 'v1.6.0',
  isSupportedAgentRelease: (tag: unknown) => typeof tag === 'string' && /^v1\.(\d+)\.\d+$/.test(tag) && Number(tag.split('.')[1]) >= 6,
  getAgentRelease: () => mockAgentRelease,
  refreshAgentRelease: vi.fn(async () => mockAgentRelease),
  agentFilePath: (name: string) => process.env.VELAFALL_DATA_DIR! + '/' + name,
  getServingAgentFile: (name: string) => process.env.VELAFALL_DATA_DIR! + '/' + name,
  ensureAgentAssets: vi.fn(async () => ({ release: mockAgentRelease, dir: process.env.VELAFALL_DATA_DIR! })),
}));

let env: TestEnv;
let api: ReturnType<typeof createAdminApi>['api'];
const tls = { 'X-Forwarded-Proto': 'https' };
const anonymous = { ...tls, Authorization: '' };
const invite = { name: 'Франкфурт', panelUrl: 'https://panel.example.org:9443/' };

const legacySecret = randomBytes(32).toString('hex');

beforeAll(async () => {
  initDatabase(50);
  db.prepare("INSERT INTO hosts(name,hostname,secret_hash,desired_revision,interval_seconds) VALUES ('Old','old',?,3,60)")
    .run(createHash('sha256').update(legacySecret).digest('hex'));
  initDatabase();
  env = await startTestServer();
  // Тестовый HTTP-сервер имитирует TLS-терминацию только через доверенный локальный прокси.
  const app = env.server.listeners('request')[0] as Application;
  app.set('trust proxy', 'loopback');
  api = createAdminApi(env, 'admin_agents').api;
  writeFileSync(agentFiles.script, '#!/usr/bin/env bash\necho install\n');
  writeFileSync(agentFiles.powershell, '# install\n');
  writeFileSync(agentFiles.amd64, 'test amd64');
  writeFileSync(agentFiles.arm64, 'test arm64');
});

afterAll(async () => { await env.close(); });

it('обновляет схему v50 с сохранением ключа и настроек, без выдачи прав управления', async () => {
  const beat = await api('/api/agent/heartbeat', 'POST', {
    hostname: 'old', version: '1.0.0', arch: 'amd64', uptimeSeconds: 100, memoryTotalBytes: 8192,
    memoryAvailableBytes: 100, load1: 0.1, diskFreeBytes: 300, diskTotalBytes: 1000,
  }, { ...tls, Authorization: 'Bearer ' + legacySecret });
  expect(beat.body).toEqual({ ok: true, desired: { revision: 3, intervalSeconds: 60 } });
  const { id } = (await api('/api/hosts')).body.find((h: any) => h.hostname === 'old');
  expect((await api(`/api/hosts/${id}/management`, 'GET', undefined, tls)).body)
    .toEqual({ connected: false, helper: false, workers: [], plugins: [], services: [], jobs: [] });
});

it('требует сеанс администратора и TLS для приглашения и API агента', async () => {
  const { key } = ApiKeyService.create({ name: 'API', scopes: ['servers:read'] });
  expect((await api('/api/hosts', 'GET', undefined, anonymous)).status).toBe(401);
  expect((await api('/api/hosts', 'GET', undefined, { Authorization: 'Bearer ' + key })).status).toBe(403);
  expect((await api('/api/hosts/invitations', 'POST', invite)).status).toBe(403);
  expect((await api('/api/agent/enroll', 'POST', {})).status).toBe(403);
  expect((await api('/api/agent/heartbeat', 'POST', {})).status).toBe(403);
  for (const panelUrl of ['http://example.org', 'https://user@example.org', "https://x/';echo test", 'https://x?token=1']) {
    expect((await api('/api/hosts/invitations', 'POST', { ...invite, panelUrl }, tls)).status).toBe(400);
  }
  expect((await api('/api/hosts/0', 'DELETE')).status).toBe(400);
});

it('выдаёт одноразовое приглашение, проверяет привязку и принимает только метрики этого агента', async () => {
  const issued = await api('/api/hosts/invitations', 'POST', invite, tls);
  expect(issued.status).toBe(201);
  expect(issued.headers.get('cache-control')).toBe('no-store');
  const { command, token } = issued.body;
  expect(command).not.toContain(token);
  for (const [route, file] of [['install.sh', agentFiles.script], ['binaries/linux-amd64', agentFiles.amd64], ['binaries/linux-arm64', agentFiles.arm64]]) {
    const bytes = readFileSync(file);
    expect(command).toContain(createHash('sha256').update(bytes).digest('hex'));
    const res = await env.request('/api/agent/' + route, { headers: tls });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  }
  const secret = randomBytes(32).toString('hex');
  const login = { token, hostname: 'node-1', secret };
  const enroll = (data = login) => api('/api/agent/enroll', 'POST', data, anonymous);
  const enrolled = await enroll();
  expect(enrolled.status).toBe(200);
  const { id } = enrolled.body;
  expect(id).toBeGreaterThan(0);
  expect((await enroll()).body).toEqual({ id });
  expect((await enroll({ ...login, secret: 'b'.repeat(64) })).status).toBe(401);
  expect(db.prepare('SELECT token_hash FROM agent_invitations WHERE host_id=?').get(id)?.token_hash).not.toEqual(token);
  expect(db.prepare('SELECT secret_hash FROM hosts WHERE id=?').get(id)?.secret_hash).not.toEqual(secret);

  const metrics = { version: '0.1.0', arch: 'amd64', uptimeSeconds: 100, memoryTotalBytes: 8192,
    memoryAvailableBytes: 100, load1: 0.1, diskFreeBytes: 300, diskTotalBytes: 1000 };
  const beat = (changes = {}, bearer = secret) => api('/api/agent/heartbeat', 'POST',
    { ...metrics, hostname: 'node-2', secret, ...changes }, { ...tls, Authorization: 'Bearer ' + bearer });
  expect((await beat({}, 'f'.repeat(64))).status).toBe(401);
  expect((await beat({ diskFreeBytes: 9999 })).status).toBe(400);
  expect((await beat({ load1: -1 })).status).toBe(400);
  expect((await beat({ load1: null })).status).toBe(400);
  expect((await beat({ platform: 'windows', load1: null })).status).toBe(200);
  expect((await api('/api/hosts')).body.find((h: { id: number }) => h.id === id).metrics)
    .toMatchObject({ platform: 'windows', load1: null });
  expect((await api('/api/hosts/' + id + '/helper', 'POST', invite, tls)).status).toBe(409);
  expect((await beat()).body).toEqual({ ok: true, desired: { revision: 1, intervalSeconds: 20 } });
  const patch = (intervalSeconds: number) => api('/api/hosts/' + id, 'PATCH', { intervalSeconds });
  expect((await patch(0)).status).toBe(400);
  expect((await patch(60)).status).toBe(200);
  expect((await patch(60)).status).toBe(200);
  const desired = { revision: 2, intervalSeconds: 60 };
  expect((await beat({ appliedRevision: 100 })).body.desired).toEqual(desired);
  expect((await api('/api/hosts')).body.find((h: any) => h.id === id).appliedRevision).toBe(0);
  expect((await beat({ appliedRevision: 2, appliedIntervalSeconds: 10 })).body.desired).toEqual(desired);
  expect((await api('/api/hosts')).body.find((h: any) => h.id === id).appliedRevision).toBe(0);
  expect((await beat({ appliedRevision: 2, appliedIntervalSeconds: 60 })).body.desired).toEqual(desired);
  const list = (await api('/api/hosts')).body;
  expect(list.filter((h: any) => h.id === id)).toEqual([expect.objectContaining({
    online: true, kind: 'agent', name: invite.name, hostname: 'node-2', metrics,
    intervalSeconds: 60, desiredRevision: 2, appliedRevision: 2,
  })]);
  for (const field of [secret, token, 'secret_hash', 'token_hash']) expect(JSON.stringify(list)).not.toContain(field);
  db.prepare("UPDATE hosts SET last_seen='2000-01-01T00:00:00.000Z' WHERE id=?").run(id);
  expect((await api('/api/hosts')).body.find((h: any) => h.id === id).online).toBe(false);
  expect((await api('/api/hosts/' + id, 'DELETE')).status).toBe(200);
  expect((await beat()).status).toBe(401);
  expect((await enroll()).status).toBe(401);
  expect((await api('/api/hosts')).body.some((h: any) => h.id === id)).toBe(false);
});

it('отменяет приглашение, если во время загрузки начался перенос или оборвался запрос', async () => {
  const count = () => db.prepare('SELECT count(*) AS n FROM agent_invitations').get()?.n;
  const before = count();
  await expect(createInvitation(invite, () => true)).rejects.toMatchObject({ status: 409 });
  vi.mocked(ensureAgentAssets).mockImplementationOnce(async () => {
    setSetting('migration_state', 'migrated');
    return { release: mockAgentRelease, dir: mockAgentDir };
  });
  try {
    expect((await api('/api/hosts/invitations', 'POST', invite, tls)).status).toBe(423);
    expect(count()).toBe(before);
  } finally {
    setSetting('migration_state', null);
  }
});

it('связывает несколько SSH-записей с агентом только явно, без передачи управления', async () => {
  const login = async () => {
    const { token } = await createInvitation(invite);
    const res = await api('/api/agent/enroll', 'POST', {
      token, secret: randomBytes(32).toString('hex'), hostname: 'existing.example.org',
    }, anonymous);
    expect(res.status).toBe(200);
    return res.body.id;
  };
  const id = await login();
  const other = await login();
  const first = insertServer({ host: 'existing.example.org' });
  const second = insertServer({ host: 'existing.example.org', awgPort: 52999 });
  const before = [getServer(first), getServer(second)];
  const links = async () => (await api('/api/hosts')).body.find((h: any) => h.id === id).serverIds;
  const bind = (agent: number, server: number, method = 'PUT') => api('/api/hosts/' + agent + '/servers/' + server, method);
  expect(await links()).toEqual([]);
  expect((await bind(0, first)).status).toBe(400);
  expect((await bind(id, 99999)).status).toBe(404);
  try {
    const { serverId } = await createRemotePanel(newRemote(), env.baseUrl);
    expect((await bind(id, serverId)).status).toBe(409);
  } finally {
    vi.unstubAllGlobals();
  }
  expect((await bind(id, first)).status).toBe(200);
  expect((await bind(id, first)).status).toBe(200);
  expect((await bind(id, second)).status).toBe(200);
  expect((await bind(other, first)).status).toBe(409);
  expect((await bind(other, first, 'DELETE')).status).toBe(409);
  expect(await links()).toEqual([first, second]);
  expect(getServer(first)).toEqual({ ...before[0], host_id: id });
  expect((await api('/api/servers/' + first)).body).not.toHaveProperty('host_id');
  expect((await bind(id, first, 'DELETE')).status).toBe(200);
  expect(await links()).toEqual([second]);
  expect((await api('/api/hosts/' + id, 'DELETE')).status).toBe(200);
  expect((await bind(id, second)).status).toBe(404);
  expect([getServer(first), getServer(second)]).toEqual(before);
});

it('ставит только разрешённые задания по HTTPS и отменяет очередь при отзыве агента', async () => {
  const { token } = await createInvitation(invite);
  const secret = randomBytes(32).toString('hex');
  const { id } = (await api('/api/agent/enroll', 'POST', { token, hostname: 'agent', secret }, anonymous)).body;
  const path = `/api/hosts/${id}`;
  const target = { pluginId: 'fixture', container: 'fixture-main' };
  const job = { ...target, serverId: 0, action: 'status' };
  const enqueue = (changes = {}) => api(path + '/jobs', 'POST', { ...job, ...changes }, tls);
  const management = () => api(path + '/management', 'GET', undefined, tls);
  expect((await api(path + '/management', 'GET', undefined, anonymous)).status).toBe(401);
  expect((await api(path + '/helper', 'POST', invite)).status).toBe(403);
  const installer = await api(path + '/helper', 'POST', invite, tls);
  expect(installer.body.command).toContain('--management');
  expect(installer.body.command).not.toContain(token);
  expect(installer.body.command).not.toContain(secret);
  expect((await enqueue()).status).toBe(409);

  AgentJobs.init(resolveAgentTarget);
  try {
    db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES ('fixture','official','1.0.0',?)")
      .run(JSON.stringify({ id: 'fixture', version: '1.0.0', kind: 'runtime' }));
    db.prepare('UPDATE hosts SET management_enabled=1,approved_services=? WHERE id=?').run(JSON.stringify([target]), id);
    expect((await management()).body).toMatchObject({ helper: true, services: [{ ...target, serverId: 0 }], jobs: [] });
    expect((await api(path + '/jobs', 'POST', job)).status).toBe(403);
    expect((await enqueue({ action: 'exec' })).status).toBe(400);
    expect((await enqueue({ container: 'other' })).status).toBe(409);
    expect((await enqueue({ serverId: -1 })).status).toBe(409);
    const queued = await enqueue();
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ hostId: id, serverId: 0, action: 'status', state: 'queued' });
    expect((await enqueue()).status).toBe(409);
    expect((await management()).body.jobs).toEqual([queued.body]);
    db.exec("UPDATE installed_plugins SET enabled=0 WHERE id='fixture'");
    expect((await enqueue({ action: 'stop' })).status).toBe(409);
    expect((await api(path, 'DELETE')).status).toBe(200);
    expect(AgentJobs.list(id)).toMatchObject([{ id: queued.body.id, state: 'cancelled' }]);
    expect((await management()).status).toBe(404);
    expect((await enqueue()).status).toBe(404);
  } finally {
    AgentJobs.close();
    db.exec("DELETE FROM installed_plugins WHERE id='fixture'");
  }
});

it('не принимает истёкший токен и ограничивает повторные запросы', async () => {
  const { token } = (await api('/api/hosts/invitations', 'POST', invite, tls)).body;
  db.exec("UPDATE agent_invitations SET expires_at='2000-01-01T00:00:00.000Z'");
  const payload = { token, hostname: 'host', secret: 'c'.repeat(64) };
  const enroll = () => api('/api/agent/enroll', 'POST', payload, anonymous);
  expect((await enroll()).status).toBe(401);
  for (let i = 0; i < 30; i++) await enroll();
  expect((await enroll()).status).toBe(429);
});

it('добавляет ноду без SSH только с явным выбором исполнителя и не выдаёт права при ошибке', async () => {
  const id = Number(db.prepare("SELECT id FROM hosts WHERE name='Old'").get()!.id);
  const opts = {name:'Worker',host:'worker.example.org',agent_host_id:id,agent_plugin_id:'amneziawg'};
  const protocol = vi.spyOn(PluginRuntime,'agentProtocol').mockReturnValue('awg');
  const capability = vi.spyOn(AgentJobs,'supports').mockReturnValue(false);
  db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES ('amneziawg','official','2.6.0',?)")
    .run(JSON.stringify({id:'amneziawg',version:'2.6.0',kind:'runtime'}));
  try {
    expect((await api('/api/servers','POST',opts)).status).toBe(403);
    expect((await api('/api/servers','POST',opts,tls)).status).toBe(409);
    expect(db.prepare('SELECT id FROM servers WHERE host=?').get(opts.host)).toBeUndefined();
    capability.mockReturnValue(true);
    const create = await api('/api/servers','POST',opts,tls);
    expect(create.status).toBe(201);
    const node = getServer(create.body.id);
    expect(node).toMatchObject({host_id:id, agent_plugin_id:'amneziawg',ssh_password:null,ssh_key:null});
    const path = '/api/hosts/'+id+'/servers/'+node.id+'/worker';
    const data = {pluginId:'amneziawg', enabled:false};
    expect((await api(path,'PUT',data,tls)).status).toBe(409);
    db.prepare('UPDATE servers SET ssh_password=? WHERE id=?').run('password',node.id);
    expect((await api(path,'PUT',data,tls)).status).toBe(200);
    expect(getServer(node.id).agent_plugin_id).toBeNull();
    expect((await api(path,'PUT',{...data,enabled:true},tls)).status).toBe(200);
    expect(getServer(node.id).agent_plugin_id).toBe('amneziawg');
  } finally {
    db.exec("DELETE FROM installed_plugins WHERE id='amneziawg'");
    protocol.mockRestore();
    capability.mockRestore();
  }
});

it('выдаёт Windows-установщик с хешами обеих архитектур без токена', async () => {
  writeFileSync(agentFiles.win64, 'test x64');
  writeFileSync(agentFiles.winArm, 'test arm');
  await expect(createInvitation({ ...invite, platform: 'mac' })).rejects.toMatchObject({ status: 400 });
  const { command, token } = await createInvitation({ ...invite, platform: 'windows' });
  expect(command).not.toContain(token);
  expect(command).toContain('https://panel.example.org:9443/api/agent/install.ps1');
  for (const [route, file] of [['install.ps1', agentFiles.powershell], ['binaries/windows-amd64.exe', agentFiles.win64], ['binaries/windows-arm64.exe', agentFiles.winArm]]) {
    const bytes = readFileSync(file);
    expect(command).toContain(createHash('sha256').update(bytes).digest('hex'));
    const res = await env.request('/api/agent/' + route, { headers: tls });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  }
});

it('создаёт ноду для сервисов без SSH и отдельно назначает второй плагин без VPN', async () => {
  const id = Number(db.prepare("SELECT id FROM hosts WHERE name='Old'").get()!.id);
  const capability = vi.spyOn(AgentJobs,'supports').mockReturnValue(true);
  try {
    for (const pluginId of ['privatebin','librespeed']) {
      db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official','1.0.5',?)")
        .run(pluginId,JSON.stringify({id:pluginId,version:'1.0.5',kind:'docker-service'}));
    }
    const node = await api('/api/servers','POST',{
      name:'Services',host:'services.example.org',agent_host_id:id,agent_plugin_id:'privatebin',
    },tls);
    expect(node.status).toBe(201);
    expect(getServer(node.body.id)).toMatchObject({host_id:id,agent_plugin_id:null,ssh_password:null,ssh_key:null});
    const path = '/api/hosts/'+id+'/servers/'+node.body.id+'/worker';
    expect((await api(path,'PUT',{pluginId:'librespeed',enabled:true},tls)).status).toBe(200);
    expect((await api(path,'PUT',{pluginId:'privatebin',enabled:false},tls)).status).toBe(409);
    expect(db.prepare('SELECT plugin_id FROM agent_service_bindings WHERE server_id=? ORDER BY plugin_id')
      .all(node.body.id)).toEqual([{plugin_id:'librespeed'},{plugin_id:'privatebin'}]);
  } finally {
    db.exec("DELETE FROM installed_plugins WHERE id IN ('privatebin','librespeed')");
    capability.mockRestore();
  }
});

it('включает все исполнители при установке и сохраняет отдельный режим мониторинга', async () => {
  expect((await createInvitation({...invite,plugins:true})).command).toContain('--plugins');
  expect((await createInvitation({...invite,plugins:false})).command).not.toContain('--plugins');
  await expect(createInvitation({...invite,plugins:'false'})).rejects.toMatchObject({status:400});
});

it('управляет только агрегатами Sirena с зарегистрированного Windows-агента', async () => {
  const {serviceAgent} = await import('../src/services/service-workers.js');
  const {acceptHeartbeat,enrollAgent,revokeAgent,listHosts} = await import('../src/services/agents.service.js');
  writeFileSync(agentFiles.win64, 'test x64');
  writeFileSync(agentFiles.winArm, 'test arm');
  const {command, token} = await createInvitation({...invite,platform:'windows',plugins:true});
  expect(command).toContain('-Plugins');
  const secret = randomBytes(32).toString('hex');
  const {id} = enrollAgent({token,secret,hostname:'win'});
  const beat = (sirena: unknown) => acceptHeartbeat(secret,{hostname:'win',platform:'windows',version:'1.4.0',
    arch:'amd64',load1:null,memoryTotalBytes:20,memoryAvailableBytes:10,diskTotalBytes:100,diskFreeBytes:50,uptimeSeconds:3,sirena});
  const sdk = serviceAgent('sirena','1.10.0');
  expect(beat({enabled:false}).desired.sirena).toBe(false);
  expect((await api('/api/hosts/'+id+'/helper','POST',{...invite,platform:'windows'},tls)).body.command).toContain('-Plugins');
  expect(() => sdk.setWindowsEnabled(id,true)).toThrow();
  db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES ('sirena','official','1.10.0','{}')").run();
  try {
    expect(() => serviceAgent('rustdesk','1.10.0').windowsHosts()).toThrow();
    sdk.setWindowsEnabled(id,true);
    expect(beat({enabled:false}).desired.sirena).toBe(true);
    const sample = {enabled:true,sampledAt:Date.now(),windowMinutes:15,defender:true,firewall:null,rdp:false,failedLogons:7,threats:0};
    expect(() => beat({...sample,threats:-1})).toThrow();
    beat({...sample,raw:'private'});
    expect(sdk.windowsHosts().find(h=>h.id===id)?.sirena).toEqual(sample);
    expect(JSON.stringify(listHosts())).not.toContain('failedLogons');
    sdk.setWindowsEnabled(id,false);
    expect(beat(sample).desired.sirena).toBe(false);
    expect(sdk.windowsHosts().find(h=>h.id===id)?.sirena).toEqual({enabled:false});
    sdk.setWindowsEnabled(id,true);
    db.exec("UPDATE installed_plugins SET enabled=0 WHERE id='sirena'");
    expect(beat(sample).desired.sirena).toBe(false);
    expect(() => sdk.windowsHosts()).toThrow();
  } finally {
    db.exec("DELETE FROM installed_plugins WHERE id='sirena'");
    revokeAgent(id);
  }
  expect(() => beat({enabled:false})).toThrow();
});

it('обновляет агент только до актуального релиза velafall-agent, без изменения регистрации и подмены источника', async () => {
  const {acceptHeartbeat,enrollAgent,revokeAgent,listHosts} = await import('../src/services/agents.service.js');
  const previousRelease = mockAgentRelease;
  mockAgentRelease = 'v1.6.1';
  try {
    const {token} = await createInvitation({...invite,updates:true});
    const secret = randomBytes(32).toString('hex');
    const {id} = enrollAgent({token,secret,hostname:'update'});
    const path = '/api/hosts/'+id+'/update';
    const send = () => api(path,'POST',{confirm:true},tls);
    const heartbeat = (update?:unknown) => acceptHeartbeat(secret,{hostname:'update',version:'1.6.0',update,
      arch:'amd64',load1:0,memoryTotalBytes:20,memoryAvailableBytes:10,diskTotalBytes:100,diskFreeBytes:50,uptimeSeconds:3}).desired;
    const old = {release:'v1.6.0',state:'idle'};
    expect((await send()).status).toBe(409);
    expect((await api('/api/hosts/'+id+'/helper','POST',{...invite,onlyUpdates:true},tls)).body.command).toContain('--upgrade --updates');
    // Старый агент из релиза панели не обновляется через self-update, а отправляется на миграцию.
    heartbeat({release:'v0.3.53',state:'idle'});
    expect((await send()).status).toBe(409);
    expect(listHosts().find(h=>h.id===id)?.update).toBeUndefined();
    heartbeat(old);
    expect((await api(path,'POST',{confirm:true})).status).toBe(403);
    expect((await api(path,'POST',{confirm:true},anonymous)).status).toBe(401);
    expect((await api(path,'POST',{confirm:true,url:'http://example.org'},tls)).status).toBe(400);
    expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(409);
    const requested = heartbeat(old).update;
    expect(requested?.split(':')[0]).toBe('v1.6.1');
    expect(heartbeat({...old,state:'pending',target:requested}).update).toBe(requested);
    expect(heartbeat({...old,state:'failed',target:requested}).update).toBeUndefined();
    expect(listHosts().find(h=>h.id===id)).toMatchObject({update:{state:'failed',available:true}});
    expect((await send()).status).toBe(202);
    expect(heartbeat(old).update).not.toBe(requested);
    heartbeat({release:'v1.6.1',state:'idle'});
    expect(listHosts().find(h=>h.id===id)).toMatchObject({update:{state:'succeeded',available:false}});
    expect((await send()).status).toBe(409);
    heartbeat({release:'v100.1.0',state:'idle'});
    expect((await send()).status).toBe(409);
    heartbeat(old);
    expect((await send()).status).toBe(202);
    revokeAgent(id);
    expect(db.prepare('SELECT state FROM agent_controls WHERE host_id=? ORDER BY rowid DESC LIMIT 1').get(id)?.state).toBe('cancelled');
    expect(() => heartbeat(old)).toThrow();
  } finally {
    mockAgentRelease = previousRelease;
  }
});

it('связывает аудит и ответ Defender с конкретным агентом, без повторного запуска и произвольных команд', async () => {
  const {serviceAgent} = await import('../src/services/service-workers.js');
  const {acceptHeartbeat,enrollAgent,revokeAgent,issueInvitation} = await import('../src/services/agents.service.js');
  const {token} = issueInvitation('windows');
  const secret = randomBytes(32).toString('hex');
  const {id} = enrollAgent({token,secret,hostname:'win'});
  const sample = {enabled:true,sampledAt:Date.now(),windowMinutes:15,defender:true,firewall:null,rdp:false,
    failedLogons:7,threats:0,signatureAgeDays:12,nla:false,secureBoot:true,logClears:1,response:true};
  const beat = (sirena: unknown) => acceptHeartbeat(secret,{hostname:'win',platform:'windows',version:'1.5.0',
    arch:'amd64',load1:null,memoryTotalBytes:20,memoryAvailableBytes:10,diskTotalBytes:100,diskFreeBytes:50,uptimeSeconds:3,sirena}).desired;
  const sdk = serviceAgent('sirena','1.11.0');
  db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES ('sirena','official','1.11.0','{}')").run();
  try {
    beat({enabled:false});
    expect(()=>sdk.enqueueWindows(id,'audit')).toThrow();
    sdk.setWindowsEnabled(id,true);
    beat({...sample,response:false});
    expect(()=>sdk.enqueueWindows(id,'quick')).toThrow();
    expect(()=>sdk.enqueueWindows(id,'exec')).toThrow();
    expect(()=>sdk.enqueueWindows(id,'update')).toThrow();
    for (const action of ['audit','signatures','quick','full']) {
      const job = sdk.enqueueWindows(id,action);
      expect(()=>sdk.enqueueWindows(id,action)).toThrow();
      expect(beat(sample).sirenaJob).toEqual({id:job.id,action,expiresAt:job.expiresAt});
      expect(beat({...sample,job:{id:'wrong',action,state:'succeeded'}}).sirenaJob).toBeUndefined();
      expect(sdk.windowsJobs(id)[0].state).toBe('running');
      beat({...sample,job:{id:job.id,action,state:'succeeded'}});
      expect(sdk.windowsJobs(id)[0].state).toBe('succeeded');
    }
    const host = sdk.windowsHosts().find(h=>h.id===id);
    expect(host?.sirena).toMatchObject(sample);
    expect(host?.sirena).not.toHaveProperty('job');
    sdk.enqueueWindows(id,'quick');
    sdk.setWindowsEnabled(id,false);
    expect(beat(sample).sirenaJob).toBeUndefined();
    expect(sdk.windowsJobs(id)[0].state).toBe('cancelled');
  } finally {
    db.exec("DELETE FROM installed_plugins WHERE id='sirena'");
    revokeAgent(id);
  }
});

for (const [shell, flags] of [['bash', ['--noprofile','--norc']], ['fish', ['--no-config']], ['zsh', ['-f']]] as const) {
  const executable = '/usr/bin/' + shell;
  it.skipIf(process.platform !== 'linux' || !existsSync(executable))('передаёт установщик и обновление без искажений через '+shell, async () => {
    const dir = mkdtempSync(join(tmpdir(),'velafall-shell-'));
    try {
      // Only execute the launcher. Check the inner script without executing it or contacting any host.
      writeFileSync(join(dir,'sudo'), '#!/bin/bash\nif [[ $1 == -n ]]; then shift; fi\nexec "$@"\n', {mode:0o700});
      writeFileSync(join(dir,'bash'), `#!/bin/bash
if [[ $2 == 'if (( EUID '* ]]; then exec /bin/bash "$@"; fi
/bin/bash -n "$@" || exit 1
printf '%s\\n' "$@"
`, {mode:0o700});
      const {command} = await createInvitation({...invite,plugins:true});
      const upgrade = await sshUpgradeInstaller(invite.panelUrl,false);
      for (const line of [command,upgrade]) {
        expect(line).toMatch(/^bash -c /);
        const output = execFileSync(executable,[...flags,'-c',line],{
          encoding:'utf8',env:{HOME:dir,PATH:dir},timeout:5000,
        }).trim().split('\n');
        expect(output[0]).toBe('-c');
        expect(output[1]).toContain('trap \'rm -f -- "$file"\' EXIT');
        expect(output[1]).toContain(line === command ? '--plugins' : '--upgrade --updates');
        expect(output.slice(2)).toEqual(['velafall','https://panel.example.org:9443',
          ...[agentFiles.script,agentFiles.amd64,agentFiles.arm64].map(file=>createHash('sha256').update(readFileSync(file)).digest('hex'))]);
      }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
}

it('записывает метрики агента в server_metrics для привязанного agent-only сервера и не перезаписывает SSH-сервер', async () => {
  const { acceptHeartbeat, enrollAgent, revokeAgent } = await import('../src/services/agents.service.js');
  const { token } = await createInvitation(invite);
  const secret = 'e'.repeat(64);
  const { id } = enrollAgent({ token, secret, hostname: 'metrics-host' });
  const agentOnlyId = Number(db.prepare(
    "INSERT INTO servers(name,host,ssh_port,ssh_user,awg_port,subnet,protocol,status,host_id) VALUES('agent-only','203.0.113.50',22,'root',51820,'10.9.0.1/24','awg','online',?)"
  ).run(id).lastInsertRowid);
  const sshServerId = Number(db.prepare(
    "INSERT INTO servers(name,host,ssh_port,ssh_user,ssh_password,awg_port,subnet,protocol,status,host_id) VALUES('ssh-node','203.0.113.51',22,'root','secret-pass',51820,'10.10.0.1/24','awg','online',?)"
  ).run(id).lastInsertRowid);

  try {
    const baseMetrics = {
      hostname: 'metrics-host',
      version: '1.6.0',
      arch: 'amd64',
      load1: 1.5,
      uptimeSeconds: 3600,
      memoryTotalBytes: 1000,
      memoryAvailableBytes: 400,
      diskTotalBytes: 2000,
      diskFreeBytes: 500,
    };

    acceptHeartbeat(secret, baseMetrics);
    const agentRows = db.prepare('SELECT * FROM server_metrics WHERE server_id=?').all(agentOnlyId) as Array<Record<string, unknown>>;
    expect(agentRows).toHaveLength(1);
    expect(agentRows[0]).toMatchObject({
      cpu_percent: null,
      cpu_cores: null,
      load_1m: 1.5,
      ram_total: 1000,
      ram_used: 600,
      ram_free: 400,
      ram_percent: 60,
      disk_total: 2000,
      disk_used: 1500,
      disk_free: 500,
      disk_percent: 75,
      uptime_seconds: 3600,
      swap_total: null,
      swap_used: null,
      swap_free: null,
      swap_percent: null,
    });
    expect(db.prepare('SELECT count(*) AS n FROM server_metrics WHERE server_id=?').get(sshServerId)?.n).toBe(0);

    // Повторный heartbeat в течение 55 секунд троттлится
    acceptHeartbeat(secret, { ...baseMetrics, memoryAvailableBytes: 200 });
    expect(db.prepare('SELECT count(*) AS n FROM server_metrics WHERE server_id=?').get(agentOnlyId)?.n).toBe(1);

    // После устаревания последней записи новая метрика сохраняется
    db.prepare("UPDATE server_metrics SET recorded_at = datetime('now', '-60 seconds') WHERE server_id=?").run(agentOnlyId);
    acceptHeartbeat(secret, { ...baseMetrics, memoryAvailableBytes: 200 });
    expect(db.prepare('SELECT count(*) AS n FROM server_metrics WHERE server_id=?').get(agentOnlyId)?.n).toBe(2);
  } finally {
    revokeAgent(id);
    db.prepare('DELETE FROM server_metrics WHERE server_id IN (?, ?)').run(agentOnlyId, sshServerId);
    db.prepare('DELETE FROM servers WHERE id IN (?, ?)').run(agentOnlyId, sshServerId);
  }
});

it('сохраняет историю агента до привязки и после неё, ограничивает дополнительные показания', async () => {
  const { acceptHeartbeat, enrollAgent, setServerLink, revokeAgent } = await import('../src/services/agents.service.js');
  const { token } = await createInvitation(invite);
  const secret = randomBytes(32).toString('hex');
  const { id } = enrollAgent({ token, secret, hostname: 'before' });
  const path = '/api/hosts/' + id;
  const report = { hostname: 'before', version: '1.6.3', arch: 'amd64', load1: 1.5, uptimeSeconds: 700,
    memoryTotalBytes: 1024, memoryAvailableBytes: 256, diskTotalBytes: 2048, diskFreeBytes: 1024,
    cpuCores: 4, cpuPercent: 33.2, swapTotalBytes: 1024, swapFreeBytes: 768, rxBytesPerSecond: 100,
    txBytesPerSecond: 200, system: 'Linux', kernel: '6.12', volumes: [
      { id: '8:1', totalBytes: 200, freeBytes: 42, secret: 'private' },
      { id: '/not-an-id', totalBytes: 100, freeBytes: 3 },
    ] };
  acceptHeartbeat(secret, report);
  const metric = (await api('/api/hosts')).body.find((h: {id:number}) => h.id === id).metrics;
  expect(metric.volumes).toEqual([{id:'8:1',totalBytes:200,freeBytes:42}]);
  expect(metric).toMatchObject({ cpuCores: 4, cpuPercent: 33.2, system: 'Linux' });
  const history = (await api(path + '/metrics?range=1h')).body;
  expect(history).toMatchObject([{ cpu: 33.2, ram: 75, disk: 50, swap: 25, rx: 100, tx: 200 }]);
  expect((await api(path + '/metrics?range=wrong')).status).toBe(400);
  const server = insertServer();
  setServerLink(id, server, true);
  acceptHeartbeat(secret, { ...report, cpuPercent: 200, swapFreeBytes: 5000 });
  expect((await api(path + '/metrics')).body).toEqual(history);
  expect((await api(path + '/limits', 'PUT', { cpu: 0, ram: 90, disk: 90 })).status).toBe(400);
  expect((await api(path + '/limits', 'PUT', { cpu: 70, ram: 80, disk: 90 })).status).toBe(200);
  const host = (await api('/api/hosts')).body.find((h: {id:number}) => h.id === id);
  expect(host.limits).toEqual({ cpu: 70, ram: 80, disk: 90 });
  expect(host.metrics.cpuPercent).toBeUndefined();
  expect(host.metrics.swapFreeBytes).toBeUndefined();
  setServerLink(id, server, false);
  expect((await api(path + '/metrics')).body).toEqual(history);
  revokeAgent(id);
  expect((await api(path + '/metrics')).status).toBe(404);
  expect(db.prepare('SELECT * FROM host_metrics WHERE host_id=?').all(id)).toHaveLength(0);
});

it('список, очередь и Сирена ждут подтверждения нового интервала с тем же запасом', async () => {
  const { checkAgentConnections } = await import('../src/monitoring/host-metrics.js');
  const { heartbeatOnline } = await import('../src/monitoring/heartbeat.js');
  const { acceptHeartbeat, enrollAgent, changeInterval, listHosts, revokeAgent } = await import('../src/services/agents.service.js');
  const { token } = await createInvitation(invite);
  const secret = randomBytes(32).toString('hex');
  const { id } = enrollAgent({ token, secret, hostname: 'interval' });
  const last = new Date(Date.now() - 50_000).toISOString();
  const previousRelease = mockAgentRelease;
  try {
    mockAgentRelease = 'v1.6.3';
    changeInterval(id,60);
    acceptHeartbeat(secret,{hostname:'interval',version:'1.6.0',update:{release:'v1.6.0',state:'idle'},
      arch:'amd64',load1:0,memoryTotalBytes:10,memoryAvailableBytes:2,diskTotalBytes:3,diskFreeBytes:1,
      uptimeSeconds:111,appliedRevision:2,appliedIntervalSeconds:60});
    changeInterval(id,10);
    db.prepare('UPDATE hosts SET last_seen=? WHERE id=?').run(last,id);
    expect(listHosts().find(h=>h.id===id && h.kind==='agent')?.online).toBe(true);
    expect((await api('/api/hosts/'+id+'/update','POST',{confirm:true},tls)).status).toBe(202);
    expect(heartbeatOnline({last_seen:last,interval_seconds:10,desired_revision:3,applied_revision:3})).toBe(false);
    checkAgentConnections(Date.now()+200_000);
    expect(db.prepare('SELECT agent_online FROM hosts WHERE id=?').get(id)?.agent_online).toBe(0);
  } finally { mockAgentRelease=previousRelease; revokeAgent(id); }
});

it('обновляет контрольную машину каждой ОС, ждёт подтверждения, останавливается при сбое и не выдаёт параметры очереди', async () => {
  const { acceptHeartbeat, enrollAgent, revokeAgent } = await import('../src/services/agents.service.js');
  const previous = mockAgentRelease;
  const members: { id: number; beat: (release: string, state?: string, target?: string) => string | undefined }[] = [];
  try {
    mockAgentRelease = 'v1.6.3';
    for (let i=0;i<4;i++) {
      const { token } = await createInvitation(invite);
      const secret = randomBytes(32).toString('hex');
      const {id} = enrollAgent({ token, secret, hostname:'group-' + i });
      const beat = (release:string, state='idle', target?:string) => acceptHeartbeat(secret,
        {hostname:'group-' + i,version:release.slice(1),update:{release,state,target},
        arch:'amd64',platform:i===2?'windows':'linux',load1:i===2?null:0,memoryTotalBytes:20,memoryAvailableBytes:10,
        diskTotalBytes:100,diskFreeBytes:50,uptimeSeconds:3}).desired.update;
      beat('v1.6.0');
      members.push({id,beat});
    }
    const ids = members.map(m=>m.id);
    const start = {ids,confirm:true};
    const url='/api/hosts/rollout';
    expect((await api(url,'POST',start)).status).toBe(403);
    expect((await api(url,'POST',{...start,version:'v2.0.0'},tls)).status).toBe(400);
    expect((await api('/api/hosts/interval','POST',{...start,ids:[ids[0],999999],intervalSeconds:60},tls)).status).toBe(409);
    expect((await api('/api/hosts/interval','POST',{...start,intervalSeconds:60},tls)).body).toEqual({changed:4});
    const result = await api(url,'POST',start,tls);
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({state:'waiting',issued:2,next:[ids[1],ids[3]]});
    const advance = (issued:number) => api(url+'/'+result.body.id,'POST',{action:'next',issued,confirm:true},tls);
    expect((await advance(2)).status).toBe(409);
    for(const i of [0,2]) {
      expect(members[i].beat('v1.6.0')).toMatch(/^v1\.6\.3:/);
      members[i].beat('v1.6.3');
    }
    expect((await api('/api/hosts/operations')).body.rollout.state).toBe('ready');
    expect((await advance(2)).body).toMatchObject({issued:4,state:'waiting'});
    expect((await advance(2)).status).toBe(409);
    const target = members[1].beat('v1.6.0');
    members[1].beat('v1.6.0','failed',target);
    const current=(await api('/api/hosts/operations')).body;
    expect(current.rollout.state).toBe('stopped');
    expect(JSON.stringify(current)).not.toContain(target!);
    expect(current.items.length).toBeGreaterThanOrEqual(4);
    expect((await advance(4)).status).toBe(409);
    expect((await api(url+'/'+result.body.id,'POST',{action:'stop',issued:4,confirm:true},tls)).status).toBe(200);
  } finally {
    mockAgentRelease = previous;
    for (const { id } of members) revokeAgent(id);
  }
});
