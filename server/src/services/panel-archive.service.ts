import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isMarkedAsUntransferable, Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { dataDir } from '../config.js';
import { db, getSetting } from '../db/index.js';
import { ARCHIVE_DB_ENTRY, ARCHIVE_FORMAT, ArchiveContent, MigrationManifest, sealArchive } from '../utils/migration-archive.js';
import { exportSecretKey } from './secrets.service.js';
import { accountKeyPath, certPath, keyPath, SslService } from './ssl.service.js';
import { PANEL_VERSION } from './version.service.js';
import { sirenaFile } from './sirena-store.js';
import { makeArchive, verifyArchive, type ArchiveTask } from './panel-archive.worker.js';

function runTask<T>(task: ArchiveTask, transferList: ArrayBuffer[] = []): Promise<T> {
  return new Promise((resolve, reject) => {
    let entry = new URL('./panel-archive.worker.js', import.meta.url);
    // A source checkout uses tsx. The distributed JS build has no loader dependency.
    if (import.meta.url.endsWith('.ts')) {
      const url = new URL('./panel-archive.worker.ts', import.meta.url);
      const code = 'import { register } from ' + JSON.stringify(import.meta.resolve('tsx/esm/api')) +
        '; register(); await import(' + JSON.stringify(url.href) + ');';
      entry = new URL('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
    }
    const worker = new Worker(entry, {execArgv: [], workerData: {purpose: 'velafall:panel-archive', task}, transferList});
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Прервано создание или проверка копии панели')));
  });
}

export class PanelArchiveService {
  static create(recoveryKey: Buffer): Buffer {
    if (recoveryKey.length !== 32) throw new Error('Ключ резервной копии должен содержать 32 байта');
    const base = this.collectBase();
    return getSetting('plg_sirena_separate_database') === '1'
      ? makeArchive(base, recoveryKey, sirenaFile, dataDir) : sealArchive(base, recoveryKey);
  }

  static async createScheduled(key: Buffer) {
    if (getSetting('plg_sirena_separate_database') !== '1') return this.create(key);
    if (key.length !== 32) throw new Error('Ключ резервной копии должен содержать 32 байта');
    const bytes = await runTask<Uint8Array>({op: 'create', base: this.collectBase(), key, file: sirenaFile, directory: dataDir});
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  static verify(archive: Buffer, recoveryKey: Buffer) {
    if (recoveryKey.length !== 32) throw new Error('Ключ резервной копии должен содержать 32 байта');
    return verifyArchive(archive, recoveryKey, dataDir);
  }

  /** Takes ownership of the download. Use the returned buffer for the trial restore. */
  static async verifyDownloaded(archive: Buffer, key: Buffer) {
    if (getSetting('plg_sirena_separate_database') !== '1') return { ...this.verify(archive, key), archive };
    if (key.length !== 32) throw new Error('Ключ резервной копии должен содержать 32 байта');
    // Never detach a slab or another buffer's view. Our storage providers
    // normally allocate one dedicated backing store for a whole download.
    const source = archive.buffer;
    const owned = source instanceof ArrayBuffer && source.byteLength === archive.length && !isMarkedAsUntransferable(source)
      ? source : new Uint8Array(archive).buffer;
    const { info, bytes } = await runTask<{ info: ReturnType<typeof verifyArchive>; bytes: Uint8Array }>(
      {op:'verify', archive:Buffer.from(owned), key, directory:dataDir}, [owned]);
    return { ...info, archive: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  }

  private static collectBase(): ArchiveContent {
    const count = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
    const admin = db.prepare('SELECT username FROM admins ORDER BY id LIMIT 1').get() as { username: string } | undefined;
    const ssl = SslService.getStatus();
    const files: ArchiveContent['files'] = {
      [ARCHIVE_DB_ENTRY]: this.snapshotDatabase(),
      'secret.key': Buffer.from(exportSecretKey() + '\n'),
    };
    if (SslService.hasCertificate()) {
      files['ssl/fullchain.pem'] = fs.readFileSync(certPath);
      files['ssl/privkey.pem'] = fs.readFileSync(keyPath);
    }
    if (fs.existsSync(accountKeyPath)) files['ssl/acme-account.key'] = fs.readFileSync(accountKeyPath);
    const manifest: MigrationManifest = {
      format: ARCHIVE_FORMAT,
      panelVersion: PANEL_VERSION,
      dbVersion: (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      createdAt: new Date().toISOString(),
      adminUsername: admin?.username ?? null,
      counts: {
        servers: count('SELECT COUNT(*) AS c FROM servers WHERE remote_panel_id IS NULL'),
        remoteServers: count('SELECT COUNT(*) AS c FROM servers WHERE remote_panel_id IS NOT NULL'),
        clients: count('SELECT COUNT(*) AS c FROM clients'),
        subscribers: count('SELECT COUNT(*) AS c FROM subscribers'),
        partners: count('SELECT COUNT(*) AS c FROM partners'),
        remotePanels: count('SELECT COUNT(*) AS c FROM remote_panels'),
      },
      ssl: { enabled: ssl.enabled, mode: ssl.mode, domain: ssl.domain, expiresAt: ssl.expiresAt, hasFiles: Boolean(files['ssl/fullchain.pem'] && files['ssl/privkey.pem']) },
      port: Number(process.env.PORT) || 3001,
      publicUrl: getSetting('public_url'),
      cloudflareTokenSaved: Boolean(getSetting('cf_token')),
      sslEmail: getSetting('ssl_email'),
    };
    return { manifest, files };
  }

  private static snapshotDatabase(): Buffer {
    const tmp = path.join(dataDir, `backup-${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const snapshot = new DatabaseSync(tmp);
      try {
        snapshot.exec("DELETE FROM sessions; DELETE FROM agent_invitations; DELETE FROM agent_jobs; DELETE FROM agent_controls; UPDATE hosts SET agent_updating=0; DELETE FROM settings WHERE key = 'backup_operation_pending' OR key LIKE 'migration\\_%' ESCAPE '\\'");
      } finally {
        snapshot.close();
      }
      return fs.readFileSync(tmp);
    } finally {
      for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(tmp + suffix, { force: true });
    }
  }
}
