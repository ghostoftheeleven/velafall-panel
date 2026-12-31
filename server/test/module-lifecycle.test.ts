import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import '../src/features/official.js';
import { db, initDatabase } from '../src/db/index.js';
import { createPanelApp } from '../src/app.js';
import { AuthService } from '../src/services/auth.service.js';
import { PluginRuntime, pluginsDir } from '../src/services/plugin-runtime.service.js';
import { clientModule, restoreModules, unloadModules } from '../src/plugins/modules.js';
import { OFFICIAL_CATALOG, type PluginModuleSpec } from '../src/plugins/official-catalog.js';
import { validateManifest } from '../src/services/plugin-manifest.js';
import * as net from '../src/utils/outbound-fetch.js';

const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const assets = new Map<string,Buffer>();
const root = process.env.VELAFALL_TEST_PLUGINS!;

// Exercise the same public routes, validator, bundle loader and database as a release.
// Simulate two immutable revisions. Only the transport to the remote store is mocked.
function revision(id: string, version: string, release: number) {
  const pkg = structuredClone(OFFICIAL_CATALOG.plugins.find(p => p.id === id)!);
  const base = 'https://raw.githubusercontent.com/ghostoftheeleven/velafall-plugins/' + String(release).repeat(40) + '/';
  pkg.version = version;
  const runtime = pkg.runtime!;
  const module: PluginModuleSpec = JSON.parse(readFileSync(join(root,'shared/modules/vpn/module.json'),'utf8'));
  module.version = '1.0.' + release;
  for (const kind of ['client','server'] as const) {
    for (const [spec, prefix] of [[runtime, 'plugins/' + id], [module,'shared/modules/vpn']] as const) {
      const file = prefix + '/' + kind + '.mjs';
      const data = Buffer.concat([readFileSync(join(root,file)),Buffer.from('\n// revision ' + release + '\n')]);
      spec[`${kind}_url`] = base + file;
      spec[`${kind}_sha256`] = hash(data);
      assets.set(base+file,data);
    }
  }
  runtime.module = module;
  return validateManifest(pkg, true);
}

it('установка, обновление, неудачная загрузка, откат, перенос и выгрузка без пересборки', async () => {
  initDatabase();
  const v1 = revision('vless-reality','7.0.0',1);
  const v2 = revision('vless-reality','7.1.0',2);
  const awg = revision('amneziawg','7.0.0',1);
  const offer = (plugin: typeof v1) => db.prepare("UPDATE plugin_repos SET cached_catalog=? WHERE id='official'")
    .run(JSON.stringify({plugins:[plugin,awg]}));
  offer(v1);
  const source = vi.spyOn(net, 'outboundFetch').mockImplementation(async url => {
    const data = assets.get(String(url));
    if (!data) throw new Error('Unlisted asset');
    return new Response(new Uint8Array(data));
  });
  const server = createPanelApp(undefined, () => false).listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('Missing port');
    const pwd = randomUUID();
    AuthService.resetAdmin('module_admin',pwd);
    const token = AuthService.login('module_admin',pwd)!.token;
    const call = async (path:string,method='GET',body?:unknown,expected=200) => {
      const res = await fetch('http://127.0.0.1:' + addr.port + path,{method,
        headers:{Authorization:'Bearer ' + token,'Content-Type':'application/json'},body:JSON.stringify(body)});
      const text = await res.text();
      expect(res.status,method+' '+path+' '+(res.ok ? '' : text.slice(0,160))).toBe(expected);
      return res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
    };
    await call('/api/subscribers','GET',undefined,404);
    expect(await call('/api/settings')).toEqual({public_url:''});
    await call('/api/settings','PUT',{client_dns:'9.9.9.9'},409);
    expect((await call('/api/settings/openapi.json')).paths['/api/subscribers']).toBeUndefined();
    const machine = await call('/api/servers','POST',{name:'Host',host:'a.invalid',ssh_password:randomUUID()},201);
    expect(machine.protocol).toBeNull();
    expect(db.prepare('SELECT * FROM vpn_profiles').get()).toBeUndefined();
    await call('/api/plugins/vless-reality/install','POST');
    expect((await call('/api/settings/openapi.json')).paths['/api/subscribers']).toBeDefined();
    expect(await call('/api/settings','PUT',{client_dns:'9.9.9.9',client_mtu:1300})).toMatchObject({client_mtu:1300,client_dns:'9.9.9.9'});
    expect(await call('/api/metrics')).toContain('velafall_subscribers');
    await call('/api/servers/awg-signature','POST',{},404);
    await call('/api/servers/'+machine.id+'/clients','POST',{},404);
    await call('/api/servers/'+machine.id,'PUT',{protocol:'awg'},409);
    expect(clientModule()?.owners).toEqual(['vless-reality']);
    const vless = await call('/api/servers/'+machine.id,'PUT',{protocol:'vless'});
    expect(vless).toMatchObject({protocol:'vless',awg_port:443});
    expect(vless).not.toHaveProperty('server_private_key');
    const profile = () => db.prepare('SELECT * FROM vpn_profiles WHERE server_id=?').get(machine.id)!;
    const before = profile();
    expect(before.server_private_key).toBeTruthy();
    await call('/api/plugins/amneziawg/install','POST');
    expect(clientModule()?.owners).toEqual(['amneziawg','vless-reality']);
    const second = await call('/api/servers','POST',{name:'B',host:'b.invalid',protocol:'awg',ssh_password:randomUUID()},201);
    expect(second.awg_port).toBe(51820);
    const subscription = await call('/api/subscribers','POST',{name:'customer',server_ids:[]},201);
    const path = '/sub/' + subscription.token;
    await call(path);
    await call('/api/p/amneziawg/summary');
    const initial = (await call('/api/plugins')).module;
    expect(hash(await call('/plugin-modules/'+initial.digest))).toBe(initial.digest);
    await call('/plugin-modules/' + '0'.repeat(64), 'GET', undefined, 404);

    offer(v2);
    const url = v2.runtime!.module!.client_url;
    const data = assets.get(url)!;
    assets.set(url, Buffer.from('not the published bytes'));
    await call('/api/plugins/vless-reality/install','POST',undefined,502);
    expect(clientModule()).toEqual(initial);
    expect((await call('/api/plugins/vless-reality')).installed_version).toBe(v1.version);
    await call(path);
    assets.set(url,data);
    await call('/api/plugins/vless-reality/install','POST');
    expect(clientModule()?.digest).toBe(hash(data));
    expect((await call('/api/plugins/vless-reality')).installed_version).toBe(v2.version);
    expect(profile()).toEqual(before);
    source.mockClear().mockRejectedValue(new Error('offline'));
    await call('/api/plugins/vless-reality/rollback','POST',{version:v1.version});
    expect(clientModule()).toEqual(initial);
    await call('/api/plugins/amneziawg','DELETE');
    const renamed = await call('/api/servers/'+second.id,'PUT',{name:'Still managed'});
    expect(renamed).toMatchObject({name:'Still managed',profile_unavailable:true});
    await call('/api/servers/'+second.id+'/clients','POST',{},409);
    await call('/api/servers/'+second.id,'PUT',{awg_port:50000},409);
    expect(clientModule()?.owners).toEqual(['vless-reality']);
    await call('/api/plugins/vless-reality','DELETE',undefined,409);
    await PluginRuntime.unloadPlugin('vless-reality');
    unloadModules();
    await call('/api/subscribers','GET',undefined,404);
    expect(await call('/api/settings')).toEqual({public_url:''});
    rmSync(pluginsDir,{recursive:true,force:true});
    rmSync(join(process.env.VELAFALL_DATA_DIR!, 'modules'),{recursive:true,force:true});
    await restoreModules();
    await PluginRuntime.loadAllInstalled();
    await call(path);
    expect(PluginRuntime.hasLoadedServer('vless-reality')).toBe(true);
    expect(await call('/api/settings')).toMatchObject({client_mtu:1300,client_dns:'9.9.9.9'});
    expect(source).not.toHaveBeenCalled();

    // Losing the only verified copy of a module does not block the rest of the service.
    await PluginRuntime.unloadPlugin('vless-reality');
    db.prepare('UPDATE plugin_module_cache SET content=? WHERE digest=?')
      .run(Buffer.from('corrupt'), v1.runtime!.module!.client_sha256);
    rmSync(join(process.env.VELAFALL_DATA_DIR!, 'modules'),{recursive:true,force:true});
    await restoreModules();
    expect((await call('/api/plugins/vless-reality')).module_unavailable).toBe(true);
    expect((await call('/api/servers')).length).toBe(2);
    await call('/api/plugins/vless-reality','DELETE',undefined,409);
    expect(clientModule()).toBeUndefined();
    offer(v1);
    source.mockImplementation(async url => new Response(new Uint8Array(assets.get(String(url))!)));
    await call('/api/plugins/vless-reality/install','POST');
    expect((await call('/api/plugins/vless-reality')).module_unavailable).toBeUndefined();
    await call(path);
    expect(profile()).toEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    server.close();
    await once(server,'close');
    await PluginRuntime.shutdown();
    source.mockRestore();
  }
}, 30_000);
