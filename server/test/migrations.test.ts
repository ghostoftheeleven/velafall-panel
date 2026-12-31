import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Обновление БД с прежних версий схемы (инвариант 21: миграции только добавляются). Каждый сценарий работает с отдельным
 * каталогом данных и заново загруженными модулями, чтобы получить «чужую» БД старой версии.
 */

const dirs: string[] = [];
const openDbs: { close(): void }[] = [];

afterEach(() => {
  for (const handle of openDbs.splice(0)) {
    try {
      handle.close();
    } catch {
      // уже закрыта
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function openFresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dementia-migration-'));
  dirs.push(dir);
  process.env.VELAFALL_DATA_DIR = dir;
  vi.resetModules();
  const dbModule = await import('../src/db/index.js');
  const secrets = await import('../src/services/secrets.service.js');
  openDbs.push(dbModule.db);
  return { ...dbModule, secrets };
}

const version = (db: any) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const hasIndex = (db: any, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name));
const hasTable = (db: any, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const columns = (db: any, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

describe('новая БД', () => {
  it('доходит до последней версии, повторный запуск ничего не меняет', async () => {
    const { db, initDatabase } = await openFresh();
    initDatabase();
    const latest = version(db);
    expect(latest).toBeGreaterThanOrEqual(6);
    const snapshot = JSON.stringify(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all());

    initDatabase();
    expect(version(db)).toBe(latest);
    expect(JSON.stringify(db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all())).toBe(snapshot);
    expect(hasIndex(db, 'idx_clients_server_ip')).toBe(true);
    expect(hasIndex(db, 'idx_clients_server_pubkey')).toBe(true);
    expect(hasTable(db, 'trusted_login_ips')).toBe(true);
    expect(hasTable(db, 'server_metrics')).toBe(true);
    expect(hasIndex(db, 'idx_server_metrics_server_time')).toBe(true);
    expect(hasTable(db, 'server_metrics_rollups')).toBe(true);
    expect(hasIndex(db, 'idx_server_metrics_rollups_lookup')).toBe(true);
    expect(columns(db, 'server_metrics')).toEqual(expect.arrayContaining(['swap_total', 'swap_used', 'swap_free', 'swap_percent', 'uptime_seconds']));
    expect(hasTable(db, 'plugin_repos')).toBe(true);
    expect(hasTable(db, 'installed_plugins')).toBe(true);
    expect(hasTable(db, 'server_plugin_instances')).toBe(true);
    expect(hasTable(db, 'provider_price_history')).toBe(true);
    expect(hasIndex(db, 'idx_provider_price_history_target')).toBe(true);
    expect(columns(db, 'servers')).toContain('rustdesk_public_key');
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  });
});

it('v48 переносит границу текущей цели только в открытый инцидент', async () => {
  const { db, initDatabase } = await openFresh();
  initDatabase(47);
  db.exec(`
    INSERT INTO uptime_monitors(id,name,type,target,history_after_id) VALUES (1,'DNS','dns','example.org',42);
    INSERT INTO uptime_incidents(monitor_id,name,opened_at,closed_at,maintenance) VALUES
      (1,'DNS','2026-12-01','2026-12-02',0), (1,'DNS','2026-12-03',NULL,0);
  `);
  initDatabase();
  expect(db.prepare('SELECT history_after_id,history_until_id FROM uptime_incidents ORDER BY id').all()).toEqual([
    { history_after_id: 0, history_until_id: null },
    { history_after_id: 42, history_until_id: null },
  ]);
});

describe('миграция v41: история цен провайдеров', () => {
  it('создаёт таблицу и переносит актуальные цены с датой последнего изменения', async () => {
    const { db, initDatabase, SCHEMA_VERSION } = await openFresh();
    initDatabase(40);
    expect(hasTable(db, 'provider_price_history')).toBe(false);
    db.prepare(`
      INSERT INTO provider_accounts (target_type, target_id, url, login, amount, currency, pay_day, updated_at)
      VALUES ('node', 77, 'https://cabinet.example/', 'legacy-login', 299.95, 'EUR', 15, '2026-08-01 12:30:00'),
             ('panel', 0, NULL, NULL, NULL, 'RUB', NULL, '2026-08-02 12:30:00')
    `).run();

    initDatabase(41);

    expect(version(db)).toBe(41);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(41);
    expect(hasTable(db, 'provider_price_history')).toBe(true);
    expect(hasIndex(db, 'idx_provider_price_history_target')).toBe(true);
    expect(db.prepare('SELECT target_type, target_id, amount, currency, recorded_at FROM provider_price_history').all()).toEqual([
      { target_type: 'node', target_id: 77, amount: 299.95, currency: 'EUR', recorded_at: '2026-08-01 12:30:00' },
    ]);
    expect(JSON.stringify(db.prepare('SELECT * FROM provider_price_history').all())).not.toContain('legacy-login');
  });
});

describe('миграция v40: долгосрочные агрегаты метрик', () => {
  it('переносит существующие строки server_metrics во все бакеты server_metrics_rollups', async () => {
    const { db, initDatabase, SCHEMA_VERSION } = await openFresh();
    initDatabase(39);
    expect(hasTable(db, 'server_metrics_rollups')).toBe(false);
    db.prepare("INSERT INTO servers (name, host) VALUES ('metrics-legacy', '198.51.100.77')").run();
    const insert = db.prepare(`
      INSERT INTO server_metrics (
        server_id, cpu_percent, load_1m, cpu_cores,
        ram_total, ram_used, ram_free, ram_percent,
        disk_total, disk_used, disk_free, disk_percent,
        recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(1, 20, 0.2, 2, 2_000, 1_000, 1_000, 50, 20_000, 10_000, 10_000, 50, '2026-12-01 10:01:00');
    insert.run(1, 40, 0.4, 2, 2_000, 1_200, 800, 60, 20_000, 14_000, 6_000, 70, '2026-12-01 10:04:00');

    initDatabase(40);

    expect(version(db)).toBe(40);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(40);
    expect(columns(db, 'server_metrics')).toEqual(expect.arrayContaining(['swap_total', 'swap_used', 'swap_free', 'swap_percent', 'uptime_seconds']));
    const bucketStart = Math.floor(Date.UTC(2026, 11, 1, 10, 1, 0) / 1000 / 300) * 300;
    const rollup = db.prepare(`
      SELECT * FROM server_metrics_rollups WHERE server_id = 1 AND bucket_sec = 300 AND bucket_start = ?
    `).get(bucketStart) as any;
    expect(rollup).toMatchObject({
      samples: 2,
      cpu_max: 40,
      cpu_cores: 2,
      ram_total: 2000,
      ram_used_avg: 1100,
      ram_free_avg: 900,
      ram_max: 60,
      disk_total: 20000,
      disk_used_avg: 12000,
      disk_free_avg: 8000,
      disk_max: 70,
    });
    expect(rollup.cpu_avg).toBeCloseTo(30);
    expect(rollup.ram_avg).toBeCloseTo(55);
    expect(rollup.disk_avg).toBeCloseTo(60);
    for (const bucket of [300, 3600, 21600, 86400]) {
      expect((db.prepare('SELECT COUNT(*) AS c FROM server_metrics_rollups WHERE bucket_sec = ?').get(bucket) as any).c).toBe(1);
    }
  });
});

describe('миграция RustDesk', () => {
  it('добавляет публичный ключ на существующие ноды без изменения их данных', async () => {
    const { db, initDatabase } = await openFresh();
    initDatabase(23);
    db.prepare("INSERT INTO servers (name, host, awg_port, subnet) VALUES ('legacy', '198.51.100.9', 51820, '10.8.0.1/24')").run();
    expect(columns(db, 'servers')).not.toContain('rustdesk_public_key');

    initDatabase(24);

    expect(version(db)).toBe(24);
    expect(db.prepare('SELECT name, rustdesk_public_key FROM servers').get()).toEqual({ name: 'legacy', rustdesk_public_key: null });
  });
});

describe('миграция v26: бесшовный переход на плагины', () => {
  it('автоматически активирует amneziawg, vless-reality и rustdesk для уже существующих нод', async () => {
    const { db, initDatabase } = await openFresh();
    initDatabase(25);
    db.prepare("INSERT INTO servers (name, host, awg_port, subnet, protocol, rustdesk_public_key) VALUES ('old-awg', '198.51.100.11', 51820, '10.8.0.1/24', 'awg', 'pub-key')").run();
    db.prepare("INSERT INTO servers (name, host, awg_port, subnet, protocol) VALUES ('old-vless', '198.51.100.12', 443, '', 'vless')").run();

    initDatabase();

    const ids = (db.prepare('SELECT id FROM installed_plugins WHERE enabled = 1 ORDER BY id').all() as { id: string }[]).map((r) => r.id);
    expect(ids).toEqual(['amneziawg', 'rustdesk', 'vless-reality']);
    expect(db.prepare('SELECT COUNT(*) AS c FROM servers').get()).toEqual({ c: 2 });
  });

  it('на новой пустой базе не активирует лишние плагины по умолчанию', async () => {
    const { db, initDatabase } = await openFresh();
    initDatabase();
    const ids = db.prepare('SELECT id FROM installed_plugins').all();
    expect(ids).toEqual([]);
    expect(db.prepare("SELECT id, builtin FROM plugin_repos WHERE id = 'official'").get()).toEqual({ id: 'official', builtin: 1 });
  });
});

describe('обновление с первой версии', () => {
  async function legacyDatabase() {
    const ctx = await openFresh();
    const { db, initDatabase } = ctx;
    initDatabase(1);
    expect(version(db)).toBe(1);

    db.prepare(`
      INSERT INTO servers (name, host, ssh_password, ssh_key, awg_port, subnet, status, jc, jmin, jmax, s1, s2, h1, h2, h3, h4)
      VALUES ('legacy-online', '198.51.100.1', 'plain-password', '-----BEGIN PRIVATE KEY-----', 51820, '10.8.0.1/24', 'online', 7, 41, 71, 37, 125, 11, 22, 33, 44),
             ('legacy-new', '198.51.100.2', NULL, NULL, 51820, '10.9.0.1/24', 'uninstalled', 4, 40, 70, 36, 124, 1, 2, 3, 4)
    `).run();
    const adminId = Number(db.prepare("INSERT INTO admins (username, password_hash, salt) VALUES ('legacy', 'h', 's')").run().lastInsertRowid);
    db.prepare("INSERT INTO sessions (token, admin_id, expires_at) VALUES ('plain-session-token', ?, '2999-01-01T00:00:00.000Z')").run(adminId);
    db.prepare("INSERT INTO settings (key, value) VALUES ('cf_token', 'plain-cf-token'), ('awg_image', 'old/image:1')").run();
    const insert = db.prepare(`
      INSERT INTO clients (server_id, name, client_ip, client_public_key, client_private_key) VALUES (1, ?, ?, ?, 'priv')
    `);
    insert.run('first', '10.8.0.2', 'KEY_A');
    insert.run('duplicate-ip', '10.8.0.2', 'KEY_B');
    insert.run('third', '10.8.0.3', 'KEY_C');
    return ctx;
  }

  it('шифрует секреты, сбрасывает открытые сессии и убирает устаревшие настройки', async () => {
    const { db, initDatabase, secrets } = await legacyDatabase();
    initDatabase();

    const server = db.prepare("SELECT ssh_password, ssh_key FROM servers WHERE name = 'legacy-online'").get() as any;
    expect(secrets.isEncrypted(server.ssh_password)).toBe(true);
    expect(secrets.decryptSecret(server.ssh_password)).toBe('plain-password');
    expect(secrets.decryptSecret(server.ssh_key)).toBe('-----BEGIN PRIVATE KEY-----');
    const empty = db.prepare("SELECT ssh_password, ssh_key FROM servers WHERE name = 'legacy-new'").get() as any;
    expect(empty).toEqual({ ssh_password: null, ssh_key: null });

    const token = db.prepare("SELECT value FROM settings WHERE key = 'cf_token'").get() as { value: string };
    expect(secrets.isEncrypted(token.value)).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS c FROM sessions').get()).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM settings WHERE key = 'awg_image'").get()).toEqual({ c: 0 });
  });

  it('исправляет дубли IP клиентов до создания уникального индекса и помечает ноду для синхронизации', async () => {
    const { db, initDatabase } = await legacyDatabase();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    initDatabase();

    const ips = (db.prepare('SELECT client_ip FROM clients WHERE server_id = 1 ORDER BY id').all() as { client_ip: string }[]).map((r) => r.client_ip);
    expect(new Set(ips).size).toBe(3);
    expect(ips[0]).toBe('10.8.0.2');
    expect(ips[2]).toBe('10.8.0.3');
    expect(ips[1]).toMatch(/^10\.8\.0\.\d+$/);
    expect(db.prepare("SELECT needs_sync FROM server_records WHERE name = 'legacy-online'").get()).toEqual({ needs_sync: 1 });
    expect(hasIndex(db, 'idx_clients_server_ip')).toBe(true);
  });

  it('сохраняет параметры существующих серверов версии 1.x и ничего не переводит на 3.x молча (инвариант 18)', async () => {
    const { db, initDatabase } = await legacyDatabase();
    initDatabase();

    const row = db.prepare("SELECT awg_version, jc, jmin, jmax, s1, s2, s3, s4, h1, h2, h3, h4, header_protection_key, container_name, iface, managed_by, deployed_port FROM server_records WHERE name = 'legacy-online'").get() as any;
    expect(row).toEqual({
      awg_version: 1, jc: 7, jmin: 41, jmax: 71, s1: 37, s2: 125, s3: null, s4: null, h1: 11, h2: 22, h3: 33, h4: 44,
      header_protection_key: null, container_name: 'amnezia-awg', iface: 'awg0', managed_by: 'demension', deployed_port: 51820,
    });
    // Неустановленный сервер порт не «разворачивал»
    expect(db.prepare("SELECT deployed_port FROM server_records WHERE name = 'legacy-new'").get()).toEqual({ deployed_port: null });
  });

  it('добавляет все колонки и таблицы последующих версий', async () => {
    const { db, initDatabase } = await legacyDatabase();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    initDatabase();

    expect(columns(db, 'server_records')).toEqual(expect.arrayContaining(['host_key', 'needs_sync', 'needs_apply', 'sub_name', 'sub_order', 'awg_version', 'extra_params', 'remote_panel_id', 'remote_node_id']));
    expect(columns(db, 'clients')).toEqual(expect.arrayContaining(['rx_counter', 'external', 'partner_id', 'owner_blocked', 'remote_peer_id', 'remote_state']));
    for (const table of ['partners', 'partner_nodes', 'partner_audit', 'remote_panels', 'trusted_login_ips']) expect(hasTable(db, table), table).toBe(true);
    expect(columns(db, 'subscribers')).toContain('suspended');
  });
});

describe('миграция v11: 2FA и расширенная таблица сессий', () => {
  it('БД версии 10 с сессиями обновляется без потерь: created_at сохраняется без изменений', async () => {
    const { db, initDatabase, SCHEMA_VERSION } = await openFresh();
    initDatabase(10);
    expect(version(db)).toBe(10);
    db.prepare("INSERT INTO admins (username, password_hash, salt) VALUES ('adm', 'hash', 'salt')").run();
    db.prepare("INSERT INTO sessions (token, admin_id, expires_at, created_at) VALUES ('tok123', 1, '2027-01-01 00:00:00', '2025-05-10 12:30:00')").run();

    initDatabase();
    expect(version(db)).toBe(SCHEMA_VERSION);
    const row = db.prepare("SELECT * FROM sessions WHERE token = 'tok123'").get() as any;
    expect(row).toBeDefined();
    expect(row.created_at).toBe('2025-05-10 12:30:00');
    expect(row.last_activity).toBe('2025-05-10 12:30:00');
    expect(row.expires_at).toBe('2027-01-01 00:00:00');
    expect(row.admin_id).toBe(1);
    expect(row.ip).toBeNull();
    expect(row.user_agent).toBeNull();
  });
});

describe('миграция v8: проверка доступности нод из стран', () => {
  it('БД версии 7 с серверами и клиентами обновляется без потерь: появляются probe_port и таблица результатов', async () => {
    const { db, initDatabase, SCHEMA_VERSION } = await openFresh();
    initDatabase(7);
    expect(version(db)).toBe(7);
    expect(columns(db, 'servers')).not.toContain('probe_port');
    expect(hasTable(db, 'probe_results')).toBe(false);
    db.prepare("INSERT INTO servers (name, host) VALUES ('keep-me', '198.51.100.40')").run();
    db.prepare("INSERT INTO clients (server_id, name, client_ip, client_public_key, client_private_key) VALUES (1, 'c', '10.8.0.2', 'K', 'p')").run();

    initDatabase();
    expect(version(db)).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
    expect(columns(db, 'vpn_profiles')).toContain('probe_port');
    expect(hasTable(db, 'probe_results')).toBe(true);
    expect(db.prepare("SELECT name, probe_port FROM server_records WHERE host = '198.51.100.40'").get()).toEqual({ name: 'keep-me', probe_port: null });
    expect((db.prepare('SELECT COUNT(*) AS c FROM clients').get() as any).c).toBe(1);

    // Результаты удаляются вместе с сервером (ON DELETE CASCADE)
    db.prepare("INSERT INTO probe_results (server_id, country, ok_nodes, total_nodes, checked_at) VALUES (1, 'ru', 1, 1, '2026-01-01T00:00:00.000Z')").run();
    db.prepare('DELETE FROM servers WHERE id = 1').run();
    expect((db.prepare('SELECT COUNT(*) AS c FROM probe_results').get() as any).c).toBe(0);
  });
});

describe('миграция v6: уникальность ключа клиента на ноде', () => {
  async function atVersion5(duplicate: boolean) {
    const ctx = await openFresh();
    const { db, initDatabase } = ctx;
    initDatabase(5);
    expect(version(db)).toBe(5);
    expect(hasIndex(db, 'idx_clients_server_pubkey')).toBe(false);
    db.prepare("INSERT INTO servers (name, host) VALUES ('s1', '198.51.100.10'), ('s2', '198.51.100.11')").run();
    const insert = db.prepare("INSERT INTO clients (server_id, name, client_ip, client_public_key, client_private_key) VALUES (?, ?, ?, ?, 'p')");
    insert.run(1, 'a', '10.8.0.2', 'SHARED_KEY');
    insert.run(2, 'b', '10.8.0.2', 'SHARED_KEY'); // тот же ключ на другой ноде — это допустимо
    insert.run(1, 'c', '10.8.0.3', duplicate ? 'SHARED_KEY' : 'OTHER_KEY');
    return ctx;
  }

  it('без дублей создаёт уникальный индекс: ключ на одной ноде повторить нельзя', async () => {
    const { db, initDatabase } = await atVersion5(false);
    initDatabase();
    expect(hasIndex(db, 'idx_clients_server_pubkey')).toBe(true);
    expect(() => db.prepare("INSERT INTO clients (server_id, name, client_ip, client_public_key, client_private_key) VALUES (1, 'd', '10.8.0.9', 'SHARED_KEY', 'p')").run()).toThrow(/UNIQUE/);
    expect(() => db.prepare("INSERT INTO clients (server_id, name, client_ip, client_public_key, client_private_key) VALUES (2, 'e', '10.8.0.9', 'OTHER_KEY', 'p')").run()).not.toThrow();
  });

  it('при уже существующих дублях индекс не создаётся, запуск не падает, а в журнал выводится предупреждение', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, initDatabase } = await atVersion5(true);
    expect(() => initDatabase()).not.toThrow();

    expect(version(db)).toBeGreaterThanOrEqual(6);
    expect(hasIndex(db, 'idx_clients_server_pubkey')).toBe(false);
    expect(hasTable(db, 'trusted_login_ips')).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('одинаковым публичным ключом'));
    expect(db.prepare('SELECT COUNT(*) AS c FROM clients').get()).toEqual({ c: 3 });
  });
});

describe('транзакционность', () => {
  it('ошибка в миграции откатывает её изменения и не повышает версию', async () => {
    const { db, initDatabase, transaction } = await openFresh();
    initDatabase(5);
    expect(() =>
      transaction(() => {
        db.exec('CREATE TABLE should_vanish (id INTEGER)');
        throw new Error('сбой посреди миграции');
      })
    ).toThrow('сбой посреди миграции');
    expect(hasTable(db, 'should_vanish')).toBe(false);
    expect(version(db)).toBe(5);
  });
});

it('при обновлении v35 создаёт один инцидент для уже недоступной проверки', async () => {
  const { db, initDatabase } = await openFresh();
  initDatabase(35);
  db.exec(`INSERT INTO uptime_monitors(name,type,target,status,last_checked_at) VALUES
    ('A','dns','example.com','down','2026-12-10T00:00:00.000Z'),
    ('B','dns','example.org','up',NULL)`);
  initDatabase();
  initDatabase();
  expect(db.prepare('SELECT name,opened_at,closed_at FROM uptime_incidents').all()).toEqual([
    { name: 'A', opened_at: '2026-12-10T00:00:00.000Z', closed_at: null },
  ]);
});

it('v50 сохраняет две VPN-записи одного адреса, ключи и счётчики без автоматической привязки', async () => {
  const { db, initDatabase, secrets } = await openFresh();
  initDatabase(49);
  const encrypted = secrets.encryptSecret('existing-password');
  for (const port of [51820, 51821]) {
    db.prepare('INSERT INTO servers(name,host,awg_port,ssh_password) VALUES (?, ?, ?, ?)').run(
      'VPN-' + port, 'same.example.org', port, encrypted,
    );
  }
  db.exec(`INSERT INTO clients(server_id,name,client_ip,client_public_key,client_private_key,total_rx,total_tx)
    VALUES(1,'phone','10.8.0.2','pub','priv',4242424242,8484848484)`);
  const servers = db.prepare('SELECT * FROM servers ORDER BY id').all();
  const clients = db.prepare('SELECT * FROM clients').all();
  initDatabase();
  initDatabase();
  expect(db.prepare('SELECT * FROM server_records ORDER BY id').all()).toEqual(servers.map(s => ({ ...s, host_id: null, agent_plugin_id: null })));
  expect(db.prepare('SELECT * FROM clients').all()).toEqual(clients);
  expect(db.prepare('SELECT * FROM hosts').all()).toEqual([]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('v56 объединяет SSH и агентов по явной связи, сохраняет карточку при конвертации', async () => {
  const { db, initDatabase } = await openFresh();
  initDatabase(55);
  db.exec(`
    INSERT INTO hosts(name,hostname) VALUES ('one','same'),('two','same');
    INSERT INTO servers(name,host,host_id) VALUES ('ssh','same',NULL),('vpn','vpn',1);
  `);
  initDatabase();
  const cards = () => db.prepare('SELECT server_id,agent_id FROM server_inventory ORDER BY server_id,agent_id').all()
    .map(row => [row.server_id,row.agent_id]);
  const first = () => db.prepare('SELECT id FROM server_inventory WHERE server_id=1').get();
  const id = first();
  expect(cards()).toEqual([[null,2],[1,null],[2,1]]);
  db.exec('UPDATE servers SET host_id=2 WHERE id=1');
  expect(first()).toEqual(id);
  expect(cards()).toEqual([[1,2],[2,1]]);
  db.exec('UPDATE servers SET host_id=2 WHERE id=2');
  expect(cards()).toEqual([[null,1],[1,2],[2,2]]);
  db.exec("DELETE FROM servers WHERE id=2; UPDATE hosts SET revoked_at='now' WHERE id=2");
  expect(cards()).toEqual([[null,1],[1,null]]);
  db.exec("INSERT INTO hosts(name,hostname) VALUES ('three','same'); INSERT INTO servers(name,host,host_id) VALUES ('new','other',3)");
  expect(cards()).toEqual([[null,1],[1,null],[3,3]]);
  db.exec('DELETE FROM servers WHERE id=3');
  expect(cards()).toEqual([[null,1],[null,3],[1,null]]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
