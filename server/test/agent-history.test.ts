import '../src/features/network.js';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { db, initDatabase, setSetting } from '../src/db/index.js';
import { listHosts } from '../src/services/agents.service.js';
import { hostUpdates } from '../src/services/agent-controls.js';
import { serviceAgent } from '../src/services/service-workers.js';

const sdk = serviceAgent('sirena', '2.2.0');

beforeAll(() => {
  initDatabase();
  setSetting('agent_latest_release', 'v1.6.1');
  db.exec("INSERT INTO installed_plugins(id,repo_id,version,manifest_json) VALUES ('sirena','official','2.2.0','{}')");
  const host = db.prepare('INSERT INTO hosts(id,name,hostname,agent_release,metrics_json) VALUES(?,?,?,?,?)');
  const control = db.prepare(`INSERT INTO agent_controls(id,host_id,action,state,target,created_at,expires_at,finished_at)
    VALUES(?,?,?,?,?,1,2,?)`);
  for (let id = 1; id <= 12; id++) {
    const platform = id % 2 === 0 ? 'windows' : 'linux';
    host.run(id, 'host-' + id, 'host-' + id, id === 1 ? null : 'v1.6.0', JSON.stringify({ platform }));
    // Ties must be ordered by the insertion id, not the textual command id.
    for (let i = 0; i < 30; i++) control.run(id + '-' + i, id, 'audit', 'succeeded', null, 2);
    control.run(id + '-update', id, 'update', 'failed', 'v1.6.0:2', 2);
  }
  db.exec("UPDATE hosts SET revoked_at='2026-01-01' WHERE id=12");
});

afterEach(() => { vi.restoreAllMocks(); });

it('без агентов с поддержкой обновлений не запрашивает настройки и историю', () => {
  const spy = vi.spyOn(db, 'prepare');
  expect(hostUpdates([]).size).toBe(0);
  expect(hostUpdates([{ id: 1, agent_release: null, agent_updating: 0 }]).size).toBe(0);
  expect(spy).not.toHaveBeenCalled();
});

it('собирает статусы обновлений за два чтения, завершает просроченные задания и сохраняет порядок', () => {
  db.exec(`INSERT INTO agent_controls(id,host_id,action,state,target,created_at,expires_at)
    VALUES('e',2,'update','queued','v1.6.1:4',1,2),('unknown',3,'update','running','v1.6.1:5',1,2)`);
  const spy = vi.spyOn(db, 'prepare');
  const hosts = listHosts().filter(row => row.kind === 'agent');
  expect(hosts).toHaveLength(11);
  expect(hosts[0]).not.toHaveProperty('update');
  expect(hosts[1]).toMatchObject({ update: { latest: 'v1.6.1', requested: 'v1.6.1', state: 'expired', available: true } });
  expect(hosts[2]).toMatchObject({ update: { state: 'unknown' } });
  expect(hosts[3]).toMatchObject({ update: { requested: 'v1.6.0', state: 'failed' } });
  expect(spy.mock.calls.filter(([sql]) => /SELECT.+FROM agent_controls/s.test(sql))).toHaveLength(2);
});

it('выдаёт историю Windows по запросу, исключает обновления и сохраняет одиночный метод SDK', () => {
  const spy = vi.spyOn(db, 'prepare');
  expect(sdk.windowsHosts()[0]).not.toHaveProperty('jobs');
  expect(spy.mock.calls.filter(([sql]) => sql.includes('agent_controls'))).toHaveLength(0);
  const hosts = sdk.windowsHosts(true);
  expect(hosts.map(host => host.id)).toEqual([2, 4, 6, 8, 10]);
  expect(spy.mock.calls.filter(([sql]) => /SELECT.+FROM agent_controls/s.test(sql))).toHaveLength(2);
  for (const host of hosts) {
    const single = sdk.windowsJobs(Number(host.id));
    expect(single).toHaveLength(25);
    expect(single[0]).toMatchObject({ id: host.id + '-29', action: 'audit' });
    expect(host.jobs).toEqual(single.slice(0, 10));
    expect(single[0]).not.toHaveProperty('host_id');
  }
});
