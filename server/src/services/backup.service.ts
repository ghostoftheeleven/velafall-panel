import { S3BackupStorage } from './s3-backup-storage.js';
import { LocalBackupStorage } from './local-backup-storage.js';
import { beginBackupOperation } from './backup-operations.js';
import { checkRestore } from './restore-check.js';
import { panelEnv } from '../utils/env.js';
import { dataDir } from '../config.js';
import { HttpError } from '../utils/http.js';
import crypto from 'node:crypto';
import { getSetting, setSetting, transaction } from '../db/index.js';
import { decryptSecret, encryptSecret } from './secrets.service.js';
import { PanelArchiveService } from './panel-archive.service.js';
import { BACKUP_FILE_NAME_PATTERN, BackupStorage, GoogleDriveStorage, WebDavStorage, YandexDiskStorage } from './backup-storage.js';
import { MigrationService } from './migration.service.js';
import { EventService } from './event.service.js';
import { PluginRuntime } from './plugin-runtime.service.js';

const BACKUP_RETRY_BASE_MS = 5 * 60_000;
const BACKUP_RETRY_MAX_MS = 6 * 3_600_000;
const BACKUP_VERIFY_INTERVAL_MS = 7 * 24 * 3_600_000;
const BACKUP_RETRY_COUNT_KEY = 'backup_retry_count';
const BACKUP_NEXT_RETRY_KEY = 'backup_next_retry_at';
const BACKUP_NAME_DATE_PATTERN = /^dementia-[a-f0-9]{32}-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z\.dpm$/;

function instanceId(): string {
  const current = getSetting('backup_instance_id');
  if (current) return current;
  const id = crypto.randomBytes(16).toString('hex');
  setSetting('backup_instance_id', id);
  return id;
}

async function ownedFiles(storage: BackupStorage) {
  const id = getSetting('backup_instance_id');
  return (await storage.list()).filter(file => id && BACKUP_FILE_NAME_PATTERN.exec(file.name)?.[1] === id);
}

export const backupProviders = { yandex: 'Яндекс Диск', google: 'Google Drive', local: 'Локальный каталог', webdav: 'WebDAV', s3: 'S3' };
export type BackupProvider = keyof typeof backupProviders;

export function isBackupProvider(value: unknown): value is BackupProvider {
  return typeof value === 'string' && Object.hasOwn(backupProviders, value);
}
// На входе архивы от новых к старым. Неделя по UTC начинается в понедельник.
export function gfsKeep(times: number[]) {
  const limits = [24, 7, 4, 12];
  const seen = limits.map(() => new Set<number>());
  const keep = new Set<number>();
  for (const time of times) {
    const date = new Date(time);
    const day = Math.floor(time / 86400000);
    const buckets = [Math.floor(time / 3600000), day, Math.floor((day + 3) / 7), date.getUTCFullYear() * 12 + date.getUTCMonth()];
    buckets.forEach((bucket, i) => {
      if (seen[i].size >= limits[i] || seen[i].has(bucket)) return;
      seen[i].add(bucket);
      keep.add(time);
    });
  }
  return keep;
}

function other(provider: BackupProvider): BackupProvider {
  return provider === 'google' ? 'yandex' : 'google';
}

type CheckResult = 'list' | 'download' | 'integrity' | 'restore' | 'success';
interface BackupCheck {
  at: string;
  file: string | null;
  result: CheckResult;
  duration_ms: number;
}

// В историю не попадают ответы провайдеров, исключения и параметры подключения.
function history(provider: BackupProvider): BackupCheck[] {
  try {
    const rows = JSON.parse(getSetting(`backup_${provider}_checks`) ?? '[]');
    if (!Array.isArray(rows)) return [];
    return rows.slice(0, 20).flatMap(row => {
      if (!row || typeof row.at !== 'string' || !Number.isFinite(Date.parse(row.at))
        || !['list', 'download', 'integrity', 'restore', 'success'].includes(row.result)
        || !Number.isSafeInteger(row.duration_ms) || row.duration_ms < 0
        || (row.file !== null && (typeof row.file !== 'string' || !BACKUP_FILE_NAME_PATTERN.test(row.file)))) return [];
      return [{ at: new Date(row.at).toISOString(), file: row.file, result: row.result, duration_ms: row.duration_ms }];
    });
  } catch {
    return [];
  }
}

function verification(provider: BackupProvider) {
  const prefix = `backup_${provider}_`;
  return {
    last_verified_at: getSetting(prefix + 'last_verified_at'),
    last_verified_file: getSetting(prefix + 'last_verified_file'),
    last_verify_error: getSetting(prefix + 'last_verify_error'),
    restore_check_ms: Number(getSetting(prefix + 'restore_check_ms')) || null,
  };
}

export interface BackupSettings extends ReturnType<typeof verification> {
  mirror_provider: BackupProvider;
  mirror_retention: number;
  mirror_verify: boolean;
  mirror_status: ReturnType<typeof verification>;
  mirror: boolean;
  gfs: boolean;
  enabled: boolean;
  provider: BackupProvider;
  interval_hours: number;
  retention: number;
  yandex_username: string;
  yandex_password_saved: boolean;
  google_client_id: string;
  google_client_secret_saved: boolean;
  google_refresh_token_saved: boolean;
  google_folder_id: string;
  last_run: string | null;
  last_error: string | null;
}

export class BackupService {
  private static running = false;
  private static verifying = false;

  static get busy(): boolean { return this.running || this.verifying; }

  static getSettings(): BackupSettings {
    const primary = getSetting('backup_provider');
    const provider = isBackupProvider(primary) ? primary : 'yandex';
    const secondary = getSetting('backup_mirror_provider');
    const mirrorProvider = isBackupProvider(secondary) && secondary !== provider ? secondary : other(provider);
    return {
      provider,
      ...verification(provider),
      mirror_provider: mirrorProvider,
      mirror_status: verification(mirrorProvider),
      mirror_retention: Number(getSetting('backup_mirror_retention')) || 0,
      mirror_verify: getSetting('backup_mirror_verify') === '1',
      mirror: getSetting('backup_mirror') === '1',
      gfs: getSetting('backup_gfs') === '1',
      enabled: getSetting('backup_enabled') === '1',
      interval_hours: Number(getSetting('backup_interval_hours')) || 24,
      retention: Number(getSetting('backup_retention')) || 10,
      yandex_username: getSetting('backup_yandex_username') ?? '',
      yandex_password_saved: Boolean(getSetting('backup_yandex_password')),
      google_client_id: getSetting('backup_google_client_id') ?? '',
      google_client_secret_saved: Boolean(getSetting('backup_google_client_secret')),
      google_refresh_token_saved: Boolean(getSetting('backup_google_refresh_token')),
      google_folder_id: getSetting('backup_google_folder_id') ?? '',
      last_run: getSetting('backup_last_run'),
      last_error: getSetting('backup_last_error'),
    };
  }

  // Старый проверенный архив остаётся защищён от ротации до новой успешной проверки.
  static resetDestination(provider: BackupProvider) {
    const prefix = 'backup_' + provider + '_';
    const verified = getSetting(prefix + 'last_verified_file');
    if (verified) setSetting(prefix + 'protected_file', verified);
    for (const field of ['last_verified_at', 'last_verified_file', 'last_verify_error', 'restore_check_ms', 'verify_retry_at']) {
      setSetting(prefix + field, null);
    }
  }

  static resetSchedule() {
    setSetting('backup_last_run', null);
    setSetting('backup_last_error', null);
    this.clearRetryBackoff();
  }

  static syncEnvironment() {
    const settings = this.getSettings();
    const targets = {
      local: [panelEnv('BACKUP_DIR') || dataDir + '/archives'],
      webdav: [panelEnv('WEBDAV_URL'), panelEnv('WEBDAV_USER')],
      s3: ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY'].map(key => panelEnv(key)),
    };
    transaction(() => {
      for (const provider of Object.keys(targets) as Array<keyof typeof targets>) {
        const key = 'backup_' + provider + '_destination';
        const fingerprint = crypto.createHash('sha256').update(JSON.stringify(targets[provider])).digest('hex');
        const previous = getSetting(key);
        if (previous === fingerprint) continue;
        if (previous) {
          this.resetDestination(provider);
          if (settings.provider === provider || (settings.mirror && settings.mirror_provider === provider)) this.resetSchedule();
        }
        setSetting(key, fingerprint);
      }
    });
  }

  static settingsWithHistory() {
    return { ...this.getSettings(), revision: this.listRevision, checks: { webdav: history('webdav'), s3: history('s3'), local: history('local'), google: history('google'), yandex: history('yandex') } };
  }

  static recoveryKey(): string {
    const existing = decryptSecret(getSetting('backup_recovery_key'));
    if (existing && Buffer.from(existing, 'base64').length === 32) return existing;
    const created = crypto.randomBytes(32).toString('base64');
    setSetting('backup_recovery_key', encryptSecret(created));
    return created;
  }

  static async runNow(): Promise<{ success: boolean; error?: string }> {
    if (this.verifying) return { success: false, error: 'Идёт проверка резервной копии' };
    if (this.running) return { success: false, error: 'Резервное копирование уже выполняется' };
    if (MigrationService.isBackgroundPaused()) return { success: false, error: 'Копирование недоступно во время переноса панели' };
    const operation = beginBackupOperation('backup');
    let outcome: 'failed' | 'warning' | 'success' = 'failed';
    this.running = true;
    try {
      await PluginRuntime.runBackupHooks();
      // Снимок должен содержать идентификатор уже при первой загрузке.
      const owner = instanceId();
      const archive = await PanelArchiveService.createScheduled(Buffer.from(this.recoveryKey(), 'base64'));
      const name = `dementia-${owner}-${new Date().toISOString().replace(/[:.]/g, '-')}.dpm`;
      const settings = this.getSettings();
      const upload = async (provider: BackupProvider) => {
        const storage = this.getStorage(provider);
        await storage.upload(name, archive);
        return storage;
      };
      operation.phase('upload');
      const [primary, mirror] = await Promise.allSettled([
        upload(settings.provider),
        settings.mirror ? upload(settings.mirror_provider) : Promise.resolve(null),
      ]);
      const secondary = settings.mirror_provider;
      if (mirror.status === 'fulfilled' && mirror.value) {
        setSetting(`backup_${secondary}_verify_retry_at`, null);
      }
      if (primary.status === 'rejected') {
        if (settings.mirror && mirror.status === 'fulfilled') {
          throw new Error('Загружено только в дополнительное хранилище. Проверьте основное хранилище.');
        }
        throw primary.reason;
      }
      operation.phase('rotation');
      const warnings: string[] = [];
      if (mirror.status === 'rejected') warnings.push('Загрузка в дополнительное хранилище не удалась');
      setSetting('backup_last_run', new Date().toISOString());
      setSetting('backup_last_error', null);
      this.clearRetryBackoff();
      setSetting(`backup_${settings.provider}_verify_retry_at`, null);
      EventService.log('info', 'backup.created', `Резервная копия «${name}» загружена в основное хранилище`);
      try {
        await this.prune(primary.value, settings.retention, settings.gfs, settings.provider);
      } catch (err) {
        const detail = err instanceof Error ? err.message.slice(0, 500) : 'Неизвестная ошибка';
        const message = `Резервная копия загружена, но ротация не выполнена: ${detail}`;
        warnings.push(message);
        EventService.log('error', 'backup.prune_failed', message);
      }
      if (mirror.status === 'fulfilled' && mirror.value && settings.mirror_retention > 0) {
        try {
          await this.prune(mirror.value, settings.mirror_retention, settings.gfs, secondary);
        } catch {
          const message = 'Архив загружен, но ротация на зеркале не выполнена';
          warnings.push(message);
          EventService.log('warning', 'backup.mirror_prune_failed', message);
        }
      }
      if (warnings.length) {
        const message = warnings.join('. ');
        setSetting('backup_last_error', message);
        if (mirror.status === 'rejected') EventService.log('warning', 'backup.mirror_failed', warnings[0]);
        outcome = 'warning';
        return { success: true, error: message };
      }
      outcome = 'success';
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 500) : 'Неизвестная ошибка';
      setSetting('backup_last_error', message);
      this.noteRetryBackoff();
      EventService.log('error', 'backup.failed', `Не удалось создать резервную копию: ${message}`);
      return { success: false, error: message };
    } finally {
      this.running = false;
      operation.finish(outcome);
    }
  }

  static async runIfDue(): Promise<boolean> {
    const settings = this.getSettings();
    if (!settings.enabled || MigrationService.isBackgroundPaused() || this.busy) return false;
    const now = Date.now();
    const last = settings.last_run ? Date.parse(settings.last_run) : 0;
    if (now - last < settings.interval_hours * 3600000) return false;
    const retryAt = Date.parse(getSetting(BACKUP_NEXT_RETRY_KEY) ?? '');
    if (Number.isFinite(retryAt) && now < retryAt) return false;
    await this.runNow();
    return true;
  }

  /** Скачивает последний автоматический архив из хранилища, расшифровывает его и проверяет целостность SQLite */
  static async verifyLatest(mirror = false): Promise<{ success: boolean; file?: string; db_version?: number; error?: string }> {
    if (this.busy) return { success: false, error: 'Операция с резервными копиями уже выполняется' };
    if (MigrationService.isBackgroundPaused()) return { success: false, error: 'Проверка недоступна во время переноса панели' };
    const settings = this.getSettings();
    if (mirror && !settings.mirror) return { success: false, error: 'Дублирование архивов выключено' };
    const provider = mirror ? settings.mirror_provider : settings.provider;
    const prefix = `backup_${provider}_`;
    const label = backupProviders[provider];
    const started = Date.now();
    let stage: CheckResult = 'list';
    let file: string | null = null;
    const record = (result: CheckResult) => {
      const row: BackupCheck = {
        at: new Date().toISOString(), result, file, duration_ms: Math.max(0, Date.now() - started),
      };
      setSetting(prefix + 'checks', JSON.stringify([row, ...history(provider).slice(0, 19)]));
    };
    const operation = beginBackupOperation(mirror ? 'mirror' : 'verify');
    let verified = false;
    this.verifying = true;
    try {
      const storage = this.getStorage(provider);
      const files = (await ownedFiles(storage))
        .sort((a, b) => this.backupTime(b) - this.backupTime(a));
      const latest = files[0];
      if (!latest) throw new Error('В хранилище нет автоматических резервных копий для проверки');
      file = latest.name;
      operation.phase('download');
      stage = 'download';
      const archive = await storage.download(latest.id);
      stage = 'integrity';
      const key = Buffer.from(this.recoveryKey(), 'base64');
      const result = await PanelArchiveService.verifyDownloaded(archive, key);
      operation.phase('restore');
      stage = 'restore';
      const start = Date.now();
      await checkRestore(result.archive, key);
      transaction(() => {
        record('success');
        setSetting(prefix + 'restore_check_ms', String(Math.max(1, Date.now() - start)));
        setSetting(prefix + 'last_verified_at', new Date().toISOString());
        setSetting(prefix + 'last_verified_file', latest.name);
        setSetting(prefix + 'protected_file', null);
        setSetting(prefix + 'last_verify_error', null);
        setSetting(prefix + 'verify_retry_at', null);
      });
      EventService.log('info', 'backup.verified', `${label} · Проверка резервной копии «${latest.name}» пройдена (схема v${result.dbVersion})`);
      verified = true;
      return { success: true, file: latest.name, db_version: result.dbVersion };
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 500) : 'Неизвестная ошибка';
      transaction(() => {
        record(stage);
        setSetting(prefix + 'last_verify_error', message);
      });
      EventService.log('error', 'backup.verify_failed', `${label} · Проверка целостности резервной копии не пройдена: ${message}`);
      return { success: false, error: message };
    } finally {
      this.verifying = false;
      operation.finish(verified ? 'success' : 'failed');
    }
  }

  static async verifyIfDue(): Promise<boolean> {
    const settings = this.getSettings();
    if (!settings.enabled || !settings.last_run || MigrationService.isBackgroundPaused() || this.busy) {
      return false;
    }
    let attempted = false;
    for (const mirror of [false, true]) {
      if (mirror && !(settings.mirror && settings.mirror_verify)) continue;
      if (MigrationService.isBackgroundPaused()) break;
      const provider = mirror ? settings.mirror_provider : settings.provider;
      const status = mirror ? settings.mirror_status : settings;
      const retryKey = `backup_${provider}_verify_retry_at`;
      const now = Date.now();
      if (now - Date.parse(status.last_verified_at ?? '') < BACKUP_VERIFY_INTERVAL_MS) continue;
      if (now < Date.parse(getSetting(retryKey) ?? '')) continue;
      attempted = true;
      const result = await this.verifyLatest(mirror);
      if (!result.success) setSetting(retryKey, new Date(Date.now() + 3_600_000).toISOString());
    }
    return attempted;
  }

  static async prune(storage: BackupStorage, retention: number, gfs = false, provider = this.getSettings().provider): Promise<void> {
    const files = await ownedFiles(storage);
    // До разделения статусов провайдер не записывался. Защищаем старое имя в обоих облаках.
    const verified = verification(provider).last_verified_file ?? getSetting(`backup_${provider}_protected_file`) ?? getSetting('backup_last_verified_file');
    const sorted = files.sort((a, b) => this.backupTime(b) - this.backupTime(a));
    const keep = gfs ? gfsKeep(sorted.map(file => this.backupTime(file))) : new Set<number>();
    for (const file of sorted.slice(retention)) {
      if (file.name !== verified && !keep.has(this.backupTime(file))) await storage.delete(file.id);
    }
  }

  private static backupTime(file: { name: string; created_at: string }): number {
    const fromName = this.timeFromBackupName(file.name);
    if (fromName !== null) return fromName;
    const parsed = Date.parse(file.created_at);
    return Number.isNaN(parsed) ? 0 : parsed;
  }

  private static timeFromBackupName(name: string): number | null {
    const match = BACKUP_NAME_DATE_PATTERN.exec(name);
    if (!match) return null;
    const [, year, month, day, hour, minute, second, millisecond] = match;
    const time = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number(millisecond ?? 0));
    const date = new Date(time);
    if (
      date.getUTCFullYear() !== Number(year)
      || date.getUTCMonth() !== Number(month) - 1
      || date.getUTCDate() !== Number(day)
      || date.getUTCHours() !== Number(hour)
      || date.getUTCMinutes() !== Number(minute)
      || date.getUTCSeconds() !== Number(second)
    ) return null;
    return time;
  }

  private static noteRetryBackoff(): void {
    const failures = Math.max(0, Number(getSetting(BACKUP_RETRY_COUNT_KEY)) || 0) + 1;
    const exponent = Math.min(failures - 1, 20);
    const intervalMs = this.getSettings().interval_hours * 3_600_000;
    const delay = Math.min(BACKUP_RETRY_BASE_MS * 2 ** exponent, BACKUP_RETRY_MAX_MS, intervalMs);
    setSetting(BACKUP_RETRY_COUNT_KEY, String(failures));
    setSetting(BACKUP_NEXT_RETRY_KEY, new Date(Date.now() + delay).toISOString());
  }

  private static clearRetryBackoff(): void {
    setSetting(BACKUP_RETRY_COUNT_KEY, null);
    setSetting(BACKUP_NEXT_RETRY_KEY, null);
  }

  private static getStorage(provider?: BackupProvider): BackupStorage {
    const settings = this.getSettings();
    if ((provider ?? settings.provider) === 'webdav') return new WebDavStorage();
    if ((provider ?? settings.provider) === 's3') return new S3BackupStorage();
    if ((provider ?? settings.provider) === 'local') return new LocalBackupStorage();
    if ((provider ?? settings.provider) === 'google') {
      const clientSecret = decryptSecret(getSetting('backup_google_client_secret'));
      const refreshToken = decryptSecret(getSetting('backup_google_refresh_token'));
      if (!settings.google_client_id || !clientSecret || !refreshToken) throw new Error('Заполните настройки Google OAuth');
      return new GoogleDriveStorage({ client_id: settings.google_client_id, client_secret: clientSecret, refresh_token: refreshToken, folder_id: settings.google_folder_id });
    }
    const password = decryptSecret(getSetting('backup_yandex_password'));
    if (!settings.yandex_username || !password) throw new Error('Укажите логин и пароль приложения Яндекс Диска');
    return new YandexDiskStorage({ username: settings.yandex_username, password });
  }

  static async testStorage(): Promise<void> { await this.getStorage().test(); }
  static async list(storage = this.getStorage()) {
    const id = getSetting('backup_instance_id');
    return (await storage.list()).flatMap(file => {
      const match = BACKUP_FILE_NAME_PATTERN.exec(file.name);
      if (!match || (match[1] && match[1] !== id)) return [];
      return [match[1] ? file : { ...file, legacy: true }];
    });
  }

  // Идентификаторы списка действуют только до смены назначения или перезапуска.
  private static listRevision = crypto.randomUUID();

  static invalidateList() {
    this.listRevision = crypto.randomUUID();
  }

  static assertCurrent(revision: unknown) {
    if (revision !== this.listRevision) throw new HttpError(409, 'Хранилище изменилось. Перезагрузите страницу');
  }

  static async listForApi() {
    const revision = this.listRevision;
    const files = await this.list();
    this.assertCurrent(revision);
    return files.map(file => ({ ...file, id: revision + '.' + file.id }));
  }

  private static async resolveFile(id: string) {
    const separator = id.indexOf('.');
    const revision = id.slice(0, separator);
    if (separator < 0) throw new HttpError(409, 'Обновите список копий');
    this.assertCurrent(revision);
    const storage = this.getStorage();
    const files = await this.list(storage);
    this.assertCurrent(revision);
    const file = files.find(item => item.id === id.slice(separator + 1));
    if (!file) throw new HttpError(404, 'Резервная копия не найдена');
    return { file, storage };
  }

  static async download(id: string) {
    const { file, storage } = await this.resolveFile(id);
    return { file, data: await storage.download(file.id) };
  }

  static async delete(id: string) {
    const { file, storage } = await this.resolveFile(id);
    if (file.legacy) throw new HttpError(404, 'Резервная копия не найдена');
    await storage.delete(file.id);
  }
}
