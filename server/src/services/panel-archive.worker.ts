import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { ARCHIVE_BLOCK, ARCHIVE_DB_ENTRY, ArchiveContent, MAX_STORE_BYTES, openArchiveStaged, sealArchive } from '../utils/migration-archive.js';
import { assertSirenaStore } from './sirena-store.js';

type TaskBase = { directory: string; key: Buffer };
export type ArchiveTask = TaskBase & (
  { op: 'create'; base: ArchiveContent; file: string } |
  { op: 'verify'; archive: Buffer }
);

function* blocks(file: string, size: number) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(ARCHIVE_BLOCK);
    for (let pos = 0; pos < size; pos += ARCHIVE_BLOCK) {
      const n = Math.min(size - pos, chunk.length);
      if (fs.readSync(fd, chunk, 0, n, pos) !== n) throw new Error('Не удалось прочитать снимок Сирены');
      yield chunk.subarray(0, n);
    }
  } finally { fs.closeSync(fd); }
}

export function makeArchive(base: ArchiveContent, key: Buffer, file: string, directory: string) {
  const dir = fs.mkdtempSync(path.join(directory, '.snapshot-'));
  const tmp = path.join(dir, 'sirena.db');
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const live = Number(db.prepare('SELECT (page_count-freelist_count)*page_size AS n FROM pragma_page_count,pragma_freelist_count,pragma_page_size').get()?.n);
      if (live + base.files[ARCHIVE_DB_ENTRY]!.length > MAX_STORE_BYTES) {
        throw new Error('Базы панели превышают лимит архива 360 МиБ. Проверьте хранение и создайте отдельный снимок Сирены.');
      }
      db.prepare('VACUUM INTO ?').run(tmp);
    } finally { db.close(); }
    // A disabled plugin may have an older or damaged store. Refuse to
    // rotate good backups in favour of an archive we cannot restore.
    const snapshot = new DatabaseSync(tmp, {readOnly:true});
    try { assertSirenaStore(snapshot); } finally { snapshot.close(); }
    const size = fs.statSync(tmp).size;
    return sealArchive(base, key, {size, blocks: blocks(tmp, size)});
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export function verifyArchive(archive: Buffer, key: Buffer, directory: string) {
  const tmp = fs.mkdtempSync(path.join(directory, '.verify-'));
  try {
    const { manifest, files, store: staged } = openArchiveStaged(archive, key, path.join(tmp, 'sirena.db'));
    const dbBuf = files[ARCHIVE_DB_ENTRY];
    if (!dbBuf?.length) throw new Error('В архиве отсутствует файл базы данных');
    if (!files['secret.key']?.toString('utf8').trim()) throw new Error('В архиве отсутствует мастер-ключ secret.key');
    if (staged) {
      const store = new DatabaseSync(staged, { readOnly: true });
      try { assertSirenaStore(store); } finally { store.close(); }
    }
    const file = path.join(tmp, 'panel.db');
    fs.writeFileSync(file, dbBuf, { mode: 0o600 });
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      const integrity = check.prepare('PRAGMA integrity_check').get()?.integrity_check;
      if (integrity !== 'ok') throw new Error(`Нарушена целостность SQLite: ${integrity ?? 'неизвестная ошибка'}`);
      const ver = Number(check.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      if (ver <= 0) throw new Error('Некорректная версия схемы БД в резервной копии');
      const marked = check.prepare("SELECT 1 FROM settings WHERE key='plg_sirena_separate_database' AND value='1'").get();
      if (marked && !staged) throw new Error('В архиве отсутствует база событий Сирены');
      if (!marked && staged) throw new Error('База событий не связана с этой копией панели');
      return { dbVersion: ver, panelVersion: manifest.panelVersion, createdAt: manifest.createdAt };
    } finally { check.close(); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Worker inputs come from the panel. No user-supplied filesystem paths or code.
// Vitest may itself use worker threads. Act only on this module's own request.
if (parentPort && workerData?.purpose === 'velafall:panel-archive') {
  const task: ArchiveTask = workerData.task;
  const key = Buffer.from(task.key);
  try {
    if (task.op === 'create') {
      const files: ArchiveContent['files'] = {};
      for (const [name, data] of Object.entries(task.base.files)) files[name as keyof typeof files] = Buffer.from(data);
      const archive = makeArchive({manifest: task.base.manifest, files}, key, task.file, task.directory);
      parentPort.postMessage(archive, [archive.buffer as ArrayBuffer]);
    } else {
      const bytes = task.archive;
      const info = verifyArchive(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), key, task.directory);
      parentPort.postMessage({info, bytes}, [bytes.buffer as ArrayBuffer]);
    }
  } finally { key.fill(0); task.key.fill(0); }
}
