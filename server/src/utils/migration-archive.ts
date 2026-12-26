import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

/**
 * Архив переноса панели: БД, ключ шифрования секретов и сертификат в одном зашифрованном файле.
 *
 * Ключи выводятся из кода переноса (25 случайных символов, ≈125 бит), который показывается администратору один раз:
 *  - `enc` шифрует архив (AES-256-GCM), поэтому его можно передавать и по обычному HTTP, и на чужом носителе;
 *  - `auth` — доказательство знания кода для запросов к прежней панели. Сам код по сети не передаётся.
 * Модуль не обращается к БД: импорт выполняется до того, как панель откроет файл БД.
 */

export const ARCHIVE_MAGIC = Buffer.from('DMPANEL1');
export const ARCHIVE_FORMAT = 1;
/** Предел размера расшифрованного архива (защита от «бомбы»); БД панели занимает единицы мегабайт */
const MAX_PLAIN_BYTES = 1024 * 1024 * 1024;
// Existing archives keep their gzip/JSON payload. When there is a second
// database, keep the same authenticated envelope and frame only its contents.
// Processing 1 MiB at a time avoids base64 strings the size of the SIEM store.
const SIRENA_HEADER = Buffer.from('SIRENA1\n');
export const ARCHIVE_BLOCK = 1024 ** 2;
export const MAX_STORE_BYTES = 360 * ARCHIVE_BLOCK;
export interface StoreSnapshot { size: number; blocks: Iterable<Buffer> }
/** Файлы, которые разрешено восстановить из архива (архив не может записать произвольный путь) */
/**
 * Имена в архиве — часть формата переноса между версиями: архив прежней панели (Demension) должен открываться новой.
 * Поэтому БД в архиве по-прежнему называется demension.db, а соль KDF не меняется.
 */
export const ARCHIVE_DB_ENTRY = 'demension.db';
export const ARCHIVE_FILES = [ARCHIVE_DB_ENTRY, 'sirena.db', 'secret.key', 'ssl/fullchain.pem', 'ssl/privkey.pem', 'ssl/acme-account.key'] as const;
export type ArchiveFileName = (typeof ARCHIVE_FILES)[number];

// Без похожих символов (O/0, I/1): код вводят вручную
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 25;
const KDF_SALT = Buffer.from('demension-panel-migration-v1');

export class MigrationArchiveError extends Error {}

/** На сервере уже есть панель с данными, а замена не разрешена (CLI завершается кодом 3, install.sh спрашивает подтверждение) */
export class ExistingDataError extends MigrationArchiveError {}

export interface MigrationManifest {
  format: number;
  panelVersion: string;
  /** Версия схемы БД (PRAGMA user_version) в архиве */
  dbVersion: number;
  createdAt: string;
  adminUsername: string | null;
  counts: { servers: number; remoteServers: number; clients: number; subscribers: number; partners: number; remotePanels: number };
  ssl: { enabled: boolean; mode: string | null; domain: string | null; expiresAt: string | null; hasFiles: boolean };
  /** Порт, на котором работала прежняя панель */
  port: number;
  publicUrl: string | null;
  cloudflareTokenSaved: boolean;
  sslEmail: string | null;
}

export interface ArchiveContent {
  manifest: MigrationManifest;
  files: Partial<Record<ArchiveFileName, Buffer>>;
}

/** Случайный код переноса вида XXXXX-XXXXX-XXXXX-XXXXX-XXXXX */
export function generateMigrationCode(): string {
  let raw = '';
  for (let i = 0; i < CODE_LENGTH; i++) raw += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return raw.match(/.{5}/g)!.join('-');
}

/** Приводит введённый код к каноническому виду (без дефисов и пробелов, заглавными) или возвращает null */
export function normalizeMigrationCode(input: string): string | null {
  const raw = String(input ?? '').toUpperCase().replace(/[\s-]/g, '');
  if (raw.length !== CODE_LENGTH) return null;
  for (const ch of raw) if (!CODE_ALPHABET.includes(ch)) return null;
  return raw;
}

export function deriveMigrationKeys(code: string): { encKey: Buffer; auth: string; signKey: Buffer } {
  const normalized = normalizeMigrationCode(code);
  if (!normalized) throw new MigrationArchiveError('Некорректный код переноса: ожидается 25 символов вида XXXXX-XXXXX-XXXXX-XXXXX-XXXXX');
  const ikm = Buffer.from(normalized, 'utf8');
  const derive = (info: string) => Buffer.from(crypto.hkdfSync('sha256', ikm, KDF_SALT, info, 32));
  return { encKey: derive('enc'), auth: derive('auth').toString('hex'), signKey: derive('sign') };
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Подпись запроса к прежней панели: HMAC-SHA256 от канонической строки
 * `method\npath\ntimestamp\nnonce\nsha256(body)`. Подпись привязана к телу (для /finish — к newUrl),
 * времени и одноразовому nonce, поэтому перехваченный запрос нельзя переиспользовать или изменить.
 */
export function signMigrationRequest(signKey: Buffer, method: string, path: string, timestamp: string, nonce: string, bodySha256: string): string {
  const canonical = [method.toUpperCase(), path, timestamp, nonce, bodySha256].join('\n');
  return crypto.createHmac('sha256', signKey).update(canonical, 'utf8').digest('hex');
}

/** Заголовки подписи для одного запроса новой панели к прежней */
export function migrationRequestHeaders(code: string, method: string, path: string, body: Buffer | string | null): Record<string, string> {
  const { signKey } = deriveMigrationKeys(code);
  const timestamp = Date.now().toString();
  const nonce = crypto.randomBytes(16).toString('hex');
  const bodySha256 = sha256Hex(body ?? '');
  return {
    'X-Migration-Timestamp': timestamp,
    'X-Migration-Nonce': nonce,
    'X-Migration-Signature': signMigrationRequest(signKey, method, path, timestamp, nonce, bodySha256),
  };
}

/** Значение для сравнения: на прежней панели хранится только SHA-256 доказательства */
export function hashAuth(auth: string): string {
  return crypto.createHash('sha256').update(auth).digest('hex');
}

function* blocksOf(data: Buffer) {
  for (let i = 0; i < data.length; i += ARCHIVE_BLOCK) yield data.subarray(i, i + ARCHIVE_BLOCK);
}

function lengthPrefix(n: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
}

function* archiveParts(content: ArchiveContent, snapshot?: StoreSnapshot) {
  const { 'sirena.db': db, ...files } = content.files;
  if (db && snapshot) throw new MigrationArchiveError('Повторная база Сирены в архиве');
  const store = snapshot ?? (db ? {size: db.length, blocks: blocksOf(db)} : null);
  const payload = {
    manifest: content.manifest,
    files: Object.fromEntries(Object.entries(files).map(([name, data]) => [name, (data as Buffer).toString('base64')])),
  };
  const plain = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  if (!store) {
    yield plain;
    return;
  }
  if (!store.size || store.size + (files[ARCHIVE_DB_ENTRY]?.length ?? 0) > MAX_STORE_BYTES) {
    throw new MigrationArchiveError('Превышен лимит баз панели в архиве. Проверьте хранение Сирены и создайте отдельный снимок.');
  }
  yield Buffer.concat([SIRENA_HEADER, lengthPrefix(plain.length), lengthPrefix(store.size), plain]);
  let remaining = store.size;
  for (const chunk of store.blocks) {
    if (!chunk.length || chunk.length !== Math.min(remaining, ARCHIVE_BLOCK)) throw new MigrationArchiveError('Некорректный блок базы Сирены');
    const packed = zlib.gzipSync(chunk, {level: 1});
    yield lengthPrefix(packed.length);
    yield packed;
    remaining -= chunk.length;
  }
  if (remaining) throw new MigrationArchiveError('Неполная копия базы Сирены');
}

export function sealArchive(content: ArchiveContent, encKey: Buffer, snapshot?: StoreSnapshot): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  cipher.setAAD(ARCHIVE_MAGIC);
  const encrypted: Buffer[] = [];
  for (const part of archiveParts(content, snapshot)) encrypted.push(cipher.update(part));
  encrypted.push(cipher.final());
  return Buffer.concat([ARCHIVE_MAGIC, iv, cipher.getAuthTag(), ...encrypted]);
}

export function openArchive(archive: Buffer, encKey: Buffer): ArchiveContent {
  return decodeArchive(archive, encKey);
}

// The destination belongs to a private staging directory chosen by the caller.
// No bytes are written until the entire encrypted envelope has been verified.
export function openArchiveStaged(archive: Buffer, encKey: Buffer, destination: string) {
  let fd: number | undefined;
  let complete = false;
  try {
    const write = (data: Buffer) => {
      fd ??= fs.openSync(destination, 'wx', 0o600);
      fs.writeFileSync(fd, data);
    };
    const content = decodeArchive(archive, encKey, write);
    if (content.files['sirena.db']) {
      write(content.files['sirena.db']);
      delete content.files['sirena.db'];
    }
    if (fd !== undefined) fs.fsyncSync(fd);
    complete = true;
    return { ...content, store: fd !== undefined ? destination : null };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      if (!complete) fs.rmSync(destination, {force:true});
    }
  }
}

function decodeArchive(archive: Buffer, encKey: Buffer, writeStore?: (data: Buffer) => void): ArchiveContent {
  const headerLength = ARCHIVE_MAGIC.length + 12 + 16;
  if (archive.length <= headerLength || !archive.subarray(0, ARCHIVE_MAGIC.length).equals(ARCHIVE_MAGIC)) {
    throw new MigrationArchiveError('Это не архив переноса панели Dementia (или файл повреждён)');
  }
  let plain: Buffer;
  try {
    const iv = archive.subarray(ARCHIVE_MAGIC.length, ARCHIVE_MAGIC.length + 12);
    const tag = archive.subarray(ARCHIVE_MAGIC.length + 12, headerLength);
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    decipher.setAAD(ARCHIVE_MAGIC);
    decipher.setAuthTag(tag);
    const body = decipher.update(archive.subarray(headerLength));
    const tail = decipher.final();
    plain = tail.length ? Buffer.concat([body, tail]) : body;
  } catch {
    throw new MigrationArchiveError('Не удалось расшифровать архив: неверный код переноса или файл повреждён');
  }

  let payload: any;
  let storeBytes = 0, offset = 0;
  try {
    let json = plain;
    if (plain.subarray(0, SIRENA_HEADER.length).equals(SIRENA_HEADER)) {
      const start = SIRENA_HEADER.length + 8;
      offset = start + plain.readUInt32BE(SIRENA_HEADER.length);
      storeBytes = plain.readUInt32BE(SIRENA_HEADER.length + 4);
      if (offset >= plain.length || !storeBytes || storeBytes > MAX_STORE_BYTES) throw new Error();
      json = plain.subarray(start, offset);
    }
    payload = JSON.parse(zlib.gunzipSync(json, { maxOutputLength: MAX_PLAIN_BYTES - storeBytes }).toString('utf8'));
  } catch {
    throw new MigrationArchiveError('Архив повреждён или слишком велик');
  }

  const manifest = payload?.manifest;
  if (!manifest || manifest.format !== ARCHIVE_FORMAT) {
    throw new MigrationArchiveError(`Неподдерживаемый формат архива (${manifest?.format ?? '?'}): обновите панель на этом сервере`);
  }
  const files: ArchiveContent['files'] = {};
  for (const [name, data] of Object.entries(payload.files ?? {})) {
    if (!(ARCHIVE_FILES as readonly string[]).includes(name) || typeof data !== 'string') {
      throw new MigrationArchiveError(`В архиве неожиданный файл: ${JSON.stringify(name).slice(0, 80)}`);
    }
    files[name as ArchiveFileName] = Buffer.from(data, 'base64');
  }
  if (!files[ARCHIVE_DB_ENTRY] || !files['secret.key']) {
    throw new MigrationArchiveError('В архиве нет базы данных или ключа шифрования');
  }
  if (storeBytes) {
    try {
      if (files['sirena.db'] || storeBytes + files[ARCHIVE_DB_ENTRY].length > MAX_STORE_BYTES) throw new Error();
      const restored = writeStore ? undefined : Buffer.alloc(storeBytes);
      for (let pos = 0; pos < storeBytes; pos += ARCHIVE_BLOCK) {
        const n = plain.readUInt32BE(offset);
        offset += 4;
        if (!n || n > 2 * ARCHIVE_BLOCK || offset + n > plain.length) throw new Error();
        const size = Math.min(ARCHIVE_BLOCK, storeBytes - pos);
        const data = zlib.gunzipSync(plain.subarray(offset, offset + n), {maxOutputLength: size});
        if (data.length !== size) throw new Error();
        if (restored) data.copy(restored, pos);
        else writeStore!(data);
        offset += n;
      }
      if (offset !== plain.length) throw new Error();
      if (restored) files['sirena.db'] = restored;
    } catch (error) {
      if (error instanceof Error && 'syscall' in error) throw error;
      throw new MigrationArchiveError('Повреждена копия базы Сирены');
    }
  }
  return { manifest: manifest as MigrationManifest, files };
}
