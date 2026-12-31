import { createHash, randomBytes } from 'node:crypto';
import type { Application } from 'express';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { AgentJobs } from '../src/services/agent-jobs.js';
import { acceptHeartbeat, issueInvitation, enrollAgent } from '../src/services/agents.service.js';
import { PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { SshService, type SshExecFn } from '../src/services/ssh.service.js';
import { insertServer, getServer } from './helpers/db.js';
import { createAdminApi, type TestEnv } from './helpers/api.js';
import { startTestServer } from './test-app.js';

const mockAgentRelease = 'v1.6.0';
vi.mock('../src/services/agent-assets.js', () => ({
  AGENT_MIN_RELEASE: 'v1.6.0',
  isSupportedAgentRelease: (tag: unknown) => typeof tag === 'string' && /^v1\.(\d+)\.\d+$/.test(tag) && Number(tag.split('.')[1]) >= 6,
  getAgentRelease: () => mockAgentRelease,
  refreshAgentRelease: vi.fn(async () => mockAgentRelease),
  agentFilePath: (name: string) => process.env.VELAFALL_DATA_DIR! + '/' + name,
  getServingAgentFile: (name: string) => process.env.VELAFALL_DATA_DIR! + '/' + name,
  ensureAgentAssets: async () => ({ release: mockAgentRelease, dir: process.env.VELAFALL_DATA_DIR! }),
}));

let env: TestEnv;
let api: ReturnType<typeof createAdminApi>['api'];
const tls = {'X-Forwarded-Proto':'https'};
const panelUrl = 'https://panel.example.org';
const path = (id: number) => '/api/hosts/convert/' + id;
const start = (id: number) => api(path(id),'POST',{panelUrl},tls);
const status = async (id: number) => (await api(path(id),'GET',undefined,tls)).body;
const ok = (stdout = '') => ({code:0,stdout,stderr:''});
const secret = () => randomBytes(32).toString('hex');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const mockShell = (exec: SshExecFn) => vi.spyOn(SshService,'withConnection').mockImplementation((_c,fn) => fn(exec));

beforeAll(async () => {
  initDatabase();
  env = await startTestServer();
  (env.server.listeners('request')[0] as Application).set('trust proxy','loopback');
  api = createAdminApi(env,'conversion').api;
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = process.env.VELAFALL_DATA_DIR!;
  writeFileSync(join(dir, 'install.sh'), '#!/usr/bin/env bash\necho install\n');
  writeFileSync(join(dir, 'install.ps1'), '# install\n');
  writeFileSync(join(dir, 'linux-amd64'), 'linux-test');
  writeFileSync(join(dir, 'linux-arm64'), 'linux-test-arm');
  writeFileSync(join(dir, 'windows-amd64.exe'), 'windows-test');
  writeFileSync(join(dir, 'windows-arm64.exe'), 'windows-test-arm');
  for (const id of ['amneziawg','vless-reality']) {
    db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official','1.0.0',?)")
      .run(id, JSON.stringify({id,version:'1.0.0',kind:'runtime'}));
  }
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => env.close());

it('требует сеанс администратора, HTTPS, локальный сервер, SSH и корректный адрес', async () => {
  const id = insertServer();
  const ssh = mockShell(async () => ok());
  expect((await api(path(id),'POST',{panelUrl})).status).toBe(403);
  expect((await api(path(id),'POST',{panelUrl},{...tls,Authorization:''})).status).toBe(401);
  expect((await api(path(id),'POST',{panelUrl:'https://panel.example.org/;echo'},tls)).status).toBe(400);
  expect((await start(insertServer({sshPassword:null}))).status).toBe(409);
  expect((await start(999999)).status).toBe(404);
  expect((await start(id)).status).toBe(409);
  expect(ssh).not.toHaveBeenCalled();
});

for (const [protocol,pluginId] of [['awg','amneziawg'],['vless','vless-reality']]) {
  it('переводит ' + protocol + ' только после подтверждения исполнителя и сохраняет ключи', async () => {
    const id = insertServer({sshUser:'deploy'});
    db.prepare('UPDATE vpn_nodes SET protocol=? WHERE id=?').run(protocol,id);
    const before = getServer(id);
    vi.spyOn(PluginRuntime,'agentProtocol').mockImplementation(key => key === pluginId ? protocol : undefined);
    vi.spyOn(AgentJobs,'connected').mockReturnValue(true);
    vi.spyOn(AgentJobs,'managed').mockReturnValue(true);
    const supports = vi.spyOn(AgentJobs,'supports').mockReturnValue(false);
    const commands: string[] = [];
    let token = '';
    let hostId = 0;
    const ssh = mockShell(async (command,options) => {
      commands.push(command);
      if (command.includes('agent.json')) return ok('new\n');
      if (command.includes('--token-stdin')) {
        token = (typeof options === 'object' && options.input || '').trim();
        hostId = enrollAgent({token,secret:secret(),hostname:'test'}).id;
      }
      return ok();
    });
    expect((await start(id)).status).toBe(202);
    await vi.waitFor(() => expect(commands.some(cmd => cmd.includes('enable-plugin'))).toBe(true));
    expect((await start(id)).status).toBe(409);
    expect((await status(id)).state).toBe('running');
    expect(getServer(id)).toEqual(before);
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(commands.join(' ')).not.toContain(token);
    expect(commands.join(' ')).toContain('--management');
    expect(commands.at(-1)).toContain('sudo -n /usr/local/bin/velafall-agent-helper enable-plugin');
    expect(commands.at(-1)).toContain(pluginId);
    supports.mockReturnValue(true);
    await vi.waitFor(async () => expect((await status(id)).state).toBe('succeeded'), {timeout:3000});
    expect(getServer(id)).toEqual({...before,host_id:hostId,agent_plugin_id:pluginId});
    expect((await api('/api/servers/'+id)).body.agent_managed).toBe(true);
    expect((await start(id)).status).toBe(409);
    expect(ssh).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT * FROM agent_invitations WHERE token_hash=?').get(hash(token))).toBeUndefined();
  });
}

it('после сбоя переиспользует регистрацию той же машины, не раскрывает вывод и не создаёт дубликат', async () => {
  const id = insertServer({status:'uninstalled',deployedPort:null});
  const before = getServer(id);
  const key = secret();
  let hostId = 0;
  let registered = 0;
  const connected = vi.spyOn(AgentJobs,'connected').mockReturnValue(false);
  vi.spyOn(AgentJobs,'managed').mockReturnValue(true);
  mockShell(async (command,options) => {
    if (command.includes('agent.json')) return ok(hostId ? hostId + ' ' + hash(key) : 'new');
    if (command.includes('--token-stdin')) {
      registered++;
      hostId = enrollAgent({token:(typeof options === 'object' && options.input || '').trim(),secret:key,hostname:'test'}).id;
      return ok();
    }
    return {code:1,stdout:key,stderr:key};
  });
  await start(id);
  await vi.waitFor(async () => expect((await status(id)).state).toBe('failed'));
  expect(JSON.stringify(await status(id))).not.toContain(key);
  expect(getServer(id)).toEqual(before);
  db.prepare('UPDATE hosts SET management_enabled=1 WHERE id=?').run(hostId);
  connected.mockReturnValue(true);
  expect((await start(id)).status).toBe(202);
  await vi.waitFor(async () => expect((await status(id)).state).toBe('succeeded'));
  expect(getServer(id)).toEqual({...before,host_id:hostId});
  expect(registered).toBe(1);
});

it('не принимает чужую регистрацию с совпадающим идентификатором', async () => {
  const id = insertServer({status:'uninstalled',deployedPort:null});
  const before = getServer(id);
  const exec = vi.fn(async () => ok('1 ' + secret()));
  mockShell(exec);
  expect((await start(id)).status).toBe(202);
  await vi.waitFor(async () => expect((await status(id)).state).toBe('failed'));
  expect(getServer(id)).toEqual(before);
  expect(exec).toHaveBeenCalledTimes(1);
});

it('включает автоматическое управление плагинами только по явному флагу и без enable-plugin', async () => {
  const id = insertServer({sshUser:'deploy'});
  db.prepare('UPDATE vpn_nodes SET protocol=? WHERE id=?').run('awg', id);
  const before = getServer(id);
  vi.spyOn(PluginRuntime,'agentProtocol').mockImplementation(key => key === 'amneziawg' ? 'awg' : undefined);
  const connected = vi.spyOn(AgentJobs,'connected').mockReturnValue(false);
  const managed = vi.spyOn(AgentJobs,'managed').mockReturnValue(false);
  vi.spyOn(AgentJobs,'supports').mockReturnValue(true);
  const automatic = vi.spyOn(AgentJobs,'automatic').mockReturnValue(false);
  const commands: string[] = [];
  let hostId = 0;
  mockShell(async (command, options) => {
    commands.push(command);
    if (command.includes('agent.json')) return ok('new\n');
    if (command.includes('--token-stdin')) {
      hostId = enrollAgent({token:(typeof options === 'object' && options.input || '').trim(),secret:secret(),hostname:'test'}).id;
    }
    return ok();
  });
  expect((await api(path(id),'POST',{panelUrl,automatic:true},tls)).status).toBe(202);
  await vi.waitFor(() => expect(commands.some(cmd => cmd.includes('--management --plugins'))).toBe(true));
  expect(commands).toContain('test -x /usr/bin/python3');
  expect(commands.find(cmd => cmd.includes('--token-stdin'))).not.toContain('--plugins');
  expect(commands.join(' ')).not.toContain('enable-plugin');
  expect((await status(id)).state).toBe('running');
  connected.mockReturnValue(true);
  managed.mockReturnValue(true);
  automatic.mockReturnValue(true);
  await vi.waitFor(async () => expect((await status(id)).state).toBe('succeeded'), {timeout:5000});
  expect(getServer(id)).toEqual({...before,host_id:hostId,agent_plugin_id:'amneziawg'});
});

it('дополняет уже подключённый ручной хост автоматическим режимом', async () => {
  const key = secret();
  const { id: hostId } = enrollAgent({token:issueInvitation('Manual').token,secret:key,hostname:'manual'});
  db.prepare('UPDATE hosts SET management_enabled=1 WHERE id=?').run(hostId);
  const id = insertServer({sshUser:'deploy'});
  db.prepare('UPDATE vpn_nodes SET protocol=?,host_id=? WHERE id=?').run('awg',hostId,id);
  const before = getServer(id);
  vi.spyOn(PluginRuntime,'agentProtocol').mockImplementation(plugin => plugin === 'amneziawg' ? 'awg' : undefined);
  vi.spyOn(AgentJobs,'connected').mockReturnValue(true);
  vi.spyOn(AgentJobs,'managed').mockReturnValue(true);
  vi.spyOn(AgentJobs,'supports').mockReturnValue(true);
  const automatic = vi.spyOn(AgentJobs,'automatic').mockReturnValue(false);
  const commands: string[] = [];
  mockShell(async command => {
    commands.push(command);
    if (command.includes('agent.json')) return ok(hostId + ' ' + hash(key));
    return ok();
  });
  expect((await api(path(id),'POST',{panelUrl,automatic:true},tls)).status).toBe(202);
  await vi.waitFor(() => expect(commands.some(cmd => cmd.includes('--management --plugins'))).toBe(true));
  expect(commands.join(' ')).not.toContain('enable-plugin');
  expect((await status(id)).state).toBe('running');
  automatic.mockReturnValue(true);
  await vi.waitFor(async () => expect((await status(id)).state).toBe('succeeded'), {timeout:5000});
  expect(getServer(id)).toEqual({...before,agent_plugin_id:'amneziawg'});
});

it('без флага сохраняет ручной режим и не проверяет Python 3 без исполнителя', async () => {
  const id = insertServer({status:'uninstalled',deployedPort:null});
  const before = getServer(id);
  const connected = vi.spyOn(AgentJobs,'connected').mockReturnValue(false);
  const commands: string[] = [];
  let hostId = 0;
  mockShell(async (command, options) => {
    commands.push(command);
    if (command.includes('agent.json')) return ok('new\n');
    if (command.includes('--token-stdin')) {
      hostId = enrollAgent({token:(typeof options === 'object' && options.input || '').trim(),secret:secret(),hostname:'test'}).id;
    }
    return ok();
  });
  expect((await start(id)).status).toBe(202);
  await vi.waitFor(() => expect(commands.some(cmd => cmd.includes('--management'))).toBe(true));
  const manage = commands.find(cmd => cmd.includes('--management'))!;
  expect(manage).not.toContain('--plugins');
  expect(manage).not.toContain('--updates');
  expect(commands).not.toContain('test -x /usr/bin/python3');
  db.prepare('UPDATE hosts SET management_enabled=1 WHERE id=?').run(hostId);
  connected.mockReturnValue(true);
  await vi.waitFor(async () => expect((await status(id)).state).toBe('succeeded'), {timeout:5000});
  expect(getServer(id)).toEqual({...before,host_id:hostId});
});

it('при automatic без исполнителя тоже проверяет Python 3', async () => {
  const id = insertServer({status:'uninstalled',deployedPort:null});
  const connected = vi.spyOn(AgentJobs,'connected').mockReturnValue(false);
  const commands: string[] = [];
  let hostId = 0;
  mockShell(async (command, options) => {
    commands.push(command);
    if (command.includes('agent.json')) return ok('new\n');
    if (command.includes('--token-stdin')) {
      hostId = enrollAgent({token:(typeof options === 'object' && options.input || '').trim(),secret:secret(),hostname:'test'}).id;
    }
    return ok();
  });
  expect((await api(path(id),'POST',{panelUrl,automatic:true},tls)).status).toBe(202);
  await vi.waitFor(() => expect(commands.some(cmd => cmd.includes('--management --plugins'))).toBe(true));
  expect(commands).toContain('test -x /usr/bin/python3');
  db.prepare('UPDATE hosts SET management_enabled=1,auto_plugins=1 WHERE id=?').run(hostId);
  connected.mockReturnValue(true);
  await vi.waitFor(async () => expect((await status(id)).state).toBe('succeeded'), {timeout:5000});
});

it('отклоняет automatic не булева типа без обращения к SSH', async () => {
  const id = insertServer();
  const ssh = mockShell(async () => ok());
  for (const automatic of ['true', 1, null]) {
    expect((await api(path(id),'POST',{panelUrl,automatic},tls)).status).toBe(400);
  }
  expect(ssh).not.toHaveBeenCalled();
});

function legacy(windows=false, version='1.4.0', agentRelease?: string) {
  const key = secret();
  const {id} = enrollAgent({token:issueInvitation('Legacy').token,secret:key,hostname:'legacy'});
  const serverId = insertServer({sshUser:'deploy'});
  db.prepare('UPDATE servers SET host_id=? WHERE id=?').run(id,serverId);
  const metrics = {hostname:'legacy',platform:windows?'windows':'linux',version,arch:'amd64',
    uptimeSeconds:1,memoryTotalBytes:100,memoryAvailableBytes:30,diskTotalBytes:200,diskFreeBytes:50,load1:windows?null:0};
  acceptHeartbeat(key,{...metrics,...(agentRelease?{update:{release:agentRelease,state:'idle'}}:{})});
  const url = '/api/hosts/'+id+'/ssh-upgrade';
  const input = {panelUrl,serverId,confirm:true};
  const get = async () => (await api('/api/hosts')).body.find((h:{id:number})=>h.id===id);
  return {id,serverId,key,get,url,input,start:()=>api(url,'POST',input,{...tls,'X-Forwarded-For':`198.51.100.${id}`}),
    confirm:()=>acceptHeartbeat(key,{...metrics,version:'1.6.0',update:{release:mockAgentRelease,state:'idle'}})};
}

for (const [windows, version, oldRelease] of [[false,'1.4.0',undefined],[true,'1.4.0',undefined],[false,'1.5.1','v0.3.53'],[true,'1.5.1','v0.3.53']] as const) {
  it('обновляет ' + version + ' по привязанному SSH с подтверждением службы '+(windows?'Windows':'Linux'),async()=>{
    const h = legacy(windows, version, oldRelease);
    const before = getServer(h.serverId);
    const commands:string[] = [];
    let release!:()=>void;
    const wait = new Promise<void>(resolve=>{release=resolve;});
    const ssh = mockShell(async (command,options)=>{
      const input = typeof options === 'object' ? options.input : undefined;
      commands.push(input ?? command);
      if (commands.length===1) return ok(h.id+' '+hash(h.key)+'\n');
      await wait;
      return ok();
    });
    expect((await h.get()).sshUpgrade).toMatchObject({serverIds:[h.serverId],state:'idle'});
    expect((await h.start()).status).toBe(202);
    await vi.waitFor(()=>expect(commands).toHaveLength(2));
    expect((await h.start()).status).toBe(409);
    expect(ssh).toHaveBeenCalledTimes(1);
    expect(ssh.mock.calls[0][0].username).toBe('deploy');
    expect(commands[0]).toContain('agent.json');
    expect(commands[1]).toContain(windows?' -Updates':' --upgrade --updates');
    expect(commands[1]).toContain(windows?'SHA256':'sha256sum');
    expect(commands.join(' ')).not.toMatch(/--token-stdin|--management|-Plugins|--plugins/);
    expect(commands.join(' ')).not.toContain(h.key);
    release();
    await vi.waitFor(async()=>expect((await h.get()).sshUpgrade.message).toMatch(/Ожидание/));
    h.confirm();
    await vi.waitFor(async()=>expect((await h.get()).sshUpgrade.state).toBe('succeeded'));
    expect((await h.get()).update.release).toBe(mockAgentRelease);
    expect(getServer(h.serverId)).toEqual(before);
    expect((await h.start()).status).toBe(409);
  });
}

it('не пробует SSH без подтверждения, при посторонней привязке, занятом хосте или отсутствии доступа',async()=>{
  const h = legacy();
  const ssh = mockShell(async()=>ok());
  expect((await api(h.url,'POST',h.input)).status).toBe(403);
  expect((await api(h.url,'POST',h.input,{...tls,Authorization:''})).status).toBe(401);
  for(const field of [{confirm:false},{command:'extra'},{panelUrl:'http://panel.invalid'}]) {
    expect((await api(h.url,'POST',{...h.input,...field},tls)).status).toBe(400);
  }
  expect((await api(h.url,'POST',{...h.input,serverId:insertServer()},tls)).status).toBe(409);
  db.prepare('UPDATE hosts SET agent_updating=1 WHERE id=?').run(h.id);
  expect((await h.start()).status).toBe(409);
  db.prepare('UPDATE hosts SET agent_updating=0 WHERE id=?').run(h.id);
  db.prepare('UPDATE servers SET ssh_password=NULL,ssh_key=NULL WHERE id=?').run(h.serverId);
  expect((await h.get()).sshUpgrade).toBeUndefined();
  expect((await h.start()).status).toBe(409);
  expect(ssh).not.toHaveBeenCalled();
});

it('при несовпадении регистрации, смене привязки и сбое SSH не устанавливает агент и не выдаёт диагностику',async()=>{
  for (const mode of ['registration','link','error']) {
    const h=legacy();
    let calls=0;
    const ssh=mockShell(async()=>{
      calls++;
      if(mode==='error') throw new Error(h.key);
      if(mode==='link') db.prepare('UPDATE servers SET host_id=NULL WHERE id=?').run(h.serverId);
      return ok(h.id+' '+hash(mode==='registration'?secret():h.key));
    });
    expect((await h.start()).status).toBe(202);
    await vi.waitFor(async()=>expect((await h.get()).sshUpgrade.state).toBe('failed'));
    expect(JSON.stringify(await h.get())).not.toContain(h.key);
    expect(calls).toBe(1);
    ssh.mockRestore();
  }
});
