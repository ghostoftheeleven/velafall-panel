import { afterEach, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { profileColumns } from '../src/db/profile-migration.js';
import { insertServer, insertClient, insertSubscriber } from './helpers/db.js';
import { preflightModules } from '../src/plugins/modules.js';
import * as bundles from '../src/plugins/bundles.js';

afterEach(() => vi.restoreAllMocks());

it('проверяет доступность до миграции, откатывает неудачный перенос и сохраняет старые данные при повторе', async () => {
  initDatabase(58);
  const a = insertServer({ name:'A', host:'same.test', awgPort:52987, deployedPort:52984 });
  const b = insertServer({ name:'B', host:'same.test', awgPort:443, deployedPort:443 });
  const draft = insertServer({ status:'uninstalled', deployedPort:null });
  const sub = insertSubscriber({trafficLimit:123456});
  const peer = insertClient(a, { subscriberId:sub });
  insertClient(b, { subscriberId:sub });
  db.prepare('UPDATE clients SET total_rx=12345678,total_tx=87654321 WHERE id=?').run(peer.id);
  db.prepare(`UPDATE servers SET protocol='vless',subnet='',xray_transport='xhttp',cdn_key='opaque',
    reality_sni='site.test',cdn_domain='domain.test',applied_baseline='{}',last_peer_sync='2026-03-16' WHERE id=?`).run(b);
  db.exec("INSERT INTO hosts(name,hostname) VALUES ('Host','local.test')");
  db.prepare("UPDATE servers SET host_id=1,agent_plugin_id='amneziawg',needs_sync=1,tags='[\"lab\"]' WHERE id=?").run(a);
  db.prepare("INSERT INTO agent_service_bindings VALUES (?,'amneziawg',1)").run(a);
  const machine = db.prepare(`INSERT INTO servers(name,host,protocol,awg_port,subnet,container_name,iface,conf_path,awg_tool)
    VALUES ('Plain','same.test','',0,'','','','','')`).run().lastInsertRowid;
  const snapshot = (table: string) => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
  const records = snapshot('servers');
  const related = ['clients','subscribers','hosts','agent_service_bindings'];
  const relations = related.map(snapshot);
  const version = () => db.prepare('PRAGMA user_version').get()!.user_version;
  const offline = vi.spyOn(bundles,'downloadVerifiedBundle').mockRejectedValue(new Error('offline'));
  await expect(preflightModules()).rejects.toThrow(/прежняя схема|прежнюю схему/i);
  expect(version()).toBe(58);
  expect(snapshot('servers')).toEqual(records);
  offline.mockRestore();

  // An unrecognized operator view references a field about to be retired.
  db.exec('CREATE VIEW custom_report AS SELECT cdn_key FROM servers');
  expect(() => initDatabase()).toThrow();
  expect(version()).toBe(58);
  expect(snapshot('servers')).toEqual(records);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='vpn_profiles'").get()).toBeUndefined();
  db.exec('DROP VIEW custom_report');
  initDatabase();
  initDatabase();
  expect(version()).toBeGreaterThanOrEqual(59);
  expect(related.map(snapshot)).toEqual(relations);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const hostRow = db.prepare('SELECT * FROM servers WHERE id=?').get(a)!;
  for (const column of profileColumns) expect(hostRow).not.toHaveProperty(column);
  expect(db.prepare('SELECT server_id FROM vpn_profiles ORDER BY server_id').all())
    .toEqual([a,b,draft].map(server_id=>({server_id})));
  for (const old of records.filter(row => row.id !== machine)) {
    expect(db.prepare('SELECT * FROM server_records WHERE id=?').get(old.id)).toEqual(old);
  }
  expect(db.prepare('SELECT * FROM vpn_nodes WHERE id=?').get(machine)).toBeUndefined();
  expect(db.prepare('SELECT plugin_id FROM plugin_module_legacy ORDER BY plugin_id').all())
    .toEqual([{plugin_id:'amneziawg'},{plugin_id:'vless-reality'}]);
  db.prepare("UPDATE vpn_nodes SET name='New',awg_port=53001 WHERE id=?").run(a);
  expect(db.prepare('SELECT name,status FROM servers WHERE id=?').get(a)).toEqual({name:'New',status:'uninstalled'});
  expect(db.prepare('SELECT awg_port,status FROM vpn_profiles WHERE server_id=?').get(a)).toEqual({awg_port:53001,status:'online'});
  expect(() => db.prepare("UPDATE vpn_nodes SET host_id=1,agent_plugin_id='amneziawg' WHERE id=?").run(draft))
    .toThrow(/already assigned/);
  db.prepare("UPDATE vpn_profiles SET agent_plugin_id='amneziawg' WHERE server_id=?").run(draft);
  expect(() => db.prepare('UPDATE servers SET host_id=1 WHERE id=?').run(draft)).toThrow(/already assigned/);
  db.prepare('DELETE FROM servers WHERE id=?').run(draft);
  expect(db.prepare('SELECT server_id FROM vpn_profiles WHERE server_id=?').get(draft)).toBeUndefined();
  expect(db.prepare("INSERT INTO servers(name,host) VALUES('Next','next.test')").run().lastInsertRowid).toBeGreaterThan(Number(machine));
  expect(related.map(snapshot)).toEqual(relations);
});
