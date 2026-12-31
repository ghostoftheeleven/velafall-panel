import { Button, StatusBadge } from './ui/Controls';
import { NavigationCard } from './security/NavigationCard';
import type { NavigationPrefs } from '../uiPreferences';
import React, { useState, useEffect } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { CloudflarePanelStatus, Fail2banStatus, PanelSettings, SslStatus } from '../types';
import { api } from '../api';
import { PanelSettingsCard } from './PanelSettingsCard';
import { MigrationCard } from './MigrationCard';
import { TelegramCard } from './TelegramCard';
import { BackupsCard } from './BackupsCard';
import { GuestAccessCard } from './GuestAccessCard';
import { OperatorAccessCard } from './OperatorAccessCard';
import { NotificationsCard } from './NotificationsCard';
import { ApiKeysCard } from './ApiKeysCard';
import { HttpsCard } from './security/HttpsCard';
import { Fail2banCard } from './security/Fail2banCard';
import { PanelIpCard } from './security/PanelIpCard';
import { DatabaseMaintenanceCard } from './security/DatabaseMaintenanceCard';

import { settingsGroups as groups, type SecurityGroup } from '../navigation';
export type { SecurityGroup } from '../navigation';

export const SecurityView: React.FC<{
  group: SecurityGroup;
  onGroup: (group: SecurityGroup) => void;
  owner?: string;
  navigation?: NavigationPrefs;
  onNavigationChange?: (next: NavigationPrefs) => void;
  publicUrl: string | null;
  onSettingsSaved?: (settings: PanelSettings) => void;
  onMigrationChange?: () => void;
}> = ({ group, onGroup, owner = 'local', navigation, onNavigationChange, publicUrl, onSettingsSaved, onMigrationChange }) => {
  const [sslStatus, setSslStatus] = useState<SslStatus | null>(null);
  const [cfStatus, setCfStatus] = useState<CloudflarePanelStatus | null>(null);
  const [cfError, setCfError] = useState<string | null>(null);
  const [f2bStatus, setF2bStatus] = useState<Fail2banStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadSecurityData = async () => {
    try {
      const [ssl, f2b, cfResult] = await Promise.all([
        api.getSslStatus(),
        api.getFail2banStatus(),
        api.getCloudflarePanel()
          .then((status) => ({ status, error: null as string | null }))
          .catch((err: unknown) => ({ status: null as CloudflarePanelStatus | null, error: err instanceof Error ? err.message : String(err) })),
      ]);
      setSslStatus(ssl);
      setF2bStatus(f2b);
      setCfStatus(cfResult.status);
      setCfError(cfResult.error);
      setLoadError(null);
    } catch (err: unknown) {
      console.error('Ошибка загрузки статуса безопасности:', err);
      setLoadError(err instanceof Error ? err.message : 'Не удалось загрузить настройки безопасности');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void Promise.resolve().then(loadSecurityData);
  }, []);

  if (loading) {
    return <div className="text-center py-24 text-faint text-sm">Загрузка настроек безопасности...</div>;
  }

  // Без данных статуса карточки HTTPS/Fail2ban не показываем: нулевые заглушки выглядели бы как «всё выключено»
  const statusesLoaded = sslStatus !== null || f2bStatus !== null;

  return (
    <div className="space-y-5">
      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 p-4 rounded-2xl bg-bad-soft border border-line text-xs text-bad">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="flex-1 min-w-0 break-words">{loadError}</span>
          <button
            onClick={() => void loadSecurityData()}
            className="px-3 py-1.5 rounded-lg bg-soft text-ink text-xs font-medium hover:bg-soft-2 transition"
          >
            Повторить
          </button>
        </div>
      )}
      <div className="flex items-center flex-wrap gap-2" role="status">
        {sslStatus && <StatusBadge tone={sslStatus.enabled ? 'ok' : 'warn'}>HTTPS {sslStatus.enabled ? 'включён' : 'выключен'}</StatusBadge>}
        {f2bStatus && <StatusBadge tone={f2bStatus.active ? 'ok' : 'warn'}>Fail2ban {f2bStatus.active ? 'активен' : 'не активен'}</StatusBadge>}
      </div>
      <div className="grid gap-5 lg:grid-cols-[14rem_minmax(0,1fr)] items-start">
        <nav className="grid grid-cols-2 sm:flex sm:flex-wrap lg:flex-col lg:sticky lg:top-32 gap-1" aria-label="Группы настроек">
          {groups.map(([id, title]) => <Button key={id} tone={group === id ? 'secondary' : 'quiet'}
            className="justify-start text-left px-2 text-xs sm:text-sm" aria-pressed={group === id} onClick={() => onGroup(id)}>{title}</Button>)}
        </nav>
        {/* Скрытые формы остаются смонтированными, чтобы сохранять несохранённые правки. */}
        <div className="min-w-0">
          <div hidden={group !== 'protection'} className="space-y-5">
            {statusesLoaded && (
              <HttpsCard
                sslStatus={sslStatus}
                cfStatus={cfStatus}
                cfError={cfError}
                onStatusChange={setSslStatus}
                onCfStatusChange={setCfStatus}
                onReload={loadSecurityData}
                onDomainChanged={() => {
                  void loadSecurityData();
                  void api.getSettings().then((settings) => onSettingsSaved?.(settings)).catch(() => {
                    // После включения HTTPS старый HTTP-адрес вкладки может перестать отвечать: ссылка на новый домен уже показана.
                  });
                  onMigrationChange?.();
                }}
              />
            )}
            <PanelIpCard />
            {statusesLoaded && (
              <Fail2banCard f2bStatus={f2bStatus} onReload={loadSecurityData} />
            )}

          </div>
          <div hidden={group !== 'access'} className="space-y-5">
            <GuestAccessCard />
            <OperatorAccessCard />
            <ApiKeysCard />
          </div>
          <div hidden={group !== 'notifications'} className="space-y-5">
            <TelegramCard />
            <NotificationsCard />
          </div>
          <div hidden={group !== 'backups'} className="space-y-5">
            <BackupsCard />
            <DatabaseMaintenanceCard owner={owner} />
            <MigrationCard publicUrl={publicUrl} onStateChange={onMigrationChange} />
          </div>
          <div hidden={group !== 'panel'} className="space-y-5">
            <PanelSettingsCard onSaved={onSettingsSaved} />
            {navigation && onNavigationChange && <NavigationCard value={navigation} change={onNavigationChange} />}
          </div>
        </div>
      </div>
    </div>
  );
};
