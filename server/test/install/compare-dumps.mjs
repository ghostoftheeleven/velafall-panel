// Сравнение двух выгрузок dump-db.mjs после обновления панели: каждая строка каждой прежней таблицы должна сохраниться без
// изменений (новые колонки и новые таблицы допустимы). Использование: node compare-dumps.mjs до.json после.json [таблица…]
// Таблицы после аргументов пропускаются.
import fs from 'node:fs';

const [beforeFile, afterFile, ...skip] = process.argv.slice(2);
const before = JSON.parse(fs.readFileSync(beforeFile, 'utf8'));
const after = JSON.parse(fs.readFileSync(afterFile, 'utf8'));
const problems = [];
let rows = 0;

// Служебные ключи, которые добавляют новые миграции схемы БД (v38: traffic_since)
const MIGRATION_SETTINGS_KEYS = new Set(['traffic_since']);
const upgraded = Number(after.__user_version) > Number(before.__user_version);

// v59 relocates service fields without changing values. Compare each original
// column against the row with the same ID across both physical tables.
if (before.__user_version < 59 && after.__user_version >= 59 && before.servers?.length) {
  const profiles = new Map(after.vpn_profiles.map(({server_id, ...row}) => [server_id, row]));
  after.servers = after.servers.map(row => ({ ...row, ...profiles.get(row.id) }));
}

for (const [table, beforeRows] of Object.entries(before)) {
  if (table === '__user_version' || skip.includes(table)) continue;
  const afterRows = after[table];
  if (!afterRows) {
    problems.push(`таблицы ${table} больше нет`);
    continue;
  }
  if (table === 'settings' && upgraded) {
    const beforeMap = new Map(beforeRows.map((r) => [r.key, r]));
    const afterMap = new Map(afterRows.map((r) => [r.key, r]));
    for (const [key, row] of beforeMap) {
      rows++;
      const next = afterMap.get(key);
      if (!next) {
        problems.push(`settings[${key}]: ключ пропал после обновления`);
        continue;
      }
      for (const [column, value] of Object.entries(row)) {
        if (JSON.stringify(next[column]) !== JSON.stringify(value)) {
          problems.push(`settings[${key}].${column}: «${value}» → «${next[column]}»`);
        }
      }
    }
    for (const [key, row] of afterMap) {
      // С v47 при первом запуске BackupService.syncEnvironment сохраняет отпечатки назначений.
      // Прежние значения всегда сравниваются в цикле выше.
      if (before.__user_version < 47 && after.__user_version >= 47
        && /^backup_(local|webdav|s3)_destination$/.test(key) && /^[a-f0-9]{64}$/.test(row.value)) continue;
      if (!beforeMap.has(key) && !MIGRATION_SETTINGS_KEYS.has(key)) {
        problems.push(`settings: неожиданный новый ключ «${key}»`);
      }
    }
    continue;
  }
  if (afterRows.length !== beforeRows.length) problems.push(`${table}: было ${beforeRows.length} строк, стало ${afterRows.length}`);
  beforeRows.forEach((row, index) => {
    rows++;
    for (const [column, value] of Object.entries(row)) {
      if (JSON.stringify(afterRows[index]?.[column]) !== JSON.stringify(value)) {
        problems.push(`${table}[${index}].${column}: «${value}» → «${afterRows[index]?.[column]}»`);
      }
    }
  });
}

console.log(`проверено строк: ${rows}; версия схемы ${before.__user_version} → ${after.__user_version}`);
if (problems.length) {
  console.log(problems.slice(0, 20).join('\n'));
  process.exit(1);
}
