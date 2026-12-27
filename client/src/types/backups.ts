export interface BackupVerification {
  last_verified_at?: string | null;
  last_verified_file?: string | null;
  restore_check_ms?: number | null;
  last_verify_error?: string | null;
}

export interface BackupCheck {
  at: string;
  file: string | null;
  result: 'list' | 'download' | 'integrity' | 'restore' | 'success';
  duration_ms: number;
}

export type BackupProvider = 'yandex' | 'google' | 'local' | 'webdav' | 's3';

export interface BackupSettings extends BackupVerification {
  revision?: string;
  checks?: Partial<Record<BackupProvider, BackupCheck[]>>;
  mirror_provider?: BackupProvider;
  mirror_status?: BackupVerification;
  mirror_retention?: number;
  mirror_verify?: boolean;
  mirror?: boolean;
  gfs?: boolean;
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
export interface RemoteBackup { id: string; name: string; created_at: string; size: number; legacy?: boolean }
