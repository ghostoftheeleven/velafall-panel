import type {
  AdminUser,
  ApiKeyInfo,
  ApiKeyScope,
  BackupSettings,
  CloudflarePanelStatus,
  CloudflareZone,
  EventLevel,
  EventsPage,
  Fail2banStatus,
  GuestAccess,
  MigrationStatus,
  NotificationSettings,
  Overview,
  PanelIpApplyResult,
  PanelIpStatus,
  PanelSettings,
  PanelUpdateStatus,
  ProviderAnalytics,
  ProviderBudgets,
  ProviderCurrency,
  ProviderInput,
  ProviderItem,
  ProviderSettings,
  ProviderTargetType,
  ProvidersData,
  RemoteBackup,
  SslStatus,
  TelegramSettings,
  VersionInfo,
} from '../types';
import { API_BASE, errorMessage, fetchWithAuth, json, READ_TIMEOUT_MS, request, sessionWriter } from './client';

async function downloadAuthorizedFile(path: string, filename: string, fallback: string): Promise<void> {
  const res = await fetchWithAuth(`${API_BASE}${path}`);
  if (!res.ok) throw new Error(await errorMessage(res, fallback));
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const adminApi = {
  getServiceInventory: (id: number) => request<Overview['services']>(`${API_BASE}/overview/services/${id}`, {}, 'Не удалось загрузить сервисы'),
  getOverview: () => request<Overview>(`${API_BASE}/overview`, {}, 'Не удалось загрузить обзор'),
  getCloudflarePanel(): Promise<CloudflarePanelStatus> {
    return request(`${API_BASE}/security/cloudflare`, {}, 'Ошибка загрузки домена панели');
  },
  configureCloudflarePanel(input: { domain: string; token?: string; origin_ip?: string; email?: string; port: number }): Promise<CloudflarePanelStatus> {
    return request(`${API_BASE}/security/cloudflare`, { method: 'POST', ...json(input) }, 'Не удалось настроить домен панели');
  },
  disableCloudflarePanel(): Promise<CloudflarePanelStatus> {
    return request(`${API_BASE}/security/cloudflare`, { method: 'DELETE' }, 'Не удалось отключить проксирование');
  },

  // Auth
  async login(username: string, password: string, totp?: string, recoveryCode?: string): Promise<{ token: string; user: AdminUser } | { totp_required: true }> {
    const accept = sessionWriter('login');
    const res = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, totp, recovery_code: recoveryCode }),
      // Зависший сервер не должен оставлять форму входа в состоянии «Проверяем…» навсегда
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(await errorMessage(res, 'Ошибка входа'));
    const data = await res.json();
    if (data.token && !accept(data.token)) throw new Error('Вход уже изменился. Повторите попытку.');
    return data;
  },

  me(): Promise<{ user: AdminUser }> {
    return request(`${API_BASE}/auth/me`, {}, 'Не авторизован');
  },

  async logout(): Promise<void> {
    const update = sessionWriter();
    await fetchWithAuth(`${API_BASE}/auth/logout`, { method: 'POST' }).catch(() => {});
    update(null);
  },

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    const update = sessionWriter();
    const data = await request<{ token?: string }>(
      `${API_BASE}/auth/change-password`,
      { method: 'POST', ...json({ oldPassword, newPassword }) },
      'Ошибка смены пароля'
    );
    // Сервер завершает все сессии и выдаёт новый токен текущему пользователю
    if (data.token) update(data.token);
  },

  /** Смена логина администратора: сервер завершает остальные сессии и выдаёт новый токен */
  async changeUsername(password: string, newUsername: string): Promise<AdminUser> {
    const update = sessionWriter();
    const data = await request<{ token?: string; user: AdminUser }>(
      `${API_BASE}/auth/change-username`,
      { method: 'POST', ...json({ password, newUsername }) },
      'Ошибка смены логина'
    );
    if (data.token) update(data.token);
    return data.user;
  },

  setupTotp(): Promise<{ secret: string; uri: string }> {
    return request(`${API_BASE}/auth/totp/setup`, { method: 'POST' }, 'Ошибка настройки 2FA');
  },

  enableTotp(secret: string, code: string, password: string): Promise<{ recovery_codes: string[] }> {
    return request(`${API_BASE}/auth/totp/enable`, { method: 'POST', ...json({ secret, code, password }) }, 'Ошибка включения 2FA');
  },

  disableTotp(password: string): Promise<void> {
    return request(`${API_BASE}/auth/totp/disable`, { method: 'POST', ...json({ password }) }, 'Ошибка отключения 2FA');
  },

  rotateRecoveryCodes(password: string): Promise<{ recovery_codes: string[] }> {
    return request(`${API_BASE}/auth/totp/recovery/rotate`, { method: 'POST', ...json({ password }) }, 'Ошибка перевыпуска кодов');
  },

  getGuestAccess(): Promise<GuestAccess> {
    return request(`${API_BASE}/auth/guest`, {}, 'Ошибка загрузки гостевого доступа');
  },

  saveGuestAccess(input: { enabled: boolean; username: string; password?: string; current_password: string }): Promise<GuestAccess> {
    return request(`${API_BASE}/auth/guest`, { method: 'PUT', ...json(input) }, 'Ошибка сохранения гостевого доступа');
  },

  getOperatorAccess(): Promise<GuestAccess> {
    return request(`${API_BASE}/auth/operator`, {}, 'Ошибка загрузки доступа оператора');
  },

  saveOperatorAccess(input: { enabled: boolean; username: string; password?: string; current_password: string }): Promise<GuestAccess> {
    return request(`${API_BASE}/auth/operator`, { method: 'PUT', ...json(input) }, 'Ошибка сохранения доступа оператора');
  },

  async getNotificationSettings(): Promise<NotificationSettings> {
    const data = await request<{ settings: NotificationSettings }>(`${API_BASE}/notifications/settings`, {}, 'Ошибка загрузки настроек уведомлений');
    return data.settings;
  },

  async saveNotificationSettings(input: {
    webhook_enabled: boolean;
    webhook_url?: string;
    webhook_secret?: string;
    quiet_hours_enabled: boolean;
    quiet_start_hour: number;
    quiet_end_hour: number;
  }): Promise<NotificationSettings> {
    const data = await request<{ settings: NotificationSettings }>(
      `${API_BASE}/notifications/settings`,
      { method: 'PUT', ...json(input) },
      'Ошибка сохранения настроек уведомлений',
    );
    return data.settings;
  },

  testNotificationWebhook(input?: { webhook_url?: string; webhook_secret?: string }): Promise<{ success: boolean; message: string }> {
    return request(`${API_BASE}/notifications/test-webhook`, { method: 'POST', ...json(input ?? {}) }, 'Ошибка проверки webhook');
  },

  getApiKeys(): Promise<{ keys: ApiKeyInfo[]; available_scopes: ApiKeyScope[] }> {
    return request(`${API_BASE}/api-keys`, {}, 'Ошибка загрузки API-ключей');
  },

  createApiKey(input: { name: string; scopes: ApiKeyScope[]; expires_at?: string | null }): Promise<{ key: string; record: ApiKeyInfo }> {
    return request(`${API_BASE}/api-keys`, { method: 'POST', ...json(input) }, 'Ошибка создания API-ключа');
  },

  revokeApiKey(id: number): Promise<{ success: boolean }> {
    return request(`${API_BASE}/api-keys/${id}`, { method: 'DELETE' }, 'Ошибка отзыва API-ключа');
  },

  async getSessions(): Promise<Array<{ id: number; ip: string; user_agent: string; last_activity: string; created_at: string; current: boolean; role?: 'admin' | 'guest' }>> {
    const data = await request<{ sessions: Array<{ id: number; ip: string; user_agent: string; last_activity: string; created_at: string; current: boolean; role?: 'admin' | 'guest' }> }>(`${API_BASE}/auth/sessions`, {}, 'Ошибка загрузки сессий');
    return data.sessions;
  },

  async revokeSession(id: number): Promise<void> {
    await request(`${API_BASE}/auth/sessions/${id}`, { method: 'DELETE' }, 'Ошибка завершения сессии');
  },

  // Panel settings & version
  getSettings(): Promise<PanelSettings> {
    return request(`${API_BASE}/settings`, {}, 'Ошибка загрузки настроек');
  },

  getVersion(refresh = false): Promise<VersionInfo> {
    return request(`${API_BASE}/version${refresh ? '?refresh=1' : ''}`, {}, 'Ошибка проверки версии');
  },

  // Обновление панели из интерфейса (docs/releases.md)
  getPanelUpdate(): Promise<PanelUpdateStatus> {
    return request(`${API_BASE}/version/update`, {}, 'Ошибка получения состояния обновления');
  },

  startPanelUpdate(version: string): Promise<PanelUpdateStatus> {
    return request(`${API_BASE}/version/update`, { method: 'POST', ...json({ version }) }, 'Ошибка запуска обновления');
  },

  updateSettings(data: Partial<PanelSettings>): Promise<PanelSettings> {
    return request(`${API_BASE}/settings`, { method: 'PUT', ...json(data) }, 'Ошибка сохранения настроек');
  },

  async downloadOpenApiJson(): Promise<void> {
    await downloadAuthorizedFile('/settings/openapi.json', 'dementia-openapi.json', 'Ошибка скачивания OpenAPI');
  },

  async downloadDiagnosticsJson(): Promise<void> {
    await downloadAuthorizedFile('/settings/diagnostics', 'dementia-diagnostics.json', 'Ошибка скачивания диагностики');
  },

  getPanelIp(): Promise<PanelIpStatus> {
    return request(`${API_BASE}/security/panel-ip`, {}, 'Ошибка загрузки IP панели');
  },

  applyPanelIp(ip: string): Promise<PanelIpApplyResult> {
    return request(`${API_BASE}/security/panel-ip`, { method: 'POST', ...json({ ip }) }, 'Не удалось обновить IP панели');
  },

  setPanelIpAuto(auto: boolean): Promise<PanelIpStatus> {
    return request(`${API_BASE}/security/panel-ip/auto`, { method: 'PUT', ...json({ auto }) }, 'Не удалось сохранить настройку');
  },

  // Перенос панели на другой сервер
  getMigrationStatus(): Promise<MigrationStatus> {
    return request(`${API_BASE}/migration/status`, {}, 'Ошибка получения состояния переноса');
  },

  /** Код переноса показывается один раз: сервер хранит только производные от него значения */
  prepareMigration(password: string): Promise<{ code: string; expiresAt: string }> {
    return request(`${API_BASE}/migration/prepare`, { method: 'POST', ...json({ password }) }, 'Ошибка подготовки переноса');
  },

  async cancelMigration(): Promise<void> {
    await request(`${API_BASE}/migration/cancel`, { method: 'POST' }, 'Ошибка отмены переноса');
  },

  /** Архив переноса файлом (если новому серверу недоступен адрес этой панели): fetch с токеном в заголовке, затем Blob */
  async downloadMigrationArchive(): Promise<void> {
    const res = await fetchWithAuth(`${API_BASE}/migration/download`);
    if (!res.ok) throw new Error(await errorMessage(res, 'Ошибка скачивания архива'));
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `dementia-migration-${new Date().toISOString().slice(0, 10)}.dpm`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  // Security: SSL & Fail2ban
  getSslStatus(): Promise<SslStatus> {
    return request(`${API_BASE}/security/ssl`, {}, 'Ошибка получения статуса SSL');
  },

  verifyCloudflareToken(token: string): Promise<{ valid: boolean; message: string }> {
    return request(`${API_BASE}/security/ssl/verify-cf`, { method: 'POST', ...json({ token }) }, 'Ошибка верификации Cloudflare');
  },

  getCloudflareZones(token: string): Promise<CloudflareZone[]> {
    return request(`${API_BASE}/security/ssl/cf-zones`, { method: 'POST', ...json({ token }) }, 'Ошибка загрузки зон Cloudflare');
  },

  issueLetsEncryptCf(data: { domain: string; email: string; token: string; createARecord: boolean }): Promise<{ success: boolean }> {
    return request(`${API_BASE}/security/ssl/issue-cf`, { method: 'POST', ...json(data) }, 'Ошибка выпуска сертификата через Cloudflare');
  },

  issueLetsEncryptHttp(data: { domain: string; email: string }): Promise<{ success: boolean }> {
    return request(`${API_BASE}/security/ssl/issue-http`, { method: 'POST', ...json(data) }, 'Ошибка выпуска сертификата через HTTP-01');
  },

  issueSelfSignedIp(ip: string): Promise<{ success: boolean }> {
    return request(`${API_BASE}/security/ssl/issue-ip`, { method: 'POST', ...json({ ip }) }, 'Ошибка генерации IP-сертификата');
  },

  saveCustomCert(data: { cert: string; key: string; domain?: string }): Promise<{ success: boolean }> {
    return request(`${API_BASE}/security/ssl/custom`, { method: 'POST', ...json(data) }, 'Ошибка сохранения сертификата');
  },

  toggleSsl(enabled: boolean): Promise<{ success: boolean; enabled: boolean }> {
    return request(`${API_BASE}/security/ssl/toggle`, { method: 'POST', ...json({ enabled }) }, 'Ошибка переключения SSL');
  },

  getFail2banStatus(): Promise<Fail2banStatus> {
    return request(`${API_BASE}/security/fail2ban`, {}, 'Ошибка загрузки статуса Fail2ban');
  },

  unbanIp(ip: string): Promise<{ success: boolean; message: string }> {
    return request(`${API_BASE}/security/fail2ban/unban`, { method: 'POST', ...json({ ip }) }, 'Ошибка разблокировки IP');
  },

  banIp(ip: string): Promise<{ success: boolean; message: string }> {
    return request(`${API_BASE}/security/fail2ban/ban`, { method: 'POST', ...json({ ip }) }, 'Ошибка блокировки IP');
  },

  setupFail2ban(): Promise<{ success: boolean; message: string }> {
    return request(`${API_BASE}/security/fail2ban/setup`, { method: 'POST' }, 'Ошибка установки Fail2ban');
  },

  getEvents(options: { level?: EventLevel; limit?: number; offset?: number } = {}): Promise<EventsPage> {
    const params = new URLSearchParams();
    if (options.level) params.set('level', options.level);
    if (options.limit) params.set('limit', String(options.limit));
    if (options.offset) params.set('offset', String(options.offset));
    return request(`${API_BASE}/events?${params}`, {}, 'Ошибка загрузки событий');
  },

  async getTelegramSettings(): Promise<TelegramSettings> {
    const data = await request<{ settings: TelegramSettings }>(`${API_BASE}/telegram`, {}, 'Ошибка загрузки Telegram');
    return data.settings;
  },

  async updateTelegramSettings(data: Omit<TelegramSettings, 'bot_token_saved'> & { bot_token?: string }): Promise<TelegramSettings> {
    const result = await request<{ settings: TelegramSettings }>(`${API_BASE}/telegram`, { method: 'PUT', ...json(data) }, 'Ошибка сохранения Telegram');
    return result.settings;
  },

  testTelegram(data?: { bot_token?: string; chat_id?: string }): Promise<{ success: boolean; message: string }> {
    return request(`${API_BASE}/telegram/test`, { method: 'POST', ...(data ? json(data) : {}) }, 'Ошибка проверки Telegram');
  },

  detectTelegramChat(data?: { bot_token?: string }): Promise<{ success: boolean; chat_id?: string; name?: string; message: string }> {
    return request(`${API_BASE}/telegram/detect-chat`, { method: 'POST', ...(data ? json(data) : {}) }, 'Ошибка определения чата Telegram');
  },

  getProviders(): Promise<ProvidersData> {
    return request(`${API_BASE}/providers`, {}, 'Ошибка загрузки провайдеров');
  },

  getProviderAnalytics(): Promise<ProviderAnalytics> {
    return request(`${API_BASE}/providers/analytics`, {}, 'Ошибка загрузки финансовой аналитики');
  },

  saveProviderBudgets(budgets: Partial<Record<ProviderCurrency, number | string | null>>): Promise<{ budgets: ProviderBudgets; analytics: ProviderAnalytics }> {
    return request(`${API_BASE}/providers/budgets`, { method: 'PUT', ...json(budgets) }, 'Ошибка сохранения бюджетов');
  },

  async downloadProvidersCsv(): Promise<void> {
    const res = await fetchWithAuth(`${API_BASE}/providers/export.csv`);
    if (!res.ok) throw new Error(await errorMessage(res, 'Ошибка выгрузки расходов'));
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = 'providers-costs.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  async saveProvider(type: ProviderTargetType, id: number, data: ProviderInput): Promise<ProviderItem[]> {
    const body = {
      url: data.url, login: data.login, amount: data.amount, currency: data.currency,
      pay_day: data.pay_day, pay_month: data.pay_month,
      ...(data.password !== undefined ? { password: data.password } : {}),
    };
    return (await request<{ items: ProviderItem[] }>(`${API_BASE}/providers/${type}/${id}`, { method: 'PUT', ...json(body) }, 'Ошибка сохранения данных провайдера')).items;
  },

  async getProviderPassword(type: ProviderTargetType, id: number): Promise<string> {
    return (await request<{ password: string }>(`${API_BASE}/providers/${type}/${id}/password`, {}, 'Не удалось получить пароль')).password;
  },

  async saveProviderSettings(data: ProviderSettings): Promise<ProviderSettings> {
    return (await request<{ settings: ProviderSettings }>(`${API_BASE}/providers/settings`, { method: 'PUT', ...json(data) }, 'Ошибка сохранения напоминаний')).settings;
  },

  async getBackupSettings(): Promise<BackupSettings> {
    return (await request<{ settings: BackupSettings }>(`${API_BASE}/backups/settings`, {}, 'Ошибка загрузки настроек копий')).settings;
  },
  async updateBackupSettings(data: Partial<BackupSettings> & { yandex_password?: string; google_client_secret?: string; google_refresh_token?: string }): Promise<BackupSettings> {
    return (await request<{ settings: BackupSettings }>(`${API_BASE}/backups/settings`, { method: 'PUT', ...json(data) }, 'Ошибка сохранения настроек копий')).settings;
  },
  testBackups(revision?: string): Promise<{ success: boolean; message: string }> {
    return request(`${API_BASE}/backups/test`, { method: 'POST', ...json({ revision }) }, 'Ошибка проверки хранилища');
  },
  runBackup(revision?: string): Promise<{ success: boolean; error?: string }> {
    return request(`${API_BASE}/backups/run`, { method: 'POST', ...json({ revision }) }, 'Ошибка создания копии');
  },
  verifyBackup(mirror = false, revision?: string): Promise<{ success: boolean; file?: string; db_version?: number; error?: string }> {
    return request(`${API_BASE}/backups/verify`, { method: 'POST', ...json({ mirror, revision }) }, 'Ошибка проверки копии');
  },
  getBackups(revision?: string): Promise<{ backups: RemoteBackup[] }> {
    return request(`${API_BASE}/backups${revision ? '?revision=' + encodeURIComponent(revision) : ''}`, { signal: AbortSignal.timeout(90_000) }, 'Ошибка загрузки списка копий');
  },
  async downloadBackup(id: string, name: string): Promise<void> {
    const res = await fetchWithAuth(`${API_BASE}/backups/${encodeURIComponent(id)}/download`);
    if (!res.ok) throw new Error(await errorMessage(res, 'Ошибка скачивания копии'));
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  async deleteBackup(id: string): Promise<void> {
    await request(`${API_BASE}/backups/${encodeURIComponent(id)}`, { method: 'DELETE' }, 'Ошибка удаления копии');
  },
  getBackupRecoveryKey(password: string): Promise<{ recovery_key: string }> {
    return request(`${API_BASE}/backups/recovery-key`, { method: 'POST', ...json({ password }) }, 'Ошибка получения ключа');
  },
  getDbStats(): Promise<{ db_size_bytes: number | null; wal_size_bytes: number | null; page_count: number; freelist_count: number; schema_version: number }> {
    return request(`${API_BASE}/settings/db/stats`, {}, 'Ошибка загрузки статистики БД');
  },
  runDbMaintenance(): Promise<{ ok: true; db_size_before: number | null; db_size_after: number | null; stats: { db_size_bytes: number | null; wal_size_bytes: number | null; page_count: number; freelist_count: number; schema_version: number } }> {
    return request(`${API_BASE}/settings/db/maintenance`, { method: 'POST' }, 'Ошибка обслуживания базы данных');
  },
};
