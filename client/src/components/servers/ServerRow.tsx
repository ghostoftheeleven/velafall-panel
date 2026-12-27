import { memo, type ReactNode } from 'react';
import { ArrowRight, CheckSquare, Power, Square, Star } from 'lucide-react';
import { freshMetrics, SERVER_INDICATOR_DOT, SERVER_INDICATOR_LABEL, serverIndicator } from '../../serverHealth';
import type { Server } from '../../types';
import { ConvertToAgent } from '../ConvertToAgent';
import { ProbeBadges } from '../ProbeBadges';
import { StatusBadge } from '../ui/Controls';
import { metricTone } from './serverList';

const MiniBar: React.FC<{ label: string; percent: number | null | undefined }> = ({ label, percent }) => (
  <div className="space-y-1 min-w-0">
    <div className="flex items-baseline justify-between gap-1 text-xs">
      <span className="text-faint">{label}</span>
      <span className={`font-mono ${metricTone(percent).text}`}>
        {percent !== null && percent !== undefined ? `${Math.round(percent)}%` : '—'}
      </span>
    </div>
    <div className="h-1 w-full rounded-full bg-soft overflow-hidden">
      <div
        className={`h-full rounded-full origin-left transition-transform ${metricTone(percent).bar}`}
        style={{ transform: `scaleX(${Math.min(100, Math.max(0, percent ?? 0)) / 100})` }}
      />
    </div>
  </div>
);

interface Props {
  server: Server;
  now: number;
  canManage: boolean;
  hasAgent: boolean;
  selected?: boolean;
  bulkBusy: boolean;
  isRebooting: boolean;
  favorite?: boolean;
  onSelect: (id: number) => void;
  onFavorite: (id: number) => void;
  onChanged: () => void;
  reboot: (server: Server, success: string) => Promise<void>;
  children?: ReactNode;
}

/** При выборе или изменении тега остальные строки не должны перерисовываться. */
export const ServerRow = memo(function ServerRow({
  server: s, now, canManage, hasAgent, selected: isSelected, bulkBusy, isRebooting, favorite,
  onSelect, onFavorite, onChanged, reboot, children,
}: Props) {
  const bulkMode = isSelected !== undefined;
  const metrics = freshMetrics(s, now);
  const indicator = serverIndicator(s);
  const label = SERVER_INDICATOR_LABEL[indicator];
  const error = indicator === 'bad' ? s.monitor_error ?? s.last_error : s.status !== 'uninstalled' ? s.last_error : null;
  const canReboot = canManage && !bulkMode && s.remote_panel_id === null && s.status !== 'installing';
  const ssh = s.has_ssh_key || s.has_ssh_password;
  const access = s.agent_managed || (hasAgent && !ssh) ? 'Агент' : hasAgent ? 'SSH · агент метрик' : ssh ? 'SSH' : 'Нет доступа';
  return (
    <div
      role="listitem"
      aria-label={`Сервер ${s.name}: ${label}`}
      className={`group min-w-0 bg-card border rounded-xl transition ${
        isSelected ? 'border-brand bg-soft/30' : 'border-line hover:border-muted/50'
      }`}
    >
      <div className="flex flex-col lg:flex-row lg:items-center">
        <button
          type="button"
          aria-pressed={isSelected}
          disabled={bulkBusy}
          aria-label={`Сервер ${s.name}: ${label}`}
          data-guest-ok
          onClick={() => onSelect(s.id)}
          className="fleet-view min-w-0 flex-1 text-left p-4 cursor-pointer rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/60"
        >
          <div className="min-w-0 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  {bulkMode ? (
                    isSelected ? <CheckSquare className="w-4 h-4 text-ink shrink-0" /> : <Square className="w-4 h-4 text-faint shrink-0" />
                  ) : (
                    <span aria-hidden="true" title={label} className={`w-2 h-2 rounded-full shrink-0 ${SERVER_INDICATOR_DOT[indicator]}`} />
                  )}
                  <span className="text-sm font-semibold text-ink truncate">{s.name}</span>
                  {s.remote_panel_id === null && <StatusBadge>{access}</StatusBadge>}
                </div>
                <div className="text-xs font-mono text-faint mt-0.5 pl-4 truncate">{s.host}</div>
              </div>
              {s.plugin_badges && s.plugin_badges.length > 0 && (
                <span className="shrink-0 max-w-36 truncate rounded-full bg-soft border border-line px-2 py-0.5 text-xs text-muted">
                  {s.plugin_badges[0]}{s.plugin_badges.length > 1 ? ` +${s.plugin_badges.length - 1}` : ''}
                </span>
              )}
            </div>
            {s.tags && s.tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {s.tags.slice(0, 4).map((tag) => (
                  <span key={tag} className="px-2 py-0.5 rounded-md bg-paper border border-line text-xs text-muted">
                    {tag}
                  </span>
                ))}
                {s.tags.length > 4 && <span className="text-xs text-faint">+{s.tags.length - 4}</span>}
              </div>
            )}
          </div>
          {s.remote_panel_id === null ? metrics ? (
            <div className="grid grid-cols-3 gap-3">
              <MiniBar label="ЦП" percent={metrics.cpu_percent} />
              <MiniBar label="ОЗУ" percent={metrics.ram_percent} />
              <MiniBar label="Диск" percent={metrics.disk_percent} />
            </div>
          ) : (
            <span className="text-xs text-muted">{s.metrics ? 'Последний замер устарел или сервер недоступен' : 'Нет измерений'}</span>
          ) : (
            <div className="text-xs text-muted bg-paper border border-line rounded-lg px-3 py-2 truncate">
              Нода партнёра · {s.remote_panel_name}
            </div>
          )}

          {indicator !== 'ok' && <StatusBadge tone={indicator === 'bad' ? 'bad' : 'warn'}>{label}</StatusBadge>}
          {error && (
            <div className="text-xs text-bad truncate">{error}</div>
          )}
        </button>

        <div className="mx-4 pb-3 pt-2.5 border-t border-line/70 flex flex-wrap items-center justify-between gap-2 text-xs lg:ml-0 lg:pl-4 lg:border-t-0 lg:border-l lg:w-80">
          <div className="min-w-0 flex items-center gap-1.5 overflow-hidden">
            {s.probes && s.probes.length > 0 ? (
              <ProbeBadges probes={s.probes} showRtt />
            ) : (
              !s.agent_managed && s.ssh_port != null && ssh && <span className="text-faint font-mono">SSH :{s.ssh_port}</span>
            )}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap max-w-full">
            {favorite !== undefined && !bulkMode && <button data-guest-ok aria-label={`Избранное: ${s.name}`}
              aria-pressed={favorite} className="grid place-items-center min-h-10 min-w-10 text-muted aria-pressed:text-warn"
              onClick={() => onFavorite(s.id)}>
              <Star size={16} fill={favorite ? 'currentColor' : 'none'} />
            </button>}
            {canReboot && <ConvertToAgent quick server={s} onChanged={onChanged} disabled={isRebooting} />}
            {canReboot && (
              <details className="min-w-0">
                <summary className="py-2 min-h-10 cursor-pointer text-muted">Действия</summary>
                <button
                  type="button"
                  disabled={isRebooting}
                  aria-label={`Перезагрузить сервер ${s.name}`}
                  title="Перезагрузить ОС сервера"
                  onClick={() => void reboot(s, `Команда перезагрузки отправлена на «${s.name}»`)}
                  className="inline-flex items-center justify-center min-h-10 gap-2 px-2 rounded-lg text-warn whitespace-nowrap hover:bg-warn-soft transition btn-press disabled:opacity-50"
                >
                  <Power size={14} /> {isRebooting ? 'Перезагрузка…' : 'Перезагрузить ОС'}
                </button>
              </details>
            )}
            <button
              type="button"
              disabled={bulkBusy}
              data-guest-ok
              onClick={() => onSelect(s.id)}
              className="inline-flex items-center gap-1 text-muted hover:text-ink group-hover:text-ink transition px-1.5 min-h-10 rounded-lg"
            >
              <span>{bulkMode ? (isSelected ? 'Выбрано' : 'Выбрать сервер') : 'Открыть'}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
      {!bulkMode && children}
    </div>
  );
});
