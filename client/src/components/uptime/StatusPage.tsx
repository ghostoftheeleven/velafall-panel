import { useState } from 'react';
import { Copy, ExternalLink, FileJson, Globe, Rss } from 'lucide-react';
import { api } from '../../api';
import type { UptimeSettings } from '../../types';
import { useFeedback } from '../ui/feedback-context';

const links = [
  ['/status', 'Открыть страницу', ExternalLink, 'text-info'],
  ['/api/uptime/public.rss', 'RSS', Rss, 'text-warn'],
  ['/api/uptime/public', 'JSON', FileJson, 'text-ok'],
] as const;

interface Props {
  settings: UptimeSettings;
  readOnly: boolean;
  onSaved: (settings: UptimeSettings) => void;
}

export function StatusPage({ settings, readOnly, onSaved }: Props) {
  const { toast } = useFeedback();
  const [savingSettings, setSavingSettings] = useState(false);
  const handleToggleStatusPage = async () => {
    setSavingSettings(true);
    try {
      const next = await api.saveUptimeSettings({ status_page_enabled: !settings.status_page_enabled });
      onSaved(next);
      toast(next.status_page_enabled ? 'Публичная статус-страница включена' : 'Публичная статус-страница отключена', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось сохранить настройки', 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const copyPublicUrl = async () => {
    const url = `${window.location.origin}/status`;
    try {
      await navigator.clipboard.writeText(url);
      toast('Ссылка на публичную статус-страницу скопирована', 'success');
    } catch {
      toast(url, 'info');
    }
  };

  return (
    <div className="bg-card border border-line rounded-xl p-4 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <Globe className="w-4 h-4 text-info mt-0.5 shrink-0" />
          <div>
            <div className="text-xs font-medium text-ink">Публичная статус-страница</div>
            <p className="text-xs text-muted mt-0.5">
              Показывает только названия, группы, статусы и проценты аптайма без внутренних URL и ошибок.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {settings.status_page_enabled && (
            <button
              type="button"
              data-guest-ok
              onClick={copyPublicUrl}
              className="inline-flex items-center gap-1.5 bg-soft hover:bg-soft-2 border border-line text-ink text-xs font-medium px-3 py-1.5 rounded-lg btn-press"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Копировать URL</span>
            </button>
          )}
          {!readOnly && (
            <button
              type="button"
              disabled={savingSettings}
              onClick={handleToggleStatusPage}
              className={`inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg border btn-press ${
                settings.status_page_enabled
                  ? 'bg-ok-soft text-ok border-line'
                  : 'bg-soft text-muted border-line hover:text-ink'
              }`}
            >
              {settings.status_page_enabled ? 'Включена' : 'Включить'}
            </button>
          )}
        </div>
      </div>

      {settings.status_page_enabled && (
        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
          {links.map(([url, label, Icon, tone]) => (
            <a key={url} href={url} target="_blank" rel="noreferrer"
              className="inline-flex items-center gap-1.5 bg-soft hover:bg-soft-2 border border-line text-ink text-xs font-medium px-3 py-1.5 rounded-lg btn-press">
              <Icon className={`w-3.5 h-3.5 ${tone}`} />
              <span>{label}</span>
              <span className="font-mono text-muted">{url}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
