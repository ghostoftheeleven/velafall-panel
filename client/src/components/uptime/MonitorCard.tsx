import { useState } from 'react';
import { CalendarClock, Pause, Pencil, Play, RefreshCw, ShieldAlert, ShieldCheck, Trash2, X } from 'lucide-react';
import { api } from '../../api';
import type { UptimeMonitor, UptimeMonitorType } from '../../types';
import { useFeedback } from '../ui/feedback-context';
import { UptimeMaintenanceStatus } from '../UptimeMaintenanceStatus';

const STATUS_BADGE: Record<UptimeMonitor['status'], { label: string; cls: string }> = {
  up: { label: 'Доступен', cls: 'bg-ok-soft text-ok' },
  down: { label: 'Недоступен', cls: 'bg-bad-soft text-bad' },
  pending: { label: 'Ожидает', cls: 'bg-soft text-muted' },
};

const TYPE_LABEL: Record<UptimeMonitorType, string> = {
  http: 'HTTP(S)',
  tcp: 'TCP',
  dns: 'DNS',
};

const actionClass = 'min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-2 rounded-lg bg-soft hover:bg-soft-2 border border-line text-ink btn-press';

interface Props {
  monitor: UptimeMonitor;
  readOnly: boolean;
  onEdit: () => void;
  onMaintenance: () => void;
  onUpdate: (monitor: UptimeMonitor) => void;
  onDelete: (id: number) => void;
}

export function MonitorCard({ monitor: m, readOnly, onEdit, onMaintenance, onUpdate, onDelete }: Props) {
  const { toast, confirm } = useFeedback();
  const [checking, setChecking] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const badge = STATUS_BADGE[m.status];
  const bars = Array.from({ length: 30 }, (_, index) => m.recent_checks[m.recent_checks.length - 30 + index]);

  const handleCheck = async () => {
    setChecking(true);
    try {
      const updated = await api.checkUptimeMonitor(m.id);
      onUpdate(updated);
      toast(
        updated.status === 'up'
          ? `«${m.name}» доступен (${updated.last_latency_ms ?? 0} мс)`
          : `«${m.name}» недоступен`,
        updated.status === 'up' ? 'success' : 'error',
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Ошибка проверки', 'error');
    } finally {
      setChecking(false);
    }
  };

  const handleToggleEnabled = async () => {
    try {
      const updated = await api.updateUptimeMonitor(m.id, { enabled: !m.enabled });
      onUpdate(updated);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось изменить состояние', 'error');
    }
  };

  const handleDelete = async () => {
    const ok = await confirm({
      title: `Удалить проверку «${m.name}»?`,
      message: 'История замеров будет удалена. Настройки можно восстановить из корзины в течение 30 дней.',
      confirmLabel: 'Удалить',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteUptimeMonitor(m.id);
      onDelete(m.id);
      toast('Проверка удалена', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось удалить проверку', 'error');
    }
  };

  const handleCancelMaintenance = async () => {
    const ok = await confirm({
      title: `Отменить обслуживание «${m.name}»?`,
      message: 'Проверки продолжатся в обычном режиме, а уведомления Telegram снова будут отправляться при сбоях.',
      confirmLabel: 'Отменить обслуживание',
    });
    if (!ok) return;
    setCanceling(true);
    try {
      const updated = await api.cancelUptimeMaintenance(m.id);
      onUpdate(updated);
      toast('Обслуживание отменено', 'success');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Не удалось отменить обслуживание', 'error');
    } finally {
      setCanceling(false);
    }
  };

  return (
    <div
      className={`bg-card border border-line rounded-xl p-4 space-y-3 ${m.enabled ? '' : 'opacity-60'}`}
    >
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`text-xs font-medium px-2 py-0.5 rounded-md ${badge.cls}`}>{badge.label}</span>
            <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-soft text-muted border border-line">
              {TYPE_LABEL[m.type]}
            </span>
            {m.component_group && (
              <span className="text-xs px-1.5 py-0.5 rounded bg-info-soft text-info">{m.component_group}</span>
            )}
            <span className="text-sm font-semibold text-ink truncate">{m.name}</span>
            {!m.enabled && (
              <span className="text-xs px-1.5 py-0.5 rounded bg-warn-soft text-warn">Пауза</span>
            )}
            {m.ssl_days_remaining !== null && (
              <span
                className={`inline-flex items-center gap-1 text-xs font-mono px-1.5 py-0.5 rounded ${
                  m.ssl_days_remaining < 14 ? 'bg-warn-soft text-warn' : 'bg-ok-soft text-ok'
                }`}
              >
                {m.ssl_days_remaining < 14 ? (
                  <ShieldAlert className="w-3 h-3" />
                ) : (
                  <ShieldCheck className="w-3 h-3" />
                )}
                SSL {m.ssl_days_remaining}д
              </span>
            )}
          </div>
          <div className="text-xs text-muted font-mono truncate">
            {m.target}
            {m.type === 'tcp' && m.port ? `:${m.port}` : ''} · каждые {m.interval_sec}с
          </div>
          {m.last_error && (
            <div className="text-xs text-bad break-all">{m.last_error}</div>
          )}
          {m.maintenance_start && m.maintenance_end && (
            <div className="mt-2 flex items-start gap-2 rounded-lg border border-line bg-info-soft/40 px-3 py-2">
              <CalendarClock className="w-4 h-4 text-info mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1">
                <UptimeMaintenanceStatus start={m.maintenance_start} end={m.maintenance_end} />
              </div>
              {!readOnly && (
                <button
                  type="button"
                  title="Отменить обслуживание"
                  disabled={canceling}
                  onClick={handleCancelMaintenance}
                  className="min-h-10 min-w-10 lg:min-h-0 lg:min-w-0 inline-flex items-center justify-center p-2 rounded-lg text-muted hover:text-bad hover:bg-bad-soft transition disabled:opacity-40 btn-press"
                >
                  <X className={`w-3.5 h-3.5 ${canceling ? 'animate-pulse' : ''}`} />
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-4 shrink-0">
          <div className="flex items-center gap-4 text-right font-mono tabular-nums">
            {([
              ['Пинг', m.last_latency_ms, ' мс'], ['24ч', m.uptime_24h, '%'], ['30д', m.uptime_30d, '%'],
            ] as const).map(([label, value, unit]) => (
              <div key={label}>
                <div className="text-xs text-muted">{label}</div>
                <div className="text-xs font-medium text-ink">{value !== null ? value + unit : '—'}</div>
              </div>
            ))}
          </div>

          {!readOnly && (
            <div className="flex items-center gap-1">
              <button type="button" title="Проверить сейчас" disabled={checking} onClick={handleCheck} className={actionClass}>
                <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
              </button>
              <button type="button" title={m.enabled ? 'Поставить на паузу' : 'Возобновить'}
                onClick={handleToggleEnabled} className={actionClass}>
                {m.enabled ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              </button>
              <button type="button" onClick={onMaintenance} className={actionClass}
                title={m.maintenance_start && m.maintenance_end ? 'Изменить обслуживание' : 'Запланировать обслуживание'}>
                <CalendarClock className="w-3.5 h-3.5" />
              </button>
              <button type="button" title="Редактировать" onClick={onEdit} className={actionClass}>
                <Pencil className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                title="Удалить"
                onClick={handleDelete}
                className="min-h-10 min-w-10 inline-flex items-center justify-center lg:min-h-0 lg:min-w-0 p-2 rounded-lg bg-soft hover:bg-bad-soft border border-line text-muted hover:text-bad btn-press"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Полоска последних 30 проверок (как в Uptime Kuma) */}
      <div className="flex items-center gap-1" aria-label="История последних 30 проверок">
        {bars.map((pt, idx) => (
          <div
            key={idx}
            title={
              pt
                ? `${pt.status === 'up' ? 'Доступен' : 'Недоступен'} · ${pt.latency_ms ?? 0} мс · ${new Date(pt.checked_at).toLocaleString('ru-RU')}`
                : 'Нет данных'
            }
            className={`h-5 flex-1 rounded-sm transition ${
              !pt ? 'bg-soft' : pt.status === 'up' ? 'bg-ok' : 'bg-bad'
            }`}
          />
        ))}
      </div>
    </div>
  );
}
