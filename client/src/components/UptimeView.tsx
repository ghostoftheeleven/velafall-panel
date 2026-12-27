import { useState } from 'react';
import { Activity, Plus, Server as ServerIcon } from 'lucide-react';
import type { Server, UptimeMonitor } from '../types';
import { MonitorHistory } from './MonitorHistory';
import { StatusAnnouncementsCard } from './StatusAnnouncementsCard';
import { UptimeIncidents } from './UptimeIncidents';
import { UptimeMaintenanceModal } from './UptimeMaintenanceModal';
import { MonitorCard } from './uptime/MonitorCard';
import { MonitorEditor, type MonitorDraft } from './uptime/MonitorEditor';
import { StatusPage } from './uptime/StatusPage';
import { useUptime } from './uptime/useUptime';

interface UptimeViewProps {
  servers: Server[];
  readOnly?: boolean;
}

export function UptimeView({ servers, readOnly = false }: UptimeViewProps) {
  const { monitors, settings, loading, reload, replace, add, remove, setSettings } = useUptime();
  const [editor, setEditor] = useState<MonitorDraft | null>(null);
  const [maintenanceMonitor, setMaintenanceMonitor] = useState<UptimeMonitor | null>(null);

  function save(monitor: UptimeMonitor) {
    if (editor && 'monitor' in editor) replace(monitor);
    else add(monitor);
    setEditor(current => current === editor ? null : current);
  }

  const upCount = monitors.filter((m) => m.status === 'up').length;
  const downCount = monitors.filter((m) => m.status === 'down').length;
  const uptimes = monitors.map((m) => m.uptime_24h).filter((v): v is number => v !== null);
  const avgUptime24h = uptimes.length > 0 ? Math.round((uptimes.reduce((a, b) => a + b, 0) / uptimes.length) * 100) / 100 : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-ink">Мониторинг доступности</h2>
          <p className="text-xs text-muted mt-0.5">
            Встроенная проверка HTTP(S), TCP-портов, DNS и сроков SSL-сертификатов с уведомлениями в Telegram.
          </p>
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setEditor({})}
              className="inline-flex items-center gap-1.5 bg-brand text-on-accent text-xs font-semibold px-3.5 py-2 rounded-lg btn-press"
            >
              <Plus className="w-4 h-4" />
              <span>Добавить проверку</span>
            </button>
          </div>
        )}
      </div>

      {!readOnly && <MonitorHistory reload={reload} />}
      {/* Сводка */}
      {loading ? (
        <div className="bg-card border border-line rounded-xl p-8 text-center text-xs text-muted">Загрузка проверок…</div>
      ) : monitors.length === 0 ? (
        <div className="bg-card border border-line rounded-xl p-8 text-center space-y-4">
          <Activity className="w-8 h-8 text-muted mx-auto" />
          <div>
            <div className="text-sm font-medium text-ink">Проверок пока нет</div>
            <p className="text-xs text-muted mt-1">
              Добавьте сайт, API, порт сервера или домен. Панель будет проверять доступность по расписанию и писать в Telegram при сбоях.
            </p>
          </div>
          {!readOnly && servers.length > 0 && (
            <div className="flex flex-wrap justify-center gap-2 pt-2">
              {servers.slice(0, 4).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() =>
                    setEditor({ preset: {
                      name: `${s.name} (SSH)`,
                      type: 'tcp',
                      target: s.host,
                      port: s.ssh_port || 22,
                      server_id: s.id,
                    } })
                  }
                  className="inline-flex items-center gap-1.5 bg-soft hover:bg-soft-2 border border-line text-ink text-xs px-3 min-h-10 rounded-lg btn-press"
                >
                  <ServerIcon className="w-3.5 h-3.5 text-muted" />
                  <span>Добавить {s.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {([
            ['Всего проверок', monitors.length, 'text-ink'],
            ['Доступны', upCount, 'text-ok'],
            ['Недоступны', downCount, downCount > 0 ? 'text-bad' : 'text-ink'],
            ['Средний аптайм (24ч)', avgUptime24h !== null ? `${avgUptime24h}%` : '—', 'text-ink'],
          ] as const).map(([label, value, tone]) => (
            <div key={label} className="bg-card border border-line rounded-xl p-4">
              <div className="text-xs text-muted">{label}</div>
              <div className={`text-xl font-semibold font-mono tabular-nums mt-1 ${tone}`}>{value}</div>
            </div>
          ))}
        </div>
      )}

      <StatusPage settings={settings} readOnly={readOnly} onSaved={setSettings} />
      {!readOnly && <StatusAnnouncementsCard />}

      {!loading && monitors.length > 0 && (
        <div className="space-y-3">
          {monitors.map(monitor => (
            <MonitorCard key={monitor.id} monitor={monitor} readOnly={readOnly}
              onEdit={() => setEditor({ monitor })} onMaintenance={() => setMaintenanceMonitor(monitor)}
              onUpdate={replace} onDelete={remove} />
          ))}
        </div>
      )}

      <UptimeIncidents />
      {maintenanceMonitor && (
        <UptimeMaintenanceModal monitor={maintenanceMonitor}
          onClose={() => setMaintenanceMonitor(null)}
          onSaved={updated => {
            replace(updated);
            setMaintenanceMonitor(current => current === maintenanceMonitor ? null : current);
          }} />
      )}
      {editor && <MonitorEditor draft={editor} onSaved={save} onClose={() => setEditor(null)} />}
    </div>
  );
}
