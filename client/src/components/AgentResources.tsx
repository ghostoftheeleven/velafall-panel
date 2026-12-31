import { useCallback, useState } from 'react';
import { hostsApi, type AgentLimits, type MonitoredHost } from '../api/hosts';
import { usePeriodicRead } from '../hooks/usePeriodicRead';
import { formatBytes } from '../utils';
import { Button, Field } from './ui/Controls';
import { MetricCurve } from './ui/MetricCurve';
import { useFeedback } from './ui/feedback-context';

const resources = { cpu: 'ЦП', ram: 'ОЗУ', disk: 'Диск', swap: 'Swap', rx: 'Приём', tx: 'Отправка' };
const periods = { '1h': 1, '6h': 6, '24h': 24, '7d': 168 };
type Agent = Extract<MonitoredHost, { kind: 'agent' }>;

function Limits({ host, refresh }: { host: Agent; refresh: () => void }) {
  const { toast } = useFeedback();
  const [values, setValues] = useState(host.limits ?? { cpu: 90, ram: 90, disk: 90 });
  const [busy, setBusy] = useState(false);
  return <form className="flex items-end gap-3 flex-wrap" onSubmit={async event => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await hostsApi.limits(host.id, values);
      toast('Пороги агента сохранены', 'success');
      refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Не удалось сохранить пороги', 'error');
    } finally { setBusy(false); }
  }}>
    <p className="basis-full text-xs text-muted">Уведомления при загрузке от заданного процента. Для ЦП нужны два замера подряд.</p>
    {(Object.keys(values) as (keyof AgentLimits)[]).map(key =>
      <Field label={resources[key] + ', %'} type="number" disabled={busy} key={key} min={10} max={100} required className="control-field w-24"
        value={values[key] || ''} onChange={event => setValues({ ...values, [key]: Number(event.target.value) })} />)}
    <Button type="submit" disabled={busy}>Сохранить пороги</Button>
  </form>;
}

export function AgentResources({ host, refresh }: { host: Agent; refresh: () => void }) {
  const [range, setRange] = useState<keyof typeof periods>('24h');
  const read = useCallback(async () => ({ range, points: await hostsApi.history(host.id, range), checked: Date.now() }), [host.id, range]);
  const { data, error, reload } = usePeriodicRead(read);
  const metrics = host.metrics;
  const span = periods[range] * 3600000;
  const fields = Object.keys(resources) as (keyof typeof resources)[];
  const volumes = metrics?.volumes ?? [];
  return <section aria-label="История ресурсов агента" className="basis-full min-w-0 space-y-3">
    <div className="flex items-center flex-wrap gap-2">
      <strong className="mr-auto">Ресурсы агента</strong>
      {Object.entries(periods).map(([key, hours]) =>
        <Button key={key} aria-pressed={key === range} tone={key === range ? 'secondary' : 'quiet'}
          onClick={() => setRange(key as keyof typeof periods)}>{hours === 168 ? '7 дн.' : hours + ' ч'}</Button>)}
    </div>
    {metrics && <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
      {metrics.system && <span>{metrics.system}</span>}
      {metrics.kernel && <span>Ядро {metrics.kernel}</span>}
      {metrics.cpuCores && <span>Логических ЦП · {metrics.cpuCores}</span>}
      {metrics.dockerVersion && <span>Пакет Docker · {metrics.dockerVersion}</span>}
    </div>}
    {error ? <p role="alert" className="text-warn">{error} <button className="underline" onClick={reload}>Повторить</button></p>
      : !data || data.range !== range ? <p className="text-xs text-muted">Загрузка истории…</p>
      : !data.points.length ? <p className="text-xs text-muted">Пока нет замеров за этот период.</p>
      : <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {fields.map(key => {
          const series = data.points;
          const values = series.flatMap(row => row[key] == null ? [] : [row[key]]);
          if (!values.length) return null;
          const rate = key === 'rx' || key === 'tx';
          const max = rate ? Math.max(...values, 1) : 100;
          const points = series.flatMap((row, i) => {
            const value = row[key];
            if (value === null) return [null];
            const gap = i > 0 && row.at - series[i-1].at > Math.max(180000, span / 120);
            return [...(gap ? [null] : []), { x: 2 + 296 * (1 - (data.checked - row.at) / span), y: 58 - value / max * 55 }];
          });
          const latest = series.at(-1)?.[key];
          return <div key={key} className="rounded-lg border border-line p-3 space-y-2 min-w-0 text-xs">
            <div className="flex justify-between gap-1"><span>{resources[key]}</span>
              <span className="font-mono">{latest == null ? '—' : rate ? formatBytes(latest) + '/с' : latest + '%'}</span></div>
            <svg viewBox="0 0 300 60" preserveAspectRatio="none" className="h-14 w-full text-brand" role="img"
              aria-label={resources[key] + ' · замеров ' + values.length}>
              <MetricCurve points={points} baseline={60} color="currentColor" />
            </svg>
          </div>;
        })}
      </div>}
    {volumes.length > 0 && <div className="space-y-1 text-xs">
      {volumes.map(vol => <div key={vol.id} className="flex gap-2 flex-wrap justify-between">
        <span className="text-muted">Том {vol.id}</span>
        <span className="font-mono">Свободно {formatBytes(vol.freeBytes)} из {formatBytes(vol.totalBytes)}</span>
      </div>)}
    </div>}
    {host.limits && <Limits key={JSON.stringify(host.limits)} host={host} refresh={refresh} />}
  </section>;
}
