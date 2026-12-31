import { separateProfiles } from './profile-migration.js';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dbFile } from '../config.js';
import { allocateIp } from '../utils/net.js';
import { encryptSecret } from '../services/secrets.service.js';

export const db = new DatabaseSync(dbFile);

// Enable WAL mode for better concurrency and performance
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

// Глубина активной транзакции: SQLite (node:sqlite) синхронен, поэтому счётчик на процесс достаточен.
// Вложенный вызов на «голом» BEGIN бросил бы «cannot start a transaction», а catch внешней функции откатил бы
// ВНЕШНЮЮ транзакцию, хотя её код ещё выполняется, — ловушка для любого хелпера внутри транзакции.
let transactionDepth = 0;

/**
 * Выполняет функцию в транзакции; при исключении изменения откатываются.
 * Вложенный вызов внутри активной транзакции не открывает новую, а просто выполняет функцию:
 * семантика «всё или ничего» остаётся у самой внешней транзакции.
 */
export function transaction<T>(fn: () => T): T {
  if (transactionDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  transactionDepth++;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    transactionDepth--;
  }
}

export function getSetting(key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setSetting(key: string, value: string | null): void {
  if (value === null) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  } else {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }
}

function hasColumn(table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some((c) => c.name === column);
}

function addColumn(table: string, definition: string): void {
  const column = definition.split(/\s+/)[0];
  if (!hasColumn(table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition};`);
  }
}

const migrations: Array<() => void> = [
  // v1: исходная схема
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS admins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        admin_id INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS subscribers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        token TEXT UNIQUE NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        traffic_limit INTEGER NOT NULL DEFAULT 0,
        expire_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS servers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        ssh_user TEXT NOT NULL DEFAULT 'root',
        ssh_password TEXT,
        ssh_key TEXT,
        awg_port INTEGER NOT NULL DEFAULT 51820,
        subnet TEXT NOT NULL DEFAULT '10.8.0.1/24',
        server_public_key TEXT,
        server_private_key TEXT,
        preshared_key TEXT,
        jc INTEGER NOT NULL DEFAULT 4,
        jmin INTEGER NOT NULL DEFAULT 40,
        jmax INTEGER NOT NULL DEFAULT 70,
        s1 INTEGER NOT NULL DEFAULT 36,
        s2 INTEGER NOT NULL DEFAULT 124,
        h1 INTEGER NOT NULL DEFAULT 124357689,
        h2 INTEGER NOT NULL DEFAULT 987654321,
        h3 INTEGER NOT NULL DEFAULT 135792468,
        h4 INTEGER NOT NULL DEFAULT 246813579,
        status TEXT NOT NULL DEFAULT 'uninstalled',
        last_seen TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS clients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id INTEGER NOT NULL,
        subscriber_id INTEGER,
        name TEXT NOT NULL,
        client_ip TEXT NOT NULL,
        client_public_key TEXT NOT NULL,
        client_private_key TEXT NOT NULL,
        preshared_key TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        total_rx INTEGER NOT NULL DEFAULT 0,
        total_tx INTEGER NOT NULL DEFAULT 0,
        last_handshake TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE CASCADE,
        FOREIGN KEY (subscriber_id) REFERENCES subscribers(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    addColumn('clients', 'subscriber_id INTEGER REFERENCES subscribers(id) ON DELETE CASCADE');
  },

  // v2: синхронизация, TOFU-ключи хостов, накопление трафика, лимиты, шифрование секретов
  () => {
    addColumn('servers', 'host_key TEXT');
    addColumn('servers', 'needs_sync INTEGER NOT NULL DEFAULT 0');
    addColumn('servers', 'needs_apply INTEGER NOT NULL DEFAULT 0');
    addColumn('servers', 'deployed_port INTEGER');
    addColumn('servers', 'last_error TEXT');
    addColumn('servers', 'fail_count INTEGER NOT NULL DEFAULT 0');
    addColumn('clients', 'rx_counter INTEGER NOT NULL DEFAULT 0');
    addColumn('clients', 'tx_counter INTEGER NOT NULL DEFAULT 0');
    addColumn('subscribers', 'suspended INTEGER NOT NULL DEFAULT 0');

    // Уже установленные серверы считаем развёрнутыми на текущем порту
    db.exec("UPDATE servers SET deployed_port = awg_port WHERE status != 'uninstalled' AND deployed_port IS NULL");

    // Устранение дублей IP перед созданием уникального индекса
    const duplicates = db.prepare(`
      SELECT c.id, c.server_id, s.subnet FROM clients c
      JOIN servers s ON s.id = c.server_id
      WHERE EXISTS (
        SELECT 1 FROM clients d
        WHERE d.server_id = c.server_id AND d.client_ip = c.client_ip AND d.id < c.id
      )
    `).all() as { id: number; server_id: number; subnet: string }[];
    for (const dup of duplicates) {
      const used = (db.prepare('SELECT client_ip FROM clients WHERE server_id = ?').all(dup.server_id) as { client_ip: string }[])
        .map((r) => r.client_ip);
      db.prepare('UPDATE clients SET client_ip = ? WHERE id = ?').run(allocateIp(dup.subnet, used), dup.id);
      db.prepare('UPDATE servers SET needs_sync = 1 WHERE id = ?').run(dup.server_id);
      console.warn(`[DB] Клиент #${dup.id} имел дублирующийся IP — назначен новый адрес`);
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_server_ip ON clients(server_id, client_ip);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_clients_subscriber ON clients(subscriber_id);');

    // Шифрование ранее сохранённых SSH-секретов и токена Cloudflare
    const servers = db.prepare('SELECT id, ssh_password, ssh_key FROM servers').all() as {
      id: number;
      ssh_password: string | null;
      ssh_key: string | null;
    }[];
    for (const s of servers) {
      db.prepare('UPDATE servers SET ssh_password = ?, ssh_key = ? WHERE id = ?').run(
        encryptSecret(s.ssh_password),
        encryptSecret(s.ssh_key),
        s.id
      );
    }
    const cfToken = getSetting('cf_token');
    if (cfToken) setSetting('cf_token', encryptSecret(cfToken));

    // Токены сессий теперь хранятся в виде SHA-256 — старые сессии недействительны
    db.exec('DELETE FROM sessions;');
  },

  // v3: отображаемые имена и порядок серверов в подписке, образ AmneziaWG больше не настраивается
  () => {
    addColumn('servers', 'sub_name TEXT');
    addColumn('servers', 'sub_order INTEGER NOT NULL DEFAULT 0');
    db.exec("DELETE FROM settings WHERE key = 'awg_image'");
  },

  // v4: параметры AmneziaWG 3.x и работа с уже установленными контейнерами (в т.ч. приложения Amnezia)
  () => {
    addColumn('servers', 'awg_version INTEGER NOT NULL DEFAULT 1');
    addColumn('servers', 's3 INTEGER');
    addColumn('servers', 's4 INTEGER');
    for (const key of ['i1', 'i2', 'i3', 'i4', 'i5']) addColumn('servers', `${key} TEXT`);
    addColumn('servers', 'header_protection_key TEXT');
    addColumn('servers', 'extra_params TEXT');
    // Где живёт AmneziaWG на ноде: имя контейнера, интерфейс, путь к конфигу внутри контейнера, утилита (awg/wg)
    addColumn('servers', "container_name TEXT NOT NULL DEFAULT 'amnezia-awg'");
    addColumn('servers', "iface TEXT NOT NULL DEFAULT 'awg0'");
    addColumn('servers', "conf_path TEXT NOT NULL DEFAULT '/opt/amnezia/awg/awg0.conf'");
    addColumn('servers', "awg_tool TEXT NOT NULL DEFAULT 'awg'");
    // dementia — контейнер, развёрнутый панелью; amnezia — найденный контейнер приложения Amnezia
    addColumn('servers', "managed_by TEXT NOT NULL DEFAULT 'demension'");
    // Пиры, импортированные из существующей установки: приватный ключ клиента панели неизвестен
    addColumn('clients', 'external INTEGER NOT NULL DEFAULT 0');
  },

  // v5: партнёрский доступ к нодам между панелями
  () => {
    db.exec(`
      -- Сторона владельца нод: выданные партнёрам доступы
      CREATE TABLE IF NOT EXISTS partners (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        token_hint TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        suspended INTEGER NOT NULL DEFAULT 0,
        max_clients INTEGER NOT NULL DEFAULT 0,
        traffic_limit INTEGER NOT NULL DEFAULT 0,
        expire_at TEXT,
        last_used_at TEXT,
        last_ip TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS partner_nodes (
        partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        PRIMARY KEY (partner_id, server_id)
      );

      CREATE TABLE IF NOT EXISTS partner_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        details TEXT,
        ip TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_partner_audit ON partner_audit(partner_id, id);

      -- Сторона получателя: подключённые панели партнёров
      CREATE TABLE IF NOT EXISTS remote_panels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        token TEXT NOT NULL,
        partner_name TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        limits TEXT,
        last_sync_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    // Владелец: клиент создан партнёром; owner_blocked — заблокирован владельцем (партнёр не может включить)
    addColumn('clients', 'partner_id INTEGER REFERENCES partners(id) ON DELETE CASCADE');
    addColumn('clients', 'remote_ref TEXT');
    addColumn('clients', 'owner_blocked INTEGER NOT NULL DEFAULT 0');
    // Получатель: идентификатор пира на панели владельца и его состояние
    addColumn('clients', 'remote_peer_id INTEGER');
    addColumn('clients', 'remote_state TEXT');
    // Получатель: нода партнёра хранится как сервер без SSH-доступа
    addColumn('servers', 'remote_panel_id INTEGER REFERENCES remote_panels(id) ON DELETE CASCADE');
    addColumn('servers', 'remote_node_id INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS idx_clients_partner ON clients(partner_id);');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_servers_remote ON servers(remote_panel_id, remote_node_id);');
  },

  // v6: уникальность ключа клиента на ноде и IP, с которых администратор входил в панель
  () => {
    // Две секции [Peer] с одним ключом перехватывают трафик друг друга. Уже существующие дубли (их ключи
    // менять нельзя — они известны клиентам) индекс не создаётся, новые дубли отсекает проверка в коде.
    const duplicate = db.prepare('SELECT 1 FROM clients GROUP BY server_id, client_public_key HAVING COUNT(*) > 1 LIMIT 1').get();
    if (duplicate) {
      console.warn('[DB] На нодах есть клиенты с одинаковым публичным ключом — уникальный индекс не создан, устраните дубли вручную');
    } else {
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_server_pubkey ON clients(server_id, client_public_key);');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS trusted_login_ips (
        ip TEXT PRIMARY KEY,
        last_login_at TEXT NOT NULL
      );
    `);
  },

  // v7: версии ПО AmneziaWG на ноде (собираются фоновым опросом)
  () => {
    addColumn('servers', 'node_awg_go TEXT');
    addColumn('servers', 'node_awg_tools TEXT');
    addColumn('servers', 'node_image TEXT');
    addColumn('servers', 'node_image_created TEXT');
    addColumn('servers', 'node_info_at TEXT');
  },

  // v8: проверка доступности нод из выбранных стран (check-host.net)
  () => {
    // NULL — проверка ICMP-ping, число — TCP-подключение к этому порту (для нод, где ping закрыт)
    addColumn('servers', 'probe_port INTEGER');
    db.exec(`
      CREATE TABLE IF NOT EXISTS probe_results (
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        country TEXT NOT NULL,
        ok_nodes INTEGER NOT NULL,
        total_nodes INTEGER NOT NULL,
        rtt_ms INTEGER,
        checked_at TEXT NOT NULL,
        PRIMARY KEY (server_id, country)
      );
    `);
  },

  // v9: заглушка для проверки доступности на ноде, мосты в странах клиентов, страна пользователя
  () => {
    // Порт заглушки dementia-probe на ноде (NULL — не установлена) и метка, которую она отдаёт в ответе
    addColumn('servers', 'stub_port INTEGER');
    addColumn('servers', 'stub_token TEXT');
    // Результат проверки: дошли ли запросы проверяющих узлов до ноды по журналу заглушки
    addColumn('probe_results', "method TEXT NOT NULL DEFAULT 'ping'");
    addColumn('probe_results', 'tcp_ok INTEGER');
    addColumn('probe_results', 'udp_ok INTEGER');
    addColumn('probe_results', 'spoofed INTEGER NOT NULL DEFAULT 0');
    addColumn('probe_results', 'verified INTEGER NOT NULL DEFAULT 0');
    // Страна пользователя (ISO 3166-1 alpha-2, нижний регистр): по ней выбирается мост
    addColumn('subscribers', 'country TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS bridges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        ssh_user TEXT NOT NULL DEFAULT 'root',
        ssh_password TEXT,
        ssh_key TEXT,
        host_key TEXT,
        country TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'uninstalled',
        -- SHA-256 применённых на мосту правил: расхождение с правилами из БД — повод применить заново
        rules_hash TEXT,
        needs_apply INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_seen TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Мост пересылает UDP listen_port на порт AmneziaWG ноды (и TCP listen_port на её заглушку)
      CREATE TABLE IF NOT EXISTS bridge_links (
        bridge_id INTEGER NOT NULL REFERENCES bridges(id) ON DELETE CASCADE,
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        listen_port INTEGER NOT NULL,
        -- auto — по проверкам, always — всегда через мост, off — не использовать
        mode TEXT NOT NULL DEFAULT 'auto',
        check_ok INTEGER,
        checked_at TEXT,
        PRIMARY KEY (bridge_id, server_id),
        UNIQUE (bridge_id, listen_port)
      );

      -- Нужен ли мост пользователям страны для ноды (решение по проверкам с гистерезисом)
      CREATE TABLE IF NOT EXISTS bridge_state (
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        country TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        fail_streak INTEGER NOT NULL DEFAULT 0,
        ok_streak INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        changed_at TEXT,
        PRIMARY KEY (server_id, country)
      );
    `);
  },

  // v10: журнал событий панели
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        entity_kind TEXT,
        entity_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_events_id ON events(id);
      CREATE INDEX IF NOT EXISTS idx_events_level_id ON events(level, id);
    `);
  },

  // v11: 2FA (TOTP, recovery codes) и расширенная таблица сессий (IP, User-Agent, last activity)
  () => {
    addColumn('admins', 'totp_secret TEXT DEFAULT NULL');
    addColumn('admins', 'totp_enabled INTEGER NOT NULL DEFAULT 0');
    addColumn('admins', 'recovery_codes TEXT DEFAULT NULL'); // JSON-массив SHA-256 хэшей

    db.exec(`
      -- Пересоздаём таблицу sessions с дополнительными полями
      CREATE TABLE sessions_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token TEXT NOT NULL,
        admin_id INTEGER NOT NULL,
        ip TEXT DEFAULT NULL,
        user_agent TEXT DEFAULT NULL,
        last_activity TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX idx_sessions_token ON sessions_new(token);
      CREATE INDEX idx_sessions_admin_activity ON sessions_new(admin_id, last_activity);

      -- Переносим существующие сессии (IP и user_agent заполнятся при следующей активности)
      INSERT INTO sessions_new (token, admin_id, expires_at, created_at, last_activity)
      SELECT token, admin_id, expires_at, created_at, created_at FROM sessions ORDER BY rowid;

      DROP TABLE sessions;
      ALTER TABLE sessions_new RENAME TO sessions;
    `);
  },

  // v12: гостевой доступ — роль сессии (admin | guest); логин и пароль гостя лежат в settings (guest_*)
  () => {
    addColumn('sessions', "role TEXT NOT NULL DEFAULT 'admin'");
  },
  // v13: state of image checks and updates; client records and keys are untouched.
  () => {
    db.exec(`CREATE TABLE node_updates (
      server_id INTEGER PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
      current_image TEXT,
      latest_image TEXT,
      available INTEGER NOT NULL DEFAULT 0,
      checked_at TEXT,
      attempted_at TEXT,
      updated_at TEXT,
      result TEXT,
      error TEXT
    )`);
  },
  // v14: география ноды для глобуса
  () => {
    addColumn('servers', 'country TEXT');
  },
  // v15: протокол ноды (awg | vless). Для VLESS + Reality порт — awg_port (TCP), ключи Reality x25519 —
  // server_private_key/server_public_key (base64, как у AWG); клиент VLESS — client_uuid без IP и ключей
  () => {
    addColumn('servers', "protocol TEXT NOT NULL DEFAULT 'awg'");
    addColumn('servers', 'reality_sni TEXT');
    addColumn('servers', 'reality_dest TEXT');
    addColumn('servers', 'reality_short_ids TEXT'); // JSON-массив hex-строк
    addColumn('servers', 'xray_flow TEXT');
    addColumn('servers', 'xray_fingerprint TEXT');
    addColumn('clients', 'client_uuid TEXT');
    // У клиентов VLESS нет IP и публичного ключа (пустые строки): уникальность — только для непустых значений
    db.exec(`
      DROP INDEX IF EXISTS idx_clients_server_ip;
      CREATE UNIQUE INDEX idx_clients_server_ip ON clients(server_id, client_ip) WHERE client_ip <> '';
      CREATE UNIQUE INDEX idx_clients_server_uuid ON clients(server_id, client_uuid) WHERE client_uuid IS NOT NULL;
    `);
    // Индекс ключей мог не создаться в v6 из-за старых дублей — тогда его не создаём и сейчас
    const hadPubkeyIndex = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_clients_server_pubkey'").get();
    if (hadPubkeyIndex) {
      db.exec(`
        DROP INDEX idx_clients_server_pubkey;
        CREATE UNIQUE INDEX idx_clients_server_pubkey ON clients(server_id, client_public_key) WHERE client_public_key <> '';
      `);
    }
  },
  // v16: транспорт VLESS (tcp | xhttp) и вход через CDN Cloudflare (VLESS + XHTTP + TLS, docs/vless.md).
  // cdn_key — приватный ключ сертификата (encryptSecret), в API не отдаётся
  () => {
    addColumn('servers', 'xray_transport TEXT');
    addColumn('servers', 'xhttp_path TEXT');
    addColumn('servers', 'xhttp_mode TEXT');
    addColumn('servers', 'cdn_enabled INTEGER NOT NULL DEFAULT 0');
    addColumn('servers', 'cdn_domain TEXT');
    addColumn('servers', 'cdn_port INTEGER');
    addColumn('servers', 'cdn_address TEXT');
    addColumn('servers', 'cdn_zone TEXT');
    addColumn('servers', 'cdn_record TEXT');
    addColumn('servers', 'cdn_origin_ip TEXT');
    addColumn('servers', 'cdn_cert TEXT');
    addColumn('servers', 'cdn_key TEXT');
    addColumn('servers', 'cdn_expires_at TEXT');
    addColumn('servers', 'cdn_error TEXT');
    // Случайный путь XHTTP уже существующим VLESS-нодам: «/» легко угадать при активном зондировании
    const update = db.prepare('UPDATE servers SET xhttp_path = ? WHERE id = ?');
    for (const row of db.prepare("SELECT id FROM servers WHERE protocol = 'vless'").all() as { id: number }[]) {
      update.run(`/${crypto.randomBytes(8).toString('hex')}`, row.id);
    }
  },
  // v17: мост пересылает порт панели (резервный путь к панели и подпискам, docs/bridges.md#panel); резервный домен подписок —
  // в settings (failover_*), режим привязки `main` — значение bridge_links.mode без изменения схемы
  () => {
    addColumn('bridges', 'panel_forward INTEGER NOT NULL DEFAULT 0');
  },
  // v18: запасные порты ноды AmneziaWG (docs/node-management.md#extra-ports): список (JSON), SHA-256 применённых на ноде
  // правил (NULL — не применены, в подписку порты не попадают) и текст последней ошибки применения
  () => {
    addColumn('servers', 'extra_ports TEXT');
    addColumn('servers', 'extra_ports_hash TEXT');
    addColumn('servers', 'extra_ports_error TEXT');
  },
  // v19: второй источник проверки из стран — Globalping (docs/probes.md): сколько проб страны дошло до заглушки ноды и
  // сколько участвовало, и были ли это пробы в сетях провайдеров (1) или только в дата-центрах (0). NULL — источник не использовался
  () => {
    addColumn('probe_results', 'gp_ok INTEGER');
    addColumn('probe_results', 'gp_total INTEGER');
    addColumn('probe_results', 'gp_eyeball INTEGER');
  },
  // v20: транспорт моста XHTTP Reality. NULL — прежняя пересылка DNAT.
  () => {
    addColumn('bridge_links', 'cascade_port INTEGER');
    addColumn('bridge_links', 'cascade_secret TEXT');
    addColumn('bridge_links', 'cascade_pending INTEGER NOT NULL DEFAULT 0');
  },
  // v21: вкладка «Провайдеры» (docs/providers.md): личный кабинет, платёж и дата для панели (target_id = 0), ноды и моста.
  // password — encryptSecret, в списке не отдаётся. provider_reminders помнит, какие напоминания уже ушли в Telegram
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS provider_accounts (
        target_type TEXT NOT NULL CHECK (target_type IN ('panel', 'node', 'bridge')),
        target_id INTEGER NOT NULL DEFAULT 0,
        url TEXT,
        login TEXT,
        password TEXT,
        amount REAL,
        currency TEXT NOT NULL DEFAULT 'RUB',
        pay_day INTEGER,
        pay_month INTEGER,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (target_type, target_id)
      );

      CREATE TABLE IF NOT EXISTS provider_reminders (
        target_type TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        due_date TEXT NOT NULL,
        days_before INTEGER NOT NULL,
        sent_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (target_type, target_id, due_date, days_before)
      );
    `);
  },
  // v22: удаление избыточного индекса idx_events_id (id уже INTEGER PRIMARY KEY)
  () => {
    db.exec('DROP INDEX IF EXISTS idx_events_id;');
  },
  // v23: servers.applied_baseline — JSON с колонками порта/подсети/параметров, которые заведомо работают на ноде
  // (последнее успешное применение). Держался в памяти процесса и терялся при перезапуске панели: откат неудачной
  // правки мог вернуть в БД значения, которых на ноде никогда не было (инвариант 28)
  () => {
    addColumn('servers', 'applied_baseline TEXT');
  },
  // v24: публичный ключ отдельного RustDesk-сервера на ноде; приватный ключ остаётся только на самой ноде
  () => {
    addColumn('servers', 'rustdesk_public_key TEXT');
  },
  // v25: история системных метрик нод (ЦП, ОЗУ, диск) для графиков и уведомлений о перегрузке
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS server_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        cpu_percent REAL,
        load_1m REAL,
        cpu_cores INTEGER,
        ram_total INTEGER,
        ram_used INTEGER,
        ram_free INTEGER,
        ram_percent REAL,
        disk_total INTEGER,
        disk_used INTEGER,
        disk_free INTEGER,
        disk_percent REAL,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_server_metrics_server_time
        ON server_metrics(server_id, recorded_at, id);
    `);
  },
  // v26: система плагинов (официальный и сторонние репозитории, установленные плагины и их инстансы на нодах).
  // Для уже работающих панелей автоматически активируются плагины используемых протоколов/сервисов, ничего не ломая.
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_repos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT,
        description TEXT,
        builtin INTEGER NOT NULL DEFAULT 0,
        cached_catalog TEXT,
        last_synced_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS installed_plugins (
        id TEXT PRIMARY KEY,
        repo_id TEXT NOT NULL,
        version TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        manifest_json TEXT NOT NULL,
        installed_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS server_plugin_instances (
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL,
        container_name TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'installed',
        last_error TEXT,
        installed_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (server_id, plugin_id)
      );
    `);

    db.prepare(`
      INSERT OR IGNORE INTO plugin_repos (id, name, url, description, builtin)
      VALUES ('official', 'Официальный каталог Dementia', NULL, 'Встроенные официальные плагины панели', 1)
    `).run();

    // Автоматическая миграция уже существующих установок: если в БД есть ноды/подписчики — активируем нужные плагины
    const hasAwg = Boolean(
      (db.prepare("SELECT 1 FROM servers WHERE protocol IS NULL OR protocol = 'awg' LIMIT 1").get()) ||
      (db.prepare('SELECT 1 FROM subscribers LIMIT 1').get()) ||
      (db.prepare('SELECT 1 FROM bridges LIMIT 1').get())
    );
    const hasVless = Boolean(db.prepare("SELECT 1 FROM servers WHERE protocol = 'vless' LIMIT 1").get());
    const hasRustdesk = Boolean(db.prepare('SELECT 1 FROM servers WHERE rustdesk_public_key IS NOT NULL LIMIT 1').get());

    const activate = db.prepare(`
      INSERT OR IGNORE INTO installed_plugins (id, repo_id, version, enabled, manifest_json)
      VALUES (?, 'official', ?, 1, '{}')
    `);
    if (hasAwg) activate.run('amneziawg', '1.0.0');
    if (hasVless) activate.run('vless-reality', '1.0.0');
    if (hasRustdesk) activate.run('rustdesk', '1.0.0');
  },

  // v27: постоянная ссылка на публичный репозиторий официального каталога плагинов
  () => {
    db.prepare(`
      UPDATE plugin_repos
      SET url = 'https://raw.githubusercontent.com/ghostoftheeleven/dementia-plugins/main/catalog.json',
          description = 'Официальный публичный репозиторий плагинов Dementia Panel'
      WHERE id = 'official' AND (url IS NULL OR url = '')
    `).run();
  },

  // v28: runtime-бандлы плагинов в БД — переживают перенос панели и потерю data/plugins
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_bundles (
        plugin_id TEXT NOT NULL,
        file TEXT NOT NULL CHECK (file IN ('server.mjs','client.mjs')),
        version TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        content BLOB NOT NULL,
        PRIMARY KEY (plugin_id, file)
      );
    `);
  },

  // v29: независимое состояние базового мониторинга хоста. `servers.status` по-прежнему описывает развёрнутый
  // VPN/операции с ним, а зелёный/красный индикатор сервера не должен зависеть от того, установлен ли AmneziaWG.
  () => {
    addColumn('servers', "monitor_status TEXT NOT NULL DEFAULT 'pending'");
    addColumn('servers', 'monitor_fail_count INTEGER NOT NULL DEFAULT 0');
    addColumn('servers', 'monitor_error TEXT');

    // Уже работающие до обновления ноды считаем доступными по их прежнему состоянию опроса. Для чистых серверов
    // без VPN учитываем ранее собранные системные метрики: они уже доказали, что хост отвечает по SSH.
    db.exec(`
      UPDATE servers
      SET monitor_status = CASE
        WHEN remote_panel_id IS NOT NULL THEN 'pending'
        WHEN status IN ('online', 'offline', 'error') THEN status
        ELSE 'pending'
      END,
      monitor_fail_count = fail_count,
      monitor_error = last_error
      WHERE remote_panel_id IS NULL;

      UPDATE servers
      SET monitor_status = 'online',
          monitor_fail_count = 0,
          monitor_error = NULL,
          last_seen = COALESCE(last_seen, (SELECT MAX(recorded_at) FROM server_metrics WHERE server_metrics.server_id = servers.id))
      WHERE remote_panel_id IS NULL
        AND status = 'uninstalled'
        AND EXISTS (SELECT 1 FROM server_metrics WHERE server_metrics.server_id = servers.id);
    `);
  },

  // v30: встроенный Uptime-мониторинг (HTTP/HTTPS, TCP, DNS) и история проверок.
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS uptime_monitors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('http', 'tcp', 'dns')),
        target TEXT NOT NULL,
        port INTEGER,
        interval_sec INTEGER NOT NULL DEFAULT 60,
        timeout_ms INTEGER NOT NULL DEFAULT 10000,
        expected_status INTEGER NOT NULL DEFAULT 200,
        keyword TEXT,
        check_ssl INTEGER NOT NULL DEFAULT 1,
        server_id INTEGER REFERENCES servers(id) ON DELETE SET NULL,
        notify_telegram INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'up', 'down')),
        last_checked_at TEXT,
        last_latency_ms INTEGER,
        last_error TEXT,
        ssl_expires_at TEXT,
        fail_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS uptime_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        monitor_id INTEGER NOT NULL REFERENCES uptime_monitors(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('up', 'down')),
        latency_ms INTEGER,
        error TEXT,
        checked_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_uptime_checks_monitor_time
        ON uptime_checks (monitor_id, checked_at DESC);
    `);
  },

  // v31: скоупленные API-ключи для внешних ботов и автоматизации (хранятся только как SHA-256).
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        scopes TEXT NOT NULL,
        created_by INTEGER REFERENCES admins(id) ON DELETE SET NULL,
        last_used_at TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  },

  // v32: теги серверов для группировки и массовых операций.
  () => {
    addColumn('servers', "tags TEXT NOT NULL DEFAULT '[]'");
  },
  // v33: история фоновой синхронизации. Храним результаты даже после удаления ноды.
  () => db.exec(`
    CREATE TABLE sync_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE sync_items (
      job_id INTEGER NOT NULL REFERENCES sync_jobs(id) ON DELETE CASCADE,
      server_id INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      error TEXT,
      PRIMARY KEY(job_id, server_id)
    );
  `),
  // v34: учёт месячного расхода нод с момента обновления панели.
  () => db.exec(`
    CREATE TABLE node_month_usage (
      server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      client_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      PRIMARY KEY (server_id, client_id)
    );
    CREATE TRIGGER record_month_usage AFTER UPDATE OF total_rx, total_tx ON clients
    WHEN (NEW.total_rx > OLD.total_rx OR NEW.total_tx > OLD.total_tx)
      AND EXISTS (SELECT 1 FROM servers WHERE id=NEW.server_id AND remote_panel_id IS NULL)
    BEGIN
      INSERT INTO node_month_usage(server_id,client_id,month,bytes)
      VALUES(NEW.server_id, NEW.id, strftime('%Y-%m','now'),
        MAX(0, NEW.total_rx - OLD.total_rx) + MAX(0, NEW.total_tx - OLD.total_tx))
      ON CONFLICT(server_id,client_id) DO UPDATE SET
        bytes=excluded.bytes + CASE WHEN month=excluded.month THEN bytes ELSE 0 END,
        month=excluded.month;
    END;
  `),
  // v35: последняя успешная синхронизация локальной ноды.
  () => addColumn('servers', 'last_peer_sync TEXT'),
  // v36: история сохраняется при удалении монитора.
  () => {
    addColumn('uptime_monitors', 'maintenance_start TEXT');
    addColumn('uptime_monitors', 'maintenance_end TEXT');
    addColumn('uptime_monitors', 'recheck_due INTEGER NOT NULL DEFAULT 0');
    db.exec(`
      CREATE TABLE uptime_incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        monitor_id INTEGER NOT NULL,
        server_id INTEGER,
        name TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        closed_at TEXT,
        maintenance INTEGER NOT NULL,
        reason TEXT
      );
      CREATE UNIQUE INDEX idx_open_incident ON uptime_incidents(monitor_id) WHERE closed_at IS NULL;
      INSERT INTO uptime_incidents(monitor_id,server_id,name,opened_at,maintenance)
        SELECT id,server_id,name,coalesce(last_checked_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')),0
        FROM uptime_monitors WHERE status='down';
    `);
  },
  // v37: постоянная защита от повторного использования TOTP-кода (переживает перезапуск панели).
  () => addColumn('admins', 'totp_last_step INTEGER NOT NULL DEFAULT -1'),
  // v38: почасовые дельты локальных клиентов, без идентификаторов клиентов.
  () => db.exec(`
    CREATE TABLE traffic_hours (
      hour INTEGER PRIMARY KEY,
      rx INTEGER NOT NULL,
      tx INTEGER NOT NULL
    );
    INSERT INTO settings(key,value) VALUES('traffic_since', unixepoch());
    CREATE TRIGGER traffic_hour_rollover AFTER INSERT ON traffic_hours BEGIN
      DELETE FROM traffic_hours WHERE hour < NEW.hour - 24 * 31;
    END;
    CREATE TRIGGER traffic_hour_update AFTER UPDATE OF total_rx, total_tx ON clients
    WHEN (NEW.total_rx > OLD.total_rx OR NEW.total_tx > OLD.total_tx)
      AND EXISTS (SELECT 1 FROM servers WHERE id=NEW.server_id AND remote_panel_id IS NULL)
    BEGIN
      INSERT INTO traffic_hours(hour,rx,tx)
      VALUES(unixepoch()/3600, MAX(0,NEW.total_rx-OLD.total_rx), MAX(0,NEW.total_tx-OLD.total_tx))
      ON CONFLICT(hour) DO UPDATE SET rx=rx+excluded.rx, tx=tx+excluded.tx;
    END;
  `),
  // v39: снимки настроек проверок перед изменением и удалением.
  () => db.exec(`
    CREATE TABLE uptime_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      monitor_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      actor TEXT NOT NULL,
      removed INTEGER NOT NULL,
      fields TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_uptime_revisions_age ON uptime_revisions(created_at);
  `),
  // v40: долгосрочная история системных метрик. Сырые точки дополнены Swap/uptime, а в rollups
  // заранее агрегируются 5m/1h/6h/1d — за 7 дней, месяц и год не читаются тысячи сырых строк.
  () => {
    addColumn('server_metrics', 'swap_total INTEGER');
    addColumn('server_metrics', 'swap_used INTEGER');
    addColumn('server_metrics', 'swap_free INTEGER');
    addColumn('server_metrics', 'swap_percent REAL');
    addColumn('server_metrics', 'uptime_seconds INTEGER');
    db.exec(`
      CREATE TABLE IF NOT EXISTS server_metrics_rollups (
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        bucket_sec INTEGER NOT NULL,
        bucket_start INTEGER NOT NULL,
        samples INTEGER NOT NULL,
        cpu_avg REAL,
        cpu_max REAL,
        load_avg REAL,
        cpu_cores INTEGER,
        ram_total INTEGER,
        ram_used_avg INTEGER,
        ram_free_avg INTEGER,
        ram_avg REAL,
        ram_max REAL,
        disk_total INTEGER,
        disk_used_avg INTEGER,
        disk_free_avg INTEGER,
        disk_avg REAL,
        disk_max REAL,
        swap_total INTEGER,
        swap_used_avg INTEGER,
        swap_free_avg INTEGER,
        swap_avg REAL,
        uptime_max INTEGER,
        PRIMARY KEY (server_id, bucket_sec, bucket_start)
      );
      CREATE INDEX IF NOT EXISTS idx_server_metrics_rollups_lookup
        ON server_metrics_rollups(server_id, bucket_sec, bucket_start);
    `);

    // Обновление с v39 не должно стирать уже накопленную историю: разворачиваем сырые строки во все бакеты.
    for (const bucketSec of [300, 3600, 21600, 86400]) {
      db.prepare(`
        INSERT OR REPLACE INTO server_metrics_rollups (
          server_id, bucket_sec, bucket_start, samples,
          cpu_avg, cpu_max, load_avg, cpu_cores,
          ram_total, ram_used_avg, ram_free_avg, ram_avg, ram_max,
          disk_total, disk_used_avg, disk_free_avg, disk_avg, disk_max,
          swap_total, swap_used_avg, swap_free_avg, swap_avg, uptime_max
        )
        SELECT
          server_id,
          ?,
          (CAST(strftime('%s', recorded_at) AS INTEGER) / CAST(? AS INTEGER)) * CAST(? AS INTEGER),
          COUNT(*),
          AVG(cpu_percent), MAX(cpu_percent), AVG(load_1m), MAX(cpu_cores),
          MAX(ram_total), CAST(AVG(ram_used) AS INTEGER), CAST(AVG(ram_free) AS INTEGER), AVG(ram_percent), MAX(ram_percent),
          MAX(disk_total), CAST(AVG(disk_used) AS INTEGER), CAST(AVG(disk_free) AS INTEGER), AVG(disk_percent), MAX(disk_percent),
          MAX(swap_total), CAST(AVG(swap_used) AS INTEGER), CAST(AVG(swap_free) AS INTEGER), AVG(swap_percent), MAX(uptime_seconds)
        FROM server_metrics
        GROUP BY server_id, (CAST(strftime('%s', recorded_at) AS INTEGER) / CAST(? AS INTEGER)) * CAST(? AS INTEGER)
      `).run(bucketSec, bucketSec, bucketSec, bucketSec, bucketSec);
    }
  },
  // v41: история цен провайдеров для финансовой аналитики. Хранит только целевой объект, сумму и валюту —
  // логины и пароли кабинетов в историю не попадают. Существующие цены переносятся с датой последнего обновления.
  () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS provider_price_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type TEXT NOT NULL,
        target_id INTEGER NOT NULL,
        amount REAL,
        currency TEXT NOT NULL,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_provider_price_history_target
        ON provider_price_history(target_type, target_id, recorded_at, id);
      INSERT INTO provider_price_history (target_type, target_id, amount, currency, recorded_at)
        SELECT target_type, target_id, amount, currency, COALESCE(updated_at, datetime('now'))
        FROM provider_accounts
        WHERE amount IS NOT NULL;
    `);
  },
  // v42: публичная статус-страница с группами компонентов, объявлениями и плановыми работами.
  () => {
    addColumn('uptime_monitors', 'component_group TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS status_announcements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL DEFAULT 'announcement',
        severity TEXT NOT NULL DEFAULT 'info',
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        starts_at TEXT,
        ends_at TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_status_announcements_active
        ON status_announcements(active, created_at);
    `);
  },
  // v43: расширенный учёт подписчиков — группы, метки, заметки, архив, тарифные шаблоны и история лимитов.
  () => {
    addColumn('subscribers', 'group_name TEXT');
    addColumn('subscribers', "tags TEXT NOT NULL DEFAULT '[]'");
    addColumn('subscribers', "notes TEXT NOT NULL DEFAULT ''");
    addColumn('subscribers', 'archived INTEGER NOT NULL DEFAULT 0');
    addColumn('subscribers', 'tariff_id INTEGER');
    db.exec(`
      CREATE TABLE IF NOT EXISTS subscriber_tariffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        days INTEGER,
        traffic_limit INTEGER NOT NULL DEFAULT 0,
        description TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT OR IGNORE INTO subscriber_tariffs (name, days, traffic_limit, description, sort_order) VALUES
        ('Тестовый', 3, 10737418240, '3 дня · 10 ГБ', 1),
        ('Стандарт', 30, 322122547200, '30 дней · 300 ГБ', 2),
        ('Расширенный', 30, 1099511627776, '30 дней · 1 ТБ', 3),
        ('Семейный', 90, 2199023255552, '90 дней · 2 ТБ', 4),
        ('Безлимитный', 365, 0, '365 дней · безлимит', 5);

      CREATE TABLE IF NOT EXISTS subscriber_limit_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subscriber_id INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        old_traffic_limit INTEGER,
        new_traffic_limit INTEGER,
        old_expire_at TEXT,
        new_expire_at TEXT,
        note TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_subscriber_limit_history_sub
        ON subscriber_limit_history(subscriber_id, created_at, id);
    `);
  },
  // v44: Plugin SDK v6 — изолированное KV-хранилище плагинов и история версий для отката.
  () => db.exec(`
    CREATE TABLE IF NOT EXISTS plugin_kv (
      plugin_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (plugin_id, key)
    );
    CREATE TABLE IF NOT EXISTS plugin_version_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      plugin_id TEXT NOT NULL,
      version TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      server_bundle BLOB,
      client_bundle BLOB,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_version_history_plugin
      ON plugin_version_history(plugin_id, id DESC);
  `),
  // v45: история пользовательских настроек, без данных доступа.
  () => db.exec(`
    CREATE TABLE settings_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      actor TEXT NOT NULL,
      fields TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      comment TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_settings_history_scope ON settings_history(scope, id DESC);
  `),
  // v46: удалённые шаблоны не участвуют в выборе тарифа и массовом продлении.
  () => db.exec(`
    CREATE TABLE tariff_trash (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      days INTEGER,
      traffic_limit INTEGER NOT NULL,
      description TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_tariff_trash_age ON tariff_trash(deleted_at);
  `),
  () => {
    addColumn('uptime_monitors', 'check_revision INTEGER NOT NULL DEFAULT 0');
    addColumn('uptime_monitors', 'history_after_id INTEGER NOT NULL DEFAULT 0');
  },
  () => {
    addColumn('uptime_incidents', 'history_after_id INTEGER NOT NULL DEFAULT 0');
    addColumn('uptime_incidents', 'history_until_id INTEGER');
    // Для открытого инцидента ещё известна граница текущей цели.
    db.exec(`UPDATE uptime_incidents SET history_after_id = COALESCE(
      (SELECT history_after_id FROM uptime_monitors WHERE id = uptime_incidents.monitor_id), 0
    ) WHERE closed_at IS NULL`);
  },
  // v49: пользовательские репозитории и закреплённые версии установленных плагинов сохраняются.
  () => db.exec(`
    UPDATE plugin_repos SET
      url = 'https://raw.githubusercontent.com/ghostoftheeleven/velafall-plugins/main/catalog.json',
      name = replace(name, 'Dementia', 'Velafall'),
      description = replace(description, 'Dementia', 'Velafall')
    WHERE id = 'official' AND url = 'https://raw.githubusercontent.com/ghostoftheeleven/dementia-plugins/main/catalog.json'
  `),
  // v50: независимый от VPN инвентарь. Адрес и имя не идентифицируют машину.
  () => {
    db.exec(`
      CREATE TABLE hosts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'agent' CHECK(kind = 'agent'),
        interval_seconds INTEGER NOT NULL DEFAULT 20 CHECK(interval_seconds IN (10,20,60)),
        desired_revision INTEGER NOT NULL DEFAULT 1,
        applied_revision INTEGER NOT NULL DEFAULT 0,
        hostname TEXT NOT NULL,
        secret_hash TEXT UNIQUE,
        metrics_json TEXT,
        last_seen TEXT,
        revoked_at TEXT
      );
      CREATE TABLE agent_invitations (
        token_hash TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        host_id INTEGER REFERENCES hosts(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_agent_invitations_expiry ON agent_invitations(expires_at);
    `);
    addColumn('servers', 'host_id INTEGER REFERENCES hosts(id) ON DELETE SET NULL');
  },
  // v51: исходящий канал управления. Старые агенты продолжают только мониторинг.
  () => {
    addColumn('hosts', 'management_enabled INTEGER NOT NULL DEFAULT 0');
    addColumn('hosts', "approved_services TEXT NOT NULL DEFAULT '[]'");
    db.exec(`
      CREATE TABLE agent_jobs (
        id TEXT PRIMARY KEY NOT NULL,
        host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
        server_id INTEGER REFERENCES servers(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL,
        target TEXT NOT NULL,
        action TEXT NOT NULL,
        state TEXT NOT NULL,
        result TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX idx_agent_jobs_host_state ON agent_jobs(host_id,state,created_at);
      CREATE INDEX idx_agent_jobs_queued ON agent_jobs(expires_at,host_id) WHERE state='queued';
    `);
  },
  // v52: transport is opt-in and remains selected across outages and revocation.
  () => {
    addColumn('servers', 'agent_plugin_id TEXT');
    db.exec('CREATE UNIQUE INDEX server_agent_plugin ON servers(host_id,agent_plugin_id) WHERE agent_plugin_id IS NOT NULL');
  },
  // v53: transport per service, independent of the existing VPN worker.
  () => {
    addColumn('server_plugin_instances', 'published_port INTEGER');
    db.exec(`
      CREATE TABLE agent_service_bindings (
        server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL,
        host_id INTEGER NOT NULL,
        PRIMARY KEY(server_id,plugin_id),
        UNIQUE(host_id,plugin_id)
      );
    `);
  },
  // v54: one-time permission for official plugins and opt-in Sirena telemetry.
  () => {
    addColumn('hosts', 'auto_plugins INTEGER NOT NULL DEFAULT 0');
    addColumn('hosts', 'sirena_enabled INTEGER NOT NULL DEFAULT 0');
    addColumn('hosts', 'sirena_snapshot TEXT');
  },
  // v55: structured heartbeat operations, independent of WSS and SSH.
  () => {
    addColumn('hosts', 'agent_release TEXT');
    addColumn('hosts', 'agent_updating INTEGER NOT NULL DEFAULT 0');
    db.exec(`
      CREATE TABLE agent_controls (
        id TEXT PRIMARY KEY, host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
        action TEXT NOT NULL, target TEXT, state TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE INDEX controls_history ON agent_controls(host_id, created_at DESC);
      CREATE UNIQUE INDEX controls_active ON agent_controls(host_id) WHERE finished_at IS NULL;
    `);
  },
  // v56: общий реестр карточек. Секреты и настройки транспорта остаются в профильных таблицах.
  () => {
    db.exec(`
      CREATE TABLE server_inventory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        server_id INTEGER UNIQUE REFERENCES servers(id) ON DELETE CASCADE,
        agent_id INTEGER REFERENCES hosts(id) ON DELETE CASCADE,
        CHECK(server_id IS NOT NULL OR agent_id IS NOT NULL)
      );
      CREATE INDEX inventory_agent ON server_inventory(agent_id);
      CREATE UNIQUE INDEX inventory_standalone ON server_inventory(agent_id) WHERE server_id IS NULL;
      INSERT INTO server_inventory(server_id,agent_id)
        SELECT id,host_id FROM servers;
      INSERT INTO server_inventory(agent_id)
        SELECT id FROM hosts WHERE revoked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM server_inventory WHERE agent_id=hosts.id);

      CREATE TRIGGER inventory_enroll AFTER INSERT ON hosts WHEN NEW.revoked_at IS NULL BEGIN
        INSERT INTO server_inventory(agent_id) VALUES(NEW.id);
      END;
      CREATE TRIGGER inventory_revoke AFTER UPDATE OF revoked_at ON hosts WHEN NEW.revoked_at IS NOT NULL BEGIN
        DELETE FROM server_inventory WHERE server_id IS NULL AND agent_id=NEW.id;
        UPDATE servers SET host_id=NULL WHERE host_id=NEW.id;
      END;
      CREATE TRIGGER inventory_add AFTER INSERT ON servers BEGIN
        DELETE FROM server_inventory WHERE server_id IS NULL AND agent_id=NEW.host_id;
        INSERT INTO server_inventory(server_id,agent_id) VALUES(NEW.id,NEW.host_id);
      END;
      CREATE TRIGGER inventory_link AFTER UPDATE OF host_id ON servers WHEN NEW.host_id IS NOT OLD.host_id BEGIN
        DELETE FROM server_inventory WHERE server_id IS NULL AND agent_id=NEW.host_id;
        UPDATE server_inventory SET agent_id=NEW.host_id WHERE server_id=NEW.id;
        INSERT INTO server_inventory(agent_id)
          SELECT id FROM hosts WHERE id=OLD.host_id AND revoked_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM server_inventory WHERE agent_id=OLD.host_id);
      END;
      CREATE TRIGGER inventory_remove AFTER DELETE ON servers WHEN OLD.host_id IS NOT NULL BEGIN
        INSERT INTO server_inventory(agent_id)
          SELECT id FROM hosts WHERE id=OLD.host_id AND revoked_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM server_inventory WHERE agent_id=OLD.host_id);
      END;
    `);
  },
  // v57: structured provenance for security events, separate from the public event projection.
  () => {
    addColumn('events', 'audit_actor TEXT');
    addColumn('events', 'audit_ip TEXT');
    addColumn('events', 'audit_service TEXT');
    addColumn('events', 'audit_port INTEGER');
  },
  // v58: monitoring belongs to the enrolled machine, independently of any plugin binding.
  () => {
    addColumn('hosts', 'agent_online INTEGER');
    addColumn('hosts', 'cpu_alert INTEGER NOT NULL DEFAULT 90');
    addColumn('hosts', 'ram_alert INTEGER NOT NULL DEFAULT 90');
    addColumn('hosts', 'disk_alert INTEGER NOT NULL DEFAULT 90');
    db.exec(`
      CREATE TABLE host_metrics (
        host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
        sampled_at INTEGER NOT NULL,
        cpu REAL, ram REAL, disk REAL, swap REAL, rx INTEGER, tx INTEGER, uptime INTEGER,
        PRIMARY KEY(host_id, sampled_at)
      );
      CREATE INDEX host_metrics_age ON host_metrics(sampled_at);
      CREATE INDEX agent_jobs_recent ON agent_jobs(created_at DESC);
      CREATE INDEX agent_controls_recent ON agent_controls(created_at DESC);
    `);
  },
  // v59: independent machine records and optional runtime modules.
  () => separateProfiles(db),
];

/** Версия схемы, которую умеет эта сборка панели (число миграций) */
export const SCHEMA_VERSION = migrations.length;

/**
 * Применяет недостающие миграции. `targetVersion` позволяет остановиться раньше — так тесты воспроизводят БД старой версии.
 */
export function initDatabase(targetVersion = migrations.length) {
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let version = current; version < Math.min(targetVersion, migrations.length); version++) {
    transaction(() => {
      migrations[version]();
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
  }
}
