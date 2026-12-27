import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { db, initDatabase } from '../src/db/index.js';
import { BRIDGE_HOLD_MS, BridgeService } from '../src/services/bridge.service.js';
import { insertClient, insertServer, insertSubscriber } from './helpers/db.js';
import { stubSsh } from './helpers/ssh-stub.js';

beforeAll(() => { initDatabase(); });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  db.exec('DELETE FROM bridges; DELETE FROM servers; DELETE FROM subscribers;');
});

// Неустановленный мост позволяет проверять сохранение привязок без SSH.
function bridge(panel = false) {
  return BridgeService.create({
    name: 'Local', host: '198.51.100.70', country: 'ru', ssh_password: 'test', panel_forward: panel,
  });
}

it('сохраняет прежние порты при перестановке, освобождает удалённые и учитывает последнее вхождение ноды', async () => {
  vi.stubEnv('PORT', '3001');
  const id = bridge(true);
  const [kept, removed, reuse, clash, panel, ssh] =
    [51820, 51821, 51821, 51820, 3001, 22].map(awgPort => insertServer({ awgPort }));
  await BridgeService.setLinks(id, [{ server_id: kept }, { server_id: removed }]);
  db.prepare('UPDATE bridge_links SET check_ok = 1 WHERE server_id = ?').run(kept);
  await BridgeService.setLinks(id, [
    { server_id: reuse }, { server_id: clash }, { server_id: kept, mode: 'off' },
    { server_id: panel }, { server_id: ssh }, { server_id: String(kept), mode: 'auto' },
  ]);
  const links = BridgeService.get(id).links;
  expect(links).toHaveLength(5);
  expect(links.find(l => l.server_id === kept)).toMatchObject({ listen_port: 51820, mode: 'auto', check_ok: true });
  expect(links.find(l => l.server_id === reuse)).toMatchObject({ listen_port: 51821, mode: 'main' });
  const ports = new Set(links.map(l => l.listen_port));
  expect(ports.size).toBe(5);
  expect(ports.has(22) || ports.has(3001)).toBe(false);
});

it('проверяет ноды в порядке запроса и оставляет прежние привязки при отказе', async () => {
  const id = bridge();
  const node = insertServer();
  const ipv6 = insertServer({ host: '2001:db8::1' });
  await BridgeService.setLinks(id, [{ server_id: node }]);
  const initial = BridgeService.get(id).links;
  const bad = [{ server_id: ipv6 + 1 }, { server_id: ipv6 }];
  await expect(BridgeService.setLinks(id, bad)).rejects.toMatchObject({ status: 404 });
  await expect(BridgeService.setLinks(id, bad.reverse())).rejects.toMatchObject({ status: 400 });
  expect(BridgeService.get(id).links).toEqual(initial);
});

it('после отказа моста восстанавливает только привязки оставшихся нод вместе с результатом проверки', async () => {
  const id = bridge();
  const kept = insertServer();
  const removed = insertServer();
  const added = insertServer();
  await BridgeService.setLinks(id, [{ server_id: kept, mode: 'always' }, { server_id: removed }]);
  db.prepare("UPDATE bridges SET status = 'online' WHERE id = ?").run(id);
  db.prepare("UPDATE bridge_links SET check_ok = 1, checked_at = '2026-01-02' WHERE server_id = ?").run(kept);
  const original = BridgeService.get(id).links.find(l => l.server_id === kept);
  stubSsh(() => {
    db.prepare('DELETE FROM servers WHERE id = ?').run(removed);
    return { code: 1, stderr: 'test failure' };
  });
  const result = await BridgeService.setLinks(id, [{ server_id: added }]);
  expect(result.success).toBe(false);
  expect(result.error).toContain('test failure');
  expect(BridgeService.get(id).links).toEqual([original]);
});

const now = Date.UTC(2026, 0, 1);
const at = (time: number) => new Date(time).toISOString();
const state = (node: number) => db.prepare("SELECT * FROM bridge_state WHERE server_id = ? AND country = 'ru'").get(node);

it('учитывает ровно 60% клиентов, границы окон и срок удержания без проверок из страны', async () => {
  const node = insertServer();
  await BridgeService.setLinks(bridge(), [{ server_id: node, mode: 'auto' }]);
  const subscriberId = insertSubscriber();
  db.prepare("UPDATE subscribers SET country = 'ru' WHERE id = ?").run(subscriberId);
  const touch = db.prepare('UPDATE clients SET last_handshake = ? WHERE id = ?');
  for (const minutes of [15, 20, 25, 45, 75]) {
    touch.run(at(now - minutes * 60_000), insertClient(node, { subscriberId }).id);
  }
  touch.run(at(now - 5 * 60_000), insertClient(node, {}).id);
  expect(BridgeService.passiveSuspect(node, 'ru', now - 1)).toBe(false);
  expect(BridgeService.passiveSuspect(node, 'ru', now + 1)).toBe(false);
  BridgeService.evaluate(false, now);
  expect(state(node)).toMatchObject({ active: 1, reason: 'clients', changed_at: at(now) });
  touch.run(at(now - 40 * 60_000), insertClient(node, { subscriberId }).id);
  expect(BridgeService.passiveSuspect(node, 'ru', now)).toBe(false);
  BridgeService.evaluate(false, now + BRIDGE_HOLD_MS - 1);
  expect(state(node)).toMatchObject({ active: 1, changed_at: at(now) });
  BridgeService.evaluate(false, now + BRIDGE_HOLD_MS);
  expect(state(node)).toMatchObject({ active: 0, reason: null, changed_at: at(now + BRIDGE_HOLD_MS) });
});
