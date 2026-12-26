import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { dataDir, dbFile } from '../config.js';

export const sirenaFile = path.join(dataDir, 'sirena.db');
const STORE_VERSION = 1;
const ACTIVE_STORE = 0x53495232; // SIR2, written only after the panel commits the migration.
const identifier = (value: string) => {
  if (!/^plg_sirena_[a-z0-9_]+$/.test(value)) throw new Error('Некорректное имя таблицы Сирены');
  return `"${value}"`;
};

// The panel connection is only a source of inventory and the security journal.
// The plugin's writes, indexes, checkpoints and long-lived readers use a different WAL.
function attachInventory(store: DatabaseSync, source: string) {
  store.prepare('ATTACH DATABASE ? AS panel').run(pathToFileURL(source).href + '?mode=ro');
}

function legacyTables(db: DatabaseSync) {
  return db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name GLOB 'plg_sirena_*' ORDER BY rowid")
    .all() as {name: string; sql: string}[];
}

function checkSchema(store: DatabaseSync) {
  const app = store.prepare('PRAGMA application_id').get()?.application_id;
  if ((app !== 0 && app !== ACTIVE_STORE) || store.prepare('PRAGMA user_version').get()?.user_version !== STORE_VERSION ||
    store.prepare(`SELECT 1 FROM sqlite_master WHERE type IN ('view','trigger')
      OR (type='table' AND name NOT GLOB 'plg_sirena_*' AND name NOT GLOB 'sqlite_*')`).get()) {
    throw new Error('Не удалось проверить базу событий Сирены');
  }
}

// An older updater can roll back only the main DB after a late health-check
// failure. Keep the entire failed attempt and migrate the restored legacy
// tables afresh. Never treat an unverified, partially copied file this way.
function preserveAfterRollback(file: string) {
  const probe = new DatabaseSync(file, {readOnly:true});
  try {
    if (probe.prepare('PRAGMA application_id').get()?.application_id !== ACTIVE_STORE) return;
    checkSchema(probe);
  } finally { probe.close(); }
  const old = new DatabaseSync(file);
  try {
    // Fold any committed WAL into the main file first. A busy or damaged
    // store stays in place, with both histories still available.
    old.exec('PRAGMA busy_timeout=1000');
    if (old.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
      throw new Error('Не удалось закрыть отдельный журнал Сирены после отката');
    }
    assertSirenaStore(old);
  } finally { old.close(); }
  const backupDir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(backupDir, {recursive:true, mode:0o700});
  const dir = fs.mkdtempSync(path.join(backupDir,'sirena-after-rollback-'));
  fs.renameSync(file, path.join(dir,'sirena.db'));
  console.warn('[SIRENA] После отката панели прежний журнал сохранён в',dir);
}

export function assertSirenaStore(store: DatabaseSync): void {
  checkSchema(store);
  if (store.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') {
    throw new Error('Нарушена целостность базы событий Сирены');
  }
}

/** Согласованный локальный снимок вместе с зафиксированными транзакциями WAL. */
export function exportSirenaSnapshot(destination: string, source = sirenaFile) {
  const file = path.resolve(destination);
  if (!fs.lstatSync(source).isFile() || fs.existsSync(file)) {
    throw new Error('Укажите исходную базу Сирены и новый файл для снимка');
  }
  const dir = fs.mkdtempSync(path.join(path.dirname(file), '.sirena-export-'));
  const tmp = path.join(dir, 'snapshot.db');
  try {
    const db = new DatabaseSync(source, {readOnly: true});
    try {
      checkSchema(db);
      db.exec('PRAGMA cache_size=-4096; PRAGMA temp_store=FILE; PRAGMA busy_timeout=5000');
      db.prepare('VACUUM INTO ?').run(tmp);
    } finally { db.close(); }
    fs.chmodSync(tmp, 0o600);
    const check = new DatabaseSync(tmp, {readOnly: true});
    try { assertSirenaStore(check); } finally { check.close(); }
    // Exclusive publication on the same filesystem. Never replace an existing backup.
    fs.linkSync(tmp, file);
    return fs.statSync(file).size;
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

// Compare by the preserved rowid (or the full primary key). EXCEPT alone would
// hide duplicate rows and require a temporary copy of the entire journal.
function verifyCopy(copy: DatabaseSync, tables: ReturnType<typeof legacyTables>) {
  const mismatch = () => { throw new Error('Данные прежней Сирены изменились во время переноса'); };
  const schema = new Map(legacyTables(copy).map(t => [t.name, t.sql]));
  if (tables.length !== schema.size) mismatch();
  for (const { name, sql } of tables) {
    if (schema.get(name) !== sql) mismatch();
    const table = identifier(name);
    const cols = copy.prepare(`PRAGMA main.table_info(${table})`).all() as {name: string; pk: number}[];
    if (cols.some(c => !/^[a-z_][a-z0-9_]*$/i.test(c.name))) mismatch();
    const fields = cols.map(c => `"${c.name}"`);
    const keys = /\bWITHOUT\s+ROWID\b/i.test(sql) ? fields.filter((_, i) => cols[i].pk) : ['rowid'];
    if (!keys.length) mismatch();
    const where = keys.map(c => `p.${c} = s.${c}`).join(' AND ');
    const same = fields.map(c => `p.${c} COLLATE BINARY IS s.${c} AND typeof(p.${c})=typeof(s.${c})`).join(' AND ');
    if (copy.prepare(`SELECT 1 WHERE (SELECT count(*) FROM panel.${table})<>(SELECT count(*) FROM main.${table})
      OR EXISTS(SELECT 1 FROM panel.${table} p WHERE NOT EXISTS
        (SELECT 1 FROM main.${table} s WHERE ${where} AND ${same}))`).get()) mismatch();
  }
  if (copy.prepare("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get()) {
    if (copy.prepare(`SELECT 1 FROM panel.sqlite_sequence p WHERE p.name GLOB 'plg_sirena_*'
      AND NOT EXISTS(SELECT 1 FROM main.sqlite_sequence s WHERE s.name=p.name AND s.seq=p.seq)`).get()) mismatch();
  }
}

// Run before the first registration (including old versions and a plugin rollback).
// Publish only a complete copy. A crash before publication leaves the source intact.
// A crash after publication repeats only removal of the verified original.
function provision(panel: DatabaseSync, source: string, file: string) {
  const tables = legacyTables(panel);
  const marker = 'plg_sirena_separate_database';
  const moved = panel.prepare('SELECT value FROM settings WHERE key=?').get(marker)?.value === '1';
  if (!moved && tables.length && fs.existsSync(file)) preserveAfterRollback(file);
  if (!fs.existsSync(file)) {
    if (moved) throw new Error('Отсутствует sirena.db. Восстановите файл из копии панели.');
    if (['-wal','-shm','-journal'].some(suffix => fs.existsSync(file+suffix))) {
      throw new Error('Обнаружены части базы Сирены без основного файла. Восстановите согласованную копию.');
    }
    const staging = fs.mkdtempSync(path.join(path.dirname(file), '.sirena-'));
    const tmp = path.join(staging, 'store.db');
    try {
      const store = new DatabaseSync(tmp);
      try {
        fs.chmodSync(tmp, 0o600);
        attachInventory(store, source);
        store.exec('PRAGMA foreign_keys=OFF; PRAGMA auto_vacuum=INCREMENTAL; BEGIN');
        for (const { name, sql } of tables) {
          const table = identifier(name);
          store.exec(sql);
          const rowid = /\bWITHOUT\s+ROWID\b/i.test(sql) ? '' : 'rowid,';
          store.exec(`INSERT INTO main.${table} (${rowid}${store.prepare('PRAGMA main.table_info('+table+')').all()
            .map(c => '"'+String(c.name).replaceAll('"', '""')+'"').join(',')}) SELECT ${rowid}* FROM panel.${table}`);
          for (const row of panel.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(name)) {
            store.exec(String(row.sql));
          }
        }
        // Keep AUTOINCREMENT high watermarks even for empty tables after retention.
        if (tables.length && store.prepare("SELECT 1 FROM main.sqlite_master WHERE name='sqlite_sequence'").get()) {
          store.exec(`DELETE FROM main.sqlite_sequence;
            INSERT INTO main.sqlite_sequence SELECT name,seq FROM panel.sqlite_sequence WHERE name GLOB 'plg_sirena_*'`);
        }
        store.exec(`PRAGMA user_version=${STORE_VERSION}; COMMIT`);
        assertSirenaStore(store);
      } finally { store.close(); }
      fs.renameSync(tmp, file);
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }
  if (moved && !tables.length) return;
  const copy = new DatabaseSync(file, { readOnly:true });
  try {
    assertSirenaStore(copy);
    if (moved && tables.length) throw new Error('Обнаружены две базы Сирены с независимыми данными');
    attachInventory(copy, source);
    panel.exec('SAVEPOINT sirena_move');
    try {
      // Acquire the panel write lock before taking the comparison snapshot.
      panel.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,'1')").run(marker);
      const current = legacyTables(panel);
      verifyCopy(copy, current);
      for (const {name} of current.reverse()) panel.exec(`DROP TABLE main.${identifier(name)}`);
      panel.exec('RELEASE sirena_move');
    } catch (error) {
      panel.exec('ROLLBACK TO sirena_move; RELEASE sirena_move');
      throw error;
    }
  } finally { copy.close(); }
}

export function openSirenaStore(panel: DatabaseSync, source = dbFile, file = sirenaFile) {
  if (fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Недопустимый файл базы Сирены');
  }
  provision(panel, source, file);
  const store = new DatabaseSync(file);
  try {
    checkSchema(store);
    if (store.prepare('PRAGMA application_id').get()?.application_id !== ACTIVE_STORE) {
      store.exec(`PRAGMA application_id=${ACTIVE_STORE}`);
    }
    store.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA cache_size=-4096; PRAGMA temp_store=FILE');
    attachInventory(store, source);
  } catch (error) { store.close(); throw error; }
  let depth = 0;
  function transaction<T>(fn: () => T): T {
    if (depth) return fn();
    // Deferred BEGIN allows the read-only, attached inventory to remain read-only.
    store.exec('BEGIN');
    depth++;
    try {
      const result = fn();
      store.exec('COMMIT');
      return result;
    } catch (error) {
      store.exec('ROLLBACK');
      throw error;
    } finally { depth--; }
  }
  return { db: store, transaction, close: () => store.close() };
}
