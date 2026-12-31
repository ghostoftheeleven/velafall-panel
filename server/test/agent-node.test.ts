import { randomBytes } from 'node:crypto';
import type { Application } from 'express';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { AgentJobs } from '../src/services/agent-jobs.js';
import { PluginRuntime } from '../src/services/plugin-runtime.service.js';
import { createAdminApi, type TestEnv } from './helpers/api.js';
import { getServer, insertServer } from './helpers/db.js';
import { startTestServer } from './test-app.js';

let env: TestEnv;
let api: ReturnType<typeof createAdminApi>['api'];
const tls = {'X-Forwarded-Proto':'https'};
const url = (id:number) => '/api/hosts/'+id+'/plugin-node';
const prepare = (id:number,pluginId:string,address?:string) => api(url(id),'POST',{pluginId,address,confirm:true},tls);
function host(hostname='homebase') {
  return Number(db.prepare('INSERT INTO hosts(name,hostname,secret_hash) VALUES (?,?,?)')
    .run('mypc',hostname,randomBytes(32).toString('hex')).lastInsertRowid);
}
beforeAll(async()=>{
  initDatabase();
  env = await startTestServer();
  (env.server.listeners('request')[0] as Application).set('trust proxy','loopback');
  api = createAdminApi(env,'agent-node').api;
  for (const id of ['sirena','rustdesk','adguard-home','stalwart-mail','privatebin','librespeed','midnight-protocol','caddy-manager','amneziawg','vless-reality']) {
    const kind = ['privatebin','librespeed'].includes(id) ? 'docker-service' : 'runtime';
    db.prepare("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES (?,'official','9.0.0',?)")
      .run(id,JSON.stringify({id,version:'9.0.0',kind,permissions:['ssh']}));
  }
});
afterEach(()=>vi.restoreAllMocks());
afterAll(async()=>env.close());

it('переиспользует одну запись без SSH и запроса внешнего адреса для семи сервисов',async()=>{
  vi.spyOn(AgentJobs,'supports').mockReturnValue(true);
  const id = host();
  const first = await prepare(id,'sirena');
  expect(first.status).toBe(200);
  const {serverId}=first.body;
  expect(first.body).toEqual({serverId:expect.any(Number)});
  expect(getServer(serverId)).toMatchObject({name:'mypc',host:'homebase',host_id:id,ssh_key:null,ssh_password:null,
    protocol:'',awg_port:0,server_private_key:null,preshared_key:null,container_name:''});
  for (const plugin of ['sirena','adguard-home','stalwart-mail','privatebin','librespeed','midnight-protocol','caddy-manager']) {
    expect((await prepare(id,plugin)).body).toEqual({serverId});
  }
  expect(db.prepare('SELECT * FROM agent_service_bindings WHERE host_id=?').all(id)).toHaveLength(7);
  const second = host();
  const other = await prepare(second,'sirena');
  expect(other.status).toBe(200);
  expect(getServer(other.body.serverId)).toMatchObject({host_id:second,host:'agent-'+second+'.invalid'});
});

it('требует адрес для VPN и RustDesk только при первом назначении и сохраняет транспорт',async()=>{
  vi.spyOn(AgentJobs,'supports').mockReturnValue(true);
  vi.spyOn(PluginRuntime,'agentProtocol').mockImplementation(id=>id==='amneziawg'?'awg':id==='vless-reality'?'vless':undefined);
  const id=host();
  for (const plugin of ['rustdesk','amneziawg','vless-reality']) {
    expect((await prepare(id,plugin)).status).toBe(400);
    expect((await prepare(id,plugin,'bad/host')).status).toBe(400);
    const created=await prepare(id,plugin,'vpn.example.org');
    expect(created.status).toBe(200);
    expect((await prepare(id,plugin)).body).toEqual(created.body);
    expect((await prepare(id,plugin,'other.example.org')).status).toBe(409);
  }
  expect(db.prepare('SELECT * FROM server_records WHERE host_id=?').all(id)).toHaveLength(2);
  expect(db.prepare('SELECT * FROM agent_service_bindings WHERE host_id=?').all(id)).toHaveLength(1);
});

it('не заменяет доступ SSH и не ставит поверх работающей службы',async()=>{
  vi.spyOn(AgentJobs,'supports').mockReturnValue(true);
  const id=host();
  const ssh=insertServer();
  db.prepare('UPDATE servers SET host_id=? WHERE id=?').run(id,ssh);
  const before=getServer(ssh);
  const targets=vi.spyOn(PluginRuntime,'agentTargets').mockImplementation(plugin=>plugin==='sirena'?['velafall-sirena']:[]);
  expect((await prepare(id,'sirena')).status).toBe(409);
  targets.mockReturnValue([]);
  const created=await prepare(id,'sirena');
  expect(created.status).toBe(200);
  expect(created.body.serverId).not.toBe(ssh);
  expect(getServer(ssh)).toEqual(before);
});

it('отклоняет запросы без HTTPS, сеанса, подтверждения и связи, откатывает потерю исполнителя',async()=>{
  const id=host();
  const data={pluginId:'sirena',confirm:true};
  expect((await api(url(id),'POST',data)).status).toBe(403);
  expect((await api(url(id),'POST',data,{...tls,Authorization:''})).status).toBe(401);
  expect((await api(url(id),'POST',{...data,confirm:false},tls)).status).toBe(400);
  expect((await api(url(id),'POST',{...data,serverId:1},tls)).status).toBe(400);
  expect((await prepare(id,'sirena')).status).toBe(409);
  let live=true;
  vi.spyOn(AgentJobs,'supports').mockImplementation((_host,plugin)=>{
    if (plugin!=='sirena' || !live) return false;
    live=false;
    return true;
  });
  expect((await prepare(id,'sirena')).status).toBe(409);
  expect(db.prepare('SELECT * FROM server_records WHERE host_id=?').all(id)).toEqual([]);
  db.prepare('UPDATE hosts SET revoked_at=? WHERE id=?').run(new Date().toISOString(),id);
  expect((await prepare(id,'sirena')).status).toBe(404);
});

it('не присваивает адрес VPN другого хоста и блокирует установку во время обновления',async()=>{
  vi.spyOn(AgentJobs,'supports').mockReturnValue(true);
  vi.spyOn(PluginRuntime,'agentProtocol').mockImplementation(id=>id==='amneziawg'?'awg':undefined);
  const a=host(), b=host();
  const address='edge.example.org';
  const first=await prepare(a,'amneziawg',address);
  expect(first.status).toBe(200);
  expect((await prepare(b,'amneziawg',address)).status).toBe(409);
  expect(getServer(first.body.serverId)).toMatchObject({host_id:a,agent_plugin_id:'amneziawg'});
  db.prepare('UPDATE hosts SET agent_updating=1 WHERE id=?').run(b);
  expect((await prepare(b,'sirena')).status).toBe(409);
  expect(db.prepare('SELECT * FROM server_records WHERE host_id=?').all(b)).toEqual([]);
});

it('повторяет незавершённую первую установку Docker на прежней записи', async () => {
  vi.spyOn(AgentJobs,'supports').mockReturnValue(true);
  const id = host();
  const first = await prepare(id,'privatebin');
  db.prepare("INSERT INTO server_plugin_instances(server_id,plugin_id,container_name,status) VALUES (?,'privatebin','privatebin','error')").run(first.body.serverId);
  expect((await prepare(id,'privatebin')).body).toEqual(first.body);
  db.prepare("UPDATE server_plugin_instances SET published_port=8088 WHERE server_id=?").run(first.body.serverId);
  expect((await prepare(id,'privatebin')).status).toBe(409);
});
