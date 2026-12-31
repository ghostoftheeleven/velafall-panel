import './helpers/network.js';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { generate } from 'selfsigned';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { db, initDatabase, setSetting } from '../src/db/index.js';
import { AgentJobs } from '../src/services/agent-jobs.js';
import { isExclusiveBusy, runExclusive } from '../src/services/provision-queue.js';
import { insertServer } from './helpers/db.js';

let origin: string;
let cert: string;
let server: ReturnType<typeof createServer>;
let serverId: number;
let target: string | null;
const secret = randomBytes(32).toString('hex');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const resolve = (_hostId: number, _serverId: number, pluginId: string) => pluginId === 'test-plugin' ? target : null;
const enqueue = (action = 'restart') => AgentJobs.enqueue(1, serverId, 'test-plugin', action);
const latest = () => AgentJobs.list(1)[0];

beforeAll(async () => {
  initDatabase();
  const keys = await generate([{ name: 'commonName', value: '127.0.0.1' }], {
    keySize: 2048, algorithm: 'sha256', extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }],
  });
  cert = keys.cert;
  server = createServer({cert, key: keys.private});
  server.on('upgrade', AgentJobs.upgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
  serverId = insertServer();
});

beforeEach(() => {
  target = 'container-a';
  db.exec('DELETE FROM agent_jobs; DELETE FROM hosts');
  db.prepare("INSERT INTO hosts(id,name,hostname,secret_hash,management_enabled) VALUES (1,'test','node',?,1)").run(hash(secret));
  db.prepare('UPDATE servers SET host_id=1 WHERE id=?').run(serverId);
  AgentJobs.init(resolve);
});

afterEach(() => {
  AgentJobs.close();
  setSetting('migration_state', null);
  vi.restoreAllMocks();
});
afterAll(() => server.close());

const frame = async (ws: WebSocket) => JSON.parse((await once(ws, 'message'))[0].toString());
async function open(autoPong = true) {
  const ws = new WebSocket(origin.replace('https:', 'wss:') + '/api/agent/ws', {ca: cert, autoPong});
  await once(ws, 'open');
  return ws;
}

async function connect(managed = true) {
  const ws = await open();
  ws.send(JSON.stringify({type: 'auth', token: secret, managed}));
  expect(await frame(ws)).toEqual({type: 'ready', hostId: 1});
  return ws;
}

it('сериализует действия с SSH и проверяет результат операции', async () => {
  const ws = await connect();
  expect(AgentJobs.connected(1)).toBe(true);
  await runExclusive(serverId, async () => {
    enqueue('stop');
    expect(latest().state).toBe('queued');
  });
  const first = await frame(ws);
  expect(first).toEqual({type:'job', id:latest().id, pluginId:'test-plugin', target, action:'stop', expiresAt:latest().expiresAt});
  expect(isExclusiveBusy(serverId)).toBe(true);
  const second = enqueue('start');
  expect(latest().state).toBe('queued');
  const next = frame(ws);
  ws.send(JSON.stringify({ type:'result', id:first.id, result:'running' }));
  expect((await next).id).toBe(second.id);
  expect(AgentJobs.list(1)[1].state).toBe('failed');
  ws.send(JSON.stringify({type:'result', id:second.id, result:'running'}));
  await vi.waitFor(() => expect(latest().state).toBe('succeeded'));
  expect(isExclusiveBusy(serverId)).toBe(false);
  expect(AgentJobs.list(2)).toEqual([]);
});

it('во время остановки принимает результат активного задания и оставляет следующее в очереди', async () => {
  const ws = await connect();
  const sent = frame(ws);
  const first = enqueue('start');
  expect((await sent).id).toBe(first.id);
  const second = enqueue('stop');
  AgentJobs.stopScheduling();
  ws.send(JSON.stringify({ type: 'result', id: first.id, result: 'running' }));
  await vi.waitFor(() => expect(isExclusiveBusy(serverId)).toBe(false));
  expect(AgentJobs.list(1)).toMatchObject([
    { id: second.id, state: 'queued' },
    { id: first.id, state: 'succeeded' },
  ]);
});

it('не принимает чужой токен, запрещает произвольные действия и отключает очередь без помощника', async () => {
  const stranger = await open();
  stranger.send(JSON.stringify({type:'auth',token:'f'.repeat(64),managed:true}));
  await once(stranger,'close');
  expect(AgentJobs.connected(1)).toBe(false);
  expect(() => enqueue('exec')).toThrow();
  expect(() => AgentJobs.enqueue(1,serverId,'other','stop')).toThrow();
  expect(() => AgentJobs.enqueue(1,serverId+1,'test-plugin','start')).toThrow();
  enqueue();
  await connect(false);
  expect(latest().state).toBe('cancelled');
  expect(AgentJobs.managed(1)).toBe(false);
  expect(() => enqueue()).toThrow();
});

it('после рестарта сверяет назначение, не повторяет отправленное задание и не запускает просроченные', async () => {
  enqueue();
  AgentJobs.close();
  target = 'container-b';
  AgentJobs.init(resolve);
  await connect();
  await vi.waitFor(() => expect(latest().state).toBe('cancelled'));
  AgentJobs.close();
  AgentJobs.init(resolve);
  const stale = enqueue();
  const uncertain = enqueue('stop');
  AgentJobs.close();
  db.prepare('UPDATE agent_jobs SET expires_at=1 WHERE id=?').run(stale.id);
  db.prepare("UPDATE agent_jobs SET state='running' WHERE id=?").run(uncertain.id);
  AgentJobs.init(resolve);
  expect(latest().state).toBe('unknown');
  await vi.waitFor(() => expect(AgentJobs.list(1)[1].state).toBe('expired'), {timeout: 2000});
});

it('при обрыве связи или подмене id не подтверждает задание и не выдаёт повтор', async () => {
  const ws = await connect();
  const sent = frame(ws);
  enqueue();
  await sent;
  ws.send(JSON.stringify({type:'result',id:'other',result:'running'}));
  await once(ws,'close');
  await vi.waitFor(() => expect(latest().state).toBe('unknown'));
  expect(AgentJobs.connected(1)).toBe(false);
  await connect();
  expect(latest().state).toBe('unknown');
});

it('останавливает выдачу при переносе и немедленно отзывает сеанс', async () => {
  const ws = await connect();
  setSetting('migration_state','migrated');
  expect(() => enqueue()).toThrow();
  setSetting('migration_state',null);
  const closed = once(ws,'close');
  db.exec("UPDATE hosts SET revoked_at='now'");
  AgentJobs.revoke(1);
  await closed;
  expect(AgentJobs.connected(1)).toBe(false);
  expect(() => enqueue()).toThrow();
});

it('сохраняет только ограниченную очередь и отменяет задания при отвязке', () => {
  expect(() => AgentJobs.enqueue(1,serverId,'test-plugin','restart','other')).toThrow();
  for (let i=0;i<20;i++) {
    target = 'container-' + i;
    AgentJobs.enqueue(1,serverId,'test-plugin','restart',target);
    expect(() => enqueue()).toThrow();
  }
  target = 'overflow';
  expect(() => enqueue()).toThrow();
  AgentJobs.cancel(1,serverId);
  expect(AgentJobs.list(1).every(row => row.state === 'cancelled')).toBe(true);
});

it('получает только проверенные локальные разрешения агента без SSH-привязки', async () => {
  const { agentServices, resolveAgentTarget } = await import('../src/services/agent-management.js');
  AgentJobs.close();
  AgentJobs.init(resolveAgentTarget);
  db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES ('test-plugin','official','1.0.0',?)")
    .run(JSON.stringify({id:'test-plugin',version:'1.0.0',kind:'runtime'}));
  db.exec('UPDATE servers SET host_id=NULL');
  const ws = await open();
  const approved = { pluginId: 'test-plugin', container: 'alpha' };
  ws.send(JSON.stringify({type:'auth',token:secret, managed:true,services:[approved, {...approved, pluginId:'missing'}]}));
  expect(await frame(ws)).toEqual({type:'ready',hostId:1});
  expect(agentServices(1)).toEqual([{...approved,name:'test-plugin',serverId:0,approved:true}]);
  expect(() => AgentJobs.enqueue(1,0,'test-plugin','start','other')).toThrow();
  const job = AgentJobs.enqueue(1,0,'test-plugin','start','alpha');
  expect(await frame(ws)).toMatchObject({id:job.id,target:'alpha'});
  ws.send(JSON.stringify({type:'result',id:job.id,result:'running'}));
  await vi.waitFor(() => expect(latest()).toMatchObject({id:job.id,serverId:0,state:'succeeded'}));
  db.exec("UPDATE installed_plugins SET enabled=0 WHERE id='test-plugin'");
  expect(() => AgentJobs.enqueue(1,0,'test-plugin','stop','alpha')).toThrow();
  AgentJobs.revoke(1);
});

it('не принимает произвольные имена и поля команд из инвентаря', async () => {
  const ws = await open();
  ws.send(JSON.stringify({type:'auth',token:secret,managed:true,services:[{pluginId:'other',container:'bad/name'}]}));
  await once(ws,'close');
  expect(AgentJobs.connected(1)).toBe(false);
});

it('передаёт конфигурацию только подключённому исполнителю, в БД остаётся лишь результат', async () => {
  const ws = await open();
  ws.send(JSON.stringify({type:'auth', token:secret, managed:true, pluginTasks:['test-plugin']}));
  await frame(ws);
  await expect(AgentJobs.task(1,serverId,'other','install',{},() => true)).rejects.toThrow();
  await expect(AgentJobs.task(1,serverId,'test-plugin','exec',{},() => true)).rejects.toThrow();
  const conf = 'secret-value'.repeat(3000);
  const input = frame(ws);
  const promise = runExclusive(serverId, () => AgentJobs.task(1,serverId,'test-plugin','sync',{conf},() => true));
  const req = await input;
  expect(req).toMatchObject({type:'pluginTask',operation:'sync',pluginId:'test-plugin',payload:{conf}});
  expect(latest()).toMatchObject({state:'running',id:req.id});
  ws.send(JSON.stringify({type:'pluginResult',id:req.id,code:0,stdout:conf,stderr:''}));
  expect(await promise).toEqual({code:0,stdout:conf,stderr:''});
  expect(latest()).toMatchObject({state:'succeeded',result:'ok'});
  expect(JSON.stringify(db.prepare('SELECT * FROM agent_jobs').all())).not.toContain('secret-value');
});

it('не повторяет установку после обрыва WSS и восстанавливает очередь без секретов', async () => {
  const ws = await open();
  ws.send(JSON.stringify({type:'auth', token:secret, managed:true, pluginTasks:['test-plugin']}));
  await frame(ws);
  const input = frame(ws);
  const promise = AgentJobs.task(1,serverId,'test-plugin','install',{},() => true);
  const req = await input;
  ws.terminate();
  await expect(promise).rejects.toThrow(/неизвестен/);
  expect(latest()).toMatchObject({id:req.id,state:'unknown'});
  AgentJobs.close();
  db.prepare("UPDATE agent_jobs SET state='queued' WHERE id=?").run(req.id);
  AgentJobs.init(resolve);
  expect(latest().state).toBe('cancelled');
});

it('показывает включённые плагины и проверяет цели docker-service при привязке без SSH', async () => {
  const { agentInventory, resolveAgentTarget } = await import('../src/services/agent-management.js');
  const { getServerCredentials } = await import('../src/services/server-credentials.js');
  const { SshService } = await import('../src/services/ssh.service.js');
  const credentials = getServerCredentials({id:serverId, agent_plugin_id:'amneziawg', host:'test', ssh_user:'root',
    ssh_port:22, ssh_key:null, ssh_password:null, host_key:null});
  await expect(SshService.executeCommand(credentials, 'true')).rejects.toThrow(/нужен SSH/);
  for (const id of ['privatebin', 'librespeed']) {
    const container = 'dementia-plg-' + id;
    db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official','1.0.0',?)")
      .run(id, JSON.stringify({id,version:'1.0.0',kind:'docker-service',name:id}));
    expect(agentInventory(1).plugins).toContainEqual({pluginId:id,name:id});
    expect(resolveAgentTarget(1,serverId,id,container)).toBeNull();
    db.prepare('INSERT INTO server_plugin_instances(server_id,plugin_id,container_name) VALUES(?,?,?)').run(serverId,id,container);
    expect(resolveAgentTarget(1,serverId,id,container)).toBe(container);
    expect(agentInventory(1).services).toContainEqual({pluginId:id,container,name:id,serverId,approved:false});
    db.prepare('UPDATE installed_plugins SET enabled=0 WHERE id=?').run(id);
    expect(agentInventory(1).plugins).not.toContainEqual({pluginId:id,name:id});
    expect(resolveAgentTarget(1,serverId,id,container)).toBeNull();
  }
});

it('передаёт операции восьми исполнителей на одной ноде через WSS с отдельными разрешениями', async () => {
  const { serviceAgent } = await import('../src/services/service-workers.js');
  const { configureWorker, pluginWorkers } = await import('../src/services/agent-tasks.js');
  const { workers } = await import('../src/extensions/workers.js');
  const { PluginService } = await import('../src/services/plugin.service.js');
  const { getUsedPortsForServer } = await import('../src/services/plugin-runtime.service.js');
  const { getServer } = await import('./helpers/db.js');
  const { SshService } = await import('../src/services/ssh.service.js');
  const ssh = vi.spyOn(SshService, 'executeCommand').mockRejectedValue(new Error('Unexpected SSH'));
  db.exec('DELETE FROM installed_plugins; DELETE FROM server_plugin_instances');
  db.prepare("UPDATE vpn_nodes SET ssh_key=NULL,ssh_password=NULL,agent_plugin_id='amneziawg' WHERE id=?").run(serverId);
  const versions = { privatebin:'1.0.5', librespeed:'1.0.5', rustdesk:'2.2.4', 'adguard-home':'1.3.4',
    'caddy-manager':'1.3.9', 'midnight-protocol':'2.5.7', sirena:'1.9.4', 'stalwart-mail':'1.6.8' };
  const ids = Object.keys(versions);
  const ws = await open();
  ws.send(JSON.stringify({type:'auth', token:secret, managed:true, autoPlugins:true, pluginTasks:ids}));
  await frame(ws);
  const image = 'test/service:1@sha256:' + 'b'.repeat(64);
  for (const [id, version] of Object.entries(versions)) {
    const docker = id === 'privatebin' || id === 'librespeed';
    const manifest = {id,version,name:id,kind:docker ? 'docker-service' : 'runtime',permissions:['ssh'],
      ...(docker ? {docker:{image,ports:[{host:8088,container:8080}],output:[{label:'url',value:'http://{{host}}:{{port}}'}]}} : {})};
    db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official',?,?)")
      .run(id,version,JSON.stringify(manifest));
    configureWorker(1,serverId,id,true);
  }
  expect(getServer(serverId).agent_plugin_id).toBe('amneziawg');
  expect(AgentJobs.automatic(1)).toBe(true);
  expect(pluginWorkers(1).filter(w => w.ready && w.servers.some(s => s.enabled))).toHaveLength(8);
  const node = getServer(serverId);
  const exchange = async (id: string, operation: string, task: () => Promise<unknown>, stdout = '') => {
    const input = frame(ws);
    const result = task();
    const req = await input;
    expect(req).toMatchObject({type:'pluginTask',pluginId:id,operation,workerSha256:workers[id].sha256});
    ws.send(JSON.stringify({type:'pluginResult',id:req.id,code:0,stdout,stderr:''}));
    await result;
    return req.payload;
  };
  for (const [id,version] of Object.entries(versions)) {
    if (id === 'privatebin' || id === 'librespeed') {
      const port = id === 'privatebin' ? 18100 : 18200;
      expect(await exchange(id,'install',() => PluginService.installOnServer(serverId,id,{HOST_PORT:port}))).toEqual({port,image});
      await exchange(id,'apply',() => PluginService.installOnServer(serverId,id,{HOST_PORT:port+1}), 'cleanup-pending\n');
      expect(PluginService.listServerPlugins(serverId).find(item => item.plugin_id === id)).toMatchObject({
        status:'running', published_port:port+1, last_error:expect.stringContaining('предыдущий контейнер'),
      });
      expect(getUsedPortsForServer(node).map(item => item.port)).not.toContain(port);
      expect(await exchange(id,'update',() => PluginService.updateOnServer(serverId,id))).toEqual({port:port+1,image});
      expect(PluginService.listServerPlugins(serverId).find(item => item.plugin_id === id)?.last_error).toBeNull();
      expect(getUsedPortsForServer(node)).toContainEqual({port:port+1,protocol:'tcp',owner:'плагин «'+id+'»'});
      await exchange(id,'inspect',() => PluginService.checkOnServer(serverId,id),'running');
      await exchange(id,'apply',() => PluginService.restartOnServer(serverId,id));
      await exchange(id,'inspect',() => PluginService.logsOnServer(serverId,id));
      await exchange(id,'remove',() => PluginService.removeFromServer(serverId,id));
    } else {
      const agent = serviceAgent(id,version);
      expect(agent.enabled(node)).toBe(true);
      for (const op of ['install','apply','update','inspect','remove']) {
        await exchange(id,op,() => agent.run(node,op,{value:'private-value'}));
      }
    }
  }
  expect(JSON.stringify(AgentJobs.list(1))).not.toContain('private-value');
  expect(ssh).not.toHaveBeenCalled();
  expect(() => configureWorker(1,serverId,'sirena',false)).toThrow(/SSH/);
  db.prepare("UPDATE installed_plugins SET enabled=0 WHERE id='sirena'").run();
  await expect(serviceAgent('sirena').run(node,'inspect',{})).rejects.toMatchObject({status:409});
  ws.terminate();
  await vi.waitFor(() => expect(AgentJobs.connected(1)).toBe(false));
  await expect(serviceAgent('rustdesk').run(node,'update',{})).rejects.toMatchObject({status:409});
  expect(ssh).not.toHaveBeenCalled();
}, 20000);

it('передаёт только параметры обновления и запасных портов AmneziaWG с закреплённым исполнителем', async () => {
  const { workers } = await import('../src/extensions/workers.js');
  const { PluginRuntime } = await import('../src/services/plugin-runtime.service.js');
  const { ExtraPortsService } = await import('../src/services/extra-ports.service.js');
  const { NodeUpdateService } = await import('../src/services/node-update.service.js');
  const { SshService } = await import('../src/services/ssh.service.js');
  const ssh = vi.spyOn(SshService, 'executeCommand').mockRejectedValue(new Error('Unexpected SSH'));
  vi.spyOn(PluginRuntime,'agentProtocol').mockReturnValue('awg');
  const manifest = {id:'amneziawg',version:'2.6.1',kind:'runtime'};
  db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official',?,?)")
    .run(manifest.id,manifest.version,JSON.stringify(manifest));
  db.prepare("UPDATE vpn_nodes SET protocol='awg',ssh_key=NULL,ssh_password=NULL,agent_plugin_id='amneziawg',extra_ports='[8443]' WHERE id=?").run(serverId);
  const ws = await open();
  ws.send(JSON.stringify({type:'auth',token:secret,managed:true,autoPlugins:true,pluginTasks:[manifest.id]}));
  await frame(ws);
  const next = frame(ws);
  const apply = ExtraPortsService.apply(serverId);
  const request = await next;
  expect(request).toMatchObject({operation:'apply',workerSha256:workers.amneziawg.sha256});
  expect(request.payload).toEqual({mode:'extraPorts',name:'amnezia-awg',port:expect.any(Number),ports:[8443],rulesHash:expect.stringMatching(/^[a-f0-9]{64}$/)});
  ws.send(JSON.stringify({type:'pluginResult',id:request.id,code:0,stdout:'---PORTS 1 172.17.0.2\n',stderr:''}));
  expect(await apply).toEqual({success:true});
  const check = frame(ws);
  const operation = NodeUpdateService.operate(serverId,'check');
  const message = await check;
  expect(message.operation).toBe('update');
  expect(message.payload).toEqual({mode:'check',port:request.payload.port});
  const image = 'sha256:'+'a'.repeat(64);
  ws.send(JSON.stringify({type:'pluginResult',id:message.id,code:0,stdout:'---DEMENTIA_IMAGE--- '+image+' '+image+'\n',stderr:''}));
  await operation;
  expect(ssh).not.toHaveBeenCalled();
  ws.terminate();
});

it('проверяет поддержку workerSha256 в ручном и автоматическом режимах агента', async () => {
  const { workers } = await import('../src/extensions/workers.js');
  const { PluginRuntime } = await import('../src/services/plugin-runtime.service.js');
  const { ExtraPortsService } = await import('../src/services/extra-ports.service.js');
  const { NodeUpdateService } = await import('../src/services/node-update.service.js');
  const { pluginTask } = await import('../src/services/agent-tasks.js');
  const { getServer } = await import('./helpers/db.js');
  const { SshService } = await import('../src/services/ssh.service.js');
  const ssh = vi.spyOn(SshService, 'executeCommand').mockRejectedValue(new Error('Unexpected SSH'));
  vi.spyOn(PluginRuntime, 'agentProtocol').mockReturnValue('awg');
  db.exec('DELETE FROM installed_plugins; DELETE FROM node_updates');
  const manifest = { id: 'amneziawg', version: '2.7.0', kind: 'runtime' };
  db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official',?,?)")
    .run(manifest.id, manifest.version, JSON.stringify(manifest));
  db.prepare("UPDATE vpn_nodes SET protocol='awg',ssh_key=NULL,ssh_password=NULL,agent_plugin_id='amneziawg',extra_ports='[8443]' WHERE id=?").run(serverId);
  const oldImage = 'sha256:' + 'a'.repeat(64);
  const newImage = 'sha256:' + 'b'.repeat(64);
  const images = '---DEMENTIA_IMAGE--- ' + oldImage + ' ' + newImage + '\n';

  // 1 & 2: ручной режим (после «Перевести на агент»), агент 1.6.0
  let ws = await open();
  ws.send(JSON.stringify({ type: 'auth', token: secret, managed: true, pluginTasks: [manifest.id] }));
  await frame(ws);
  db.prepare("UPDATE hosts SET metrics_json=? WHERE id=1").run(JSON.stringify({ version: '1.6.0' }));

  const portsFrame = frame(ws);
  const portsApply = ExtraPortsService.apply(serverId);
  const portsReq = await portsFrame;
  expect(portsReq).toMatchObject({ operation: 'apply', workerSha256: workers.amneziawg.sha256 });
  expect(portsReq.payload).toMatchObject({ mode: 'extraPorts', name: 'amnezia-awg', ports: [8443] });
  ws.send(JSON.stringify({ type: 'pluginResult', id: portsReq.id, code: 0, stdout: '---PORTS 1 172.17.0.2\n', stderr: '' }));
  expect(await portsApply).toEqual({ success: true });

  const updateFrame = frame(ws);
  const updateOp = NodeUpdateService.operate(serverId, 'update');
  const updateReq = await updateFrame;
  expect(updateReq).toMatchObject({ operation: 'update', workerSha256: workers.amneziawg.sha256 });
  const reapplyFrame = frame(ws);
  ws.send(JSON.stringify({ type: 'pluginResult', id: updateReq.id, code: 0, stdout: images + '---DEMENTIA_UPDATED---\n', stderr: '' }));
  const reapplyReq = await reapplyFrame;
  expect(reapplyReq).toMatchObject({ operation: 'apply', workerSha256: workers.amneziawg.sha256 });
  expect(reapplyReq.payload).toMatchObject({ mode: 'extraPorts', name: 'amnezia-awg', ports: [8443] });
  ws.send(JSON.stringify({ type: 'pluginResult', id: reapplyReq.id, code: 0, stdout: '---PORTS 1 172.17.0.2\n', stderr: '' }));
  await updateOp;
  expect(NodeUpdateService.state(serverId)?.result).toBe('updated');

  const manualDenyMsg = 'Исполнитель на ноде устарел или отклонил задание. Обновите исполнитель или включите управление плагинами в разделе «Управление агентом».';
  const denyFrame = frame(ws);
  const denyOp = NodeUpdateService.operate(serverId, 'update');
  const denyReq = await denyFrame;
  expect(denyReq.workerSha256).toBe(workers.amneziawg.sha256);
  ws.send(JSON.stringify({ type: 'pluginResult', id: denyReq.id, code: 125, stdout: '', stderr: '' }));
  await expect(denyOp).rejects.toMatchObject({ status: 409, message: manualDenyMsg });
  expect(NodeUpdateService.state(serverId)).toMatchObject({ result: 'error', error: manualDenyMsg });

  // 3: ручной режим, агент 1.2.0 и отсутствие версии (NULL) — update отклоняется без WSS-кадра, sync работает без workerSha256
  const upgradeMsg = 'Обновите агент один раз в разделе «Управление агентом»';
  for (const metrics of [JSON.stringify({ version: '1.2.0' }), null]) {
    db.prepare('UPDATE hosts SET metrics_json=? WHERE id=1').run(metrics);
    await expect(NodeUpdateService.operate(serverId, 'update')).rejects.toMatchObject({ status: 409, message: upgradeMsg });
    expect(NodeUpdateService.state(serverId)).toMatchObject({ result: 'error', error: upgradeMsg });
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_jobs WHERE state='queued'").get()).toEqual({ n: 0 });
  }
  db.prepare('UPDATE hosts SET metrics_json=? WHERE id=1').run(JSON.stringify({ version: '1.2.0' }));
  const syncFrame = frame(ws);
  const syncTask = pluginTask(getServer(serverId), 'amneziawg', 'sync', { conf: '' });
  const syncReq = await syncFrame;
  expect(syncReq.operation).toBe('sync');
  expect(syncReq.workerSha256).toBeUndefined();
  ws.send(JSON.stringify({ type: 'pluginResult', id: syncReq.id, code: 0, stdout: '', stderr: '' }));
  expect((await syncTask)?.code).toBe(0);

  ws.terminate();
  await vi.waitFor(() => expect(AgentJobs.connected(1)).toBe(false));

  // 4: автоматический режим, код 125
  ws = await open();
  ws.send(JSON.stringify({ type: 'auth', token: secret, managed: true, autoPlugins: true, pluginTasks: [manifest.id] }));
  await frame(ws);
  const autoDenyMsg = 'Агент не смог проверить исполнитель. Проверьте доступ к официальному каталогу и версию панели.';
  const autoDenyFrame = frame(ws);
  const autoDenyOp = NodeUpdateService.operate(serverId, 'update');
  const autoDenyReq = await autoDenyFrame;
  expect(autoDenyReq.workerSha256).toBe(workers.amneziawg.sha256);
  ws.send(JSON.stringify({ type: 'pluginResult', id: autoDenyReq.id, code: 125, stdout: '', stderr: '' }));
  await expect(autoDenyOp).rejects.toMatchObject({ status: 409, message: autoDenyMsg });
  expect(NodeUpdateService.state(serverId)).toMatchObject({ result: 'error', error: autoDenyMsg });
  expect(ssh).not.toHaveBeenCalled();
  ws.terminate();
});

it('отправляет серию сразу после освобождения ноды и каждого ответа без таймера очереди', async () => {
  AgentJobs.close();
  vi.useFakeTimers({toFake:['setInterval','clearInterval']});
  try {
    AgentJobs.init(resolve);
    const ws = await connect();
    let next = frame(ws);
    await runExclusive(serverId, async () => {
      enqueue('stop');
      enqueue('start');
      enqueue('status');
    });
    for (const action of ['stop','start','status']) {
      const job = await next;
      expect(job.action).toBe(action);
      if (action !== 'status') next = frame(ws);
      ws.send(JSON.stringify({type:'result',id:job.id,result: action === 'stop' ? 'stopped' : 'running'}));
    }
    await vi.waitFor(() => expect(latest().state).toBe('succeeded'));
  } finally {
    AgentJobs.close();
    vi.useRealTimers();
  }
});

it('ждёт подтверждения связи после сна и принимает новое соединение вместо зависшего', async () => {
  const ws = await open(false);
  const initial = once(ws, 'ping');
  ws.send(JSON.stringify({type:'auth',token:secret,managed:true}));
  expect((await initial)[0].toString()).toBe('live');
  const now = Date.now();
  const clock = vi.spyOn(Date,'now').mockReturnValue(now+11_000);
  const probe = once(ws,'ping');
  const next = frame(ws);
  enqueue();
  expect((await probe)[0].toString()).toBe('live');
  expect(latest().state).toBe('queued');
  ws.pong('live');
  const job = await next;
  ws.send(JSON.stringify({type:'result',id:job.id,result:'running'}));
  await vi.waitFor(() => expect(latest().state).toBe('succeeded'));
  clock.mockReturnValue(now+23_000);
  const closed = once(ws,'close');
  await connect();
  await closed;
  expect(AgentJobs.connected(1)).toBe(true);
});

it('будит только нужный агент для обновления без передачи команды в ping', async () => {
  const { enqueueControl } = await import('../src/services/agent-controls.js');
  const { setSetting } = await import('../src/db/index.js');
  const { resetAgentReleaseCache } = await import('../src/services/agent-assets.js');
  const ws = await open();
  const initial = once(ws,'ping');
  ws.send(JSON.stringify({type:'auth',token:secret,managed:false}));
  expect((await initial)[0].toString()).toBe('live');
  db.prepare("UPDATE hosts SET last_seen=?,agent_release='v1.6.0' WHERE id=1").run(new Date().toISOString());
  setSetting('agent_latest_release', 'v1.6.1');
  resetAgentReleaseCache();
  try {
    const ping = once(ws,'ping');
    expect(enqueueControl(1,'update').state).toBe('queued');
    expect((await ping)[0].toString()).toBe('heartbeat');
    expect(AgentJobs.managed(1)).toBe(false);
  } finally {
    setSetting('agent_latest_release', null);
    resetAgentReleaseCache();
  }
});

it.each([
  [false, undefined, 'unverified'],
  [true, {}, 'download'],
  [true, { rustdesk: 'b'.repeat(64) }, 'download'],
  [false, { rustdesk: 'b'.repeat(64) }, 'outdated'],
  [false, { rustdesk: 'a'.repeat(64) }, 'ready'],
] as const)('проверяет доступность исполнителя до задания, автоматический режим %s, данные %j', async (autoPlugins,workerPins,expected) => {
  const ws = await open();
  ws.send(JSON.stringify({ type:'auth',token:secret,managed:true,pluginTasks:['rustdesk'],autoPlugins,workerPins }));
  expect(await frame(ws)).toEqual({type:'ready',hostId:1});
  expect(AgentJobs.workerStatus(1,'rustdesk','a'.repeat(64))).toBe(expected);
  expect(AgentJobs.workerStatus(1,'other','a'.repeat(64))).toBe('not_allowed');
  if (expected==='outdated') {
    await expect(AgentJobs.task(1,serverId,'rustdesk','inspect',{},()=>true,'a'.repeat(64))).rejects.toMatchObject({status:409});
    expect(AgentJobs.list(1)).toEqual([]);
  }
  ws.terminate();
});
