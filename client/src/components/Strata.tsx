import { useCallback, useState } from 'react';
import { Activity, Layers, List, SlidersHorizontal } from 'lucide-react';
import { api } from '../api';
import { profile } from '#profile/index';
import { usePeriodicRead } from '../hooks/usePeriodicRead';
import { usePreference } from '../hooks/usePreference';
import { getPluginIcon } from '../plugins/menu';
import { fleetLoad, freshMetrics, serverIndicator, SERVER_INDICATOR_DOT, SERVER_INDICATOR_LABEL } from '../serverHealth';
import type { CatalogPluginItem, Overview, Server, ServerMetricsPoint } from '../types';
import { countryFlag } from '../utils';
import { MetricCurve } from './ui/MetricCurve';
import { ServerMetricsCompareModal } from './ServerMetricsCompareModal';
import { StrataWave } from './StrataWave';

type Props = {
  servers: Server[]; plugins: CatalogPluginItem[]; data?: Overview;
  now: number; owner: string; title: string; issues: number; attention?: string;
};
import { groupServices, serviceHref, stateNames as labels } from '../services/inventory';
const tones = ['text-brand', 'text-ok', 'text-warn', 'text-violet'];

function Resources({ history, server, now, index }: {
  history?: ServerMetricsPoint[]; server: Server; now: number; index: number;
}) {
  const m = freshMetrics(server, now);
  const points = history?.map((point, i, all) => point.cpu_percent == null ? null : {
    x: all.length === 1 ? 90 : i * 180 / (all.length - 1), y: 48 - point.cpu_percent * .44,
  });
  const percent = (v?: number | null) => v == null ? '—' : `${Math.round(v)}%`;
  return <a href={`#/servers/${server.id}`} title="ЦП за час и текущие показатели">
    <div className={`strata-chart ${tones[index % tones.length]}`}>
      {points?.some(Boolean) ? <svg viewBox="-3 0 186 52" preserveAspectRatio="none" aria-hidden="true">
        <MetricCurve points={points} baseline={52} color="currentColor" />
      </svg> : <span className="text-faint text-xs">Нет истории</span>}
    </div>
    <div className="text-xs font-mono text-muted">ЦП {percent(m?.cpu_percent)} · ОЗУ {percent(m?.ram_percent)}</div>
    {m?.disk_percent != null && <div className={`mt-1 text-xs font-mono ${m.disk_percent > 90 ? 'text-warn' : 'text-muted'}`}>Диск {percent(m.disk_percent)}</div>}
  </a>;
}

function useHistory(ids: string) {
  const read = useCallback(async () => ids ? api.compareServerMetrics(ids.split(',').map(Number), '1h') : undefined, [ids]);
  return usePeriodicRead(read);
}

function Matrix({ servers: all, data, plugins, owner, now }: Props) {
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState('default');
  const priority = { bad: 0, warn: 1, installing: 2, idle: 3, ok: 4 };
  const rank = (s: Server) => {
    if (sort === 'state') return -priority[serverIndicator(s)];
    const m = freshMetrics(s, now);
    return (sort === 'cpu' ? m?.cpu_percent : sort === 'ram' ? m?.ram_percent : m?.disk_percent) ?? -1;
  };
  const ordered = sort === 'default' ? all : [...all].sort((a, b) => rank(b) - rank(a));
  const start = Math.min(offset, Math.floor((all.length - 1) / 8) * 8);
  const servers = ordered.slice(start, start + 8);
  const ids = servers.filter(s => !s.remote_panel_id).map(s => s.id).join(',');
  const [compare, setCompare] = useState(false);
  const [settings, setSettings] = useState(false);
  const [compact, setCompact] = usePreference(`strata.compact.${owner}`, false, v => typeof v === 'boolean');
  const [hidden, setHidden] = usePreference<string[]>(`strata.layers.${owner}`, [],
    v => Array.isArray(v) && v.every(id => typeof id === 'string'));
  const { data: history, error } = useHistory(compact ? '' : ids);
  const series = new Map(history?.servers.map(s => [s.server_id, s.points]));
  const services = groupServices(data?.services ?? []);
  const control = 'inline-flex items-center gap-2 min-h-10 rounded-lg btn-press border border-line px-3 text-sm hover:bg-soft aria-pressed:text-brand';
  return <>
    <div className="flex items-center flex-wrap gap-2">
      <h2 className="font-semibold text-lg sm:text-xl mr-auto">Слои сети</h2>
      <select className="rounded-lg border border-line bg-page text-sm px-2 min-h-10" aria-label="Сортировка серверов"
        value={sort} onChange={e => { setOffset(0); setSort(e.target.value); }}>
        <option value="default">По порядку</option><option value="state">Сначала сбои</option>
        <option value="cpu">По ЦП</option><option value="ram">По ОЗУ</option><option value="disk">По диску</option>
      </select>
      {all.length > 8 && <>
        <button className={control} disabled={!start} aria-label="Предыдущие серверы" onClick={() => setOffset(start - 8)}>←</button>
        <span className="text-xs text-muted">{start + 1}–{start + servers.length} / {all.length}</span>
        <button className={control} disabled={start + 8 >= all.length} aria-label="Следующие серверы" onClick={() => setOffset(start + 8)}>→</button>
      </>}
      <button className={control} onClick={() => setCompare(true)}><Layers size={17} />Сравнить</button>
      <button className={control} aria-label="Компактный вид" aria-pressed={compact} onClick={() => setCompact(!compact)}><List size={18} /></button>
      {!!plugins.length && <button className={control} aria-label="Видимые слои" aria-pressed={settings}
        onClick={() => setSettings(!settings)}><SlidersHorizontal size={17} /></button>}
    </div>
    {settings && <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">{plugins.map(p =>
      <label key={p.id} className="flex items-center gap-2 min-h-10"><input type="checkbox" checked={!hidden.includes(p.id)}
        onChange={e => setHidden(e.target.checked ? hidden.filter(id => id !== p.id) : [...hidden, p.id])} />{p.name}</label>)}</div>}
    {error && !compact && <p className="text-xs text-warn">История ЦП: {error}</p>}
    <div className="overflow-auto rounded-xl border border-line bg-card">
      <table className="strata-table" data-compact={compact} aria-label="Слои сети">
        <thead><tr><th className="text-xs uppercase tracking-widest"><span className="text-muted">Сервер / IP</span></th>
          {servers.map(s => <th key={s.id} scope="col">
            <a href={`#/servers/${s.id}`} aria-label={`Открыть узел: ${s.name}, ${SERVER_INDICATOR_LABEL[serverIndicator(s)]}`}>
              <span className="block truncate text-base font-semibold">{s.country && countryFlag(s.country)} {s.name}</span>
              <span className="block truncate text-muted font-mono text-xs mt-1">
                <span className={`inline-block size-2 rounded-full mr-2 ${SERVER_INDICATOR_DOT[serverIndicator(s)]}`} />{s.host}
              </span>
            </a>
          </th>)}</tr></thead>
        <tbody>
          <tr><th scope="row"><span className="flex gap-2 items-center"><Activity size={18} />Ресурсы</span></th>
            {servers.map((s, i) => <td key={s.id}><Resources server={s} now={now} history={series.get(s.id)} index={i} /></td>)}</tr>
          {plugins.filter(p => !hidden.includes(p.id)).map(p => {
            const Icon = getPluginIcon(p);
            return <tr key={p.id}>
              <th scope="row"><a href={`#/plugins/${p.id}`}>
                <span data-plugin={p.id} className="plugin-glyph"><Icon size={18} /></span>{p.name}
              </a></th>
              {servers.map(s => {
                const vpn = profile.extensionFor?.(p.id) && s.status && s.status !== 'uninstalled' && s.protocol && profile.providerFor?.(s.protocol)?.id === p.id;
                const items = services.get(`${s.id}:${p.id}`) ?? [];
                const first = items[0];
                const state = p.enabled === false ? 'disabled' : first?.source === 'badge' ? 'badge' :
                  first?.status ?? (vpn ? s.status : '');
                const dot = ['running', 'online'].includes(state) ? 'bg-ok' :
                  ['error', 'offline', 'missing'].includes(state) ? 'bg-bad' : ['stopped', 'degraded'].includes(state) ? 'bg-warn' : 'bg-muted';
                const title = [s.name, p.name, ...items.map(item => item.detail)].filter(Boolean).join(' · ');
                return <td key={s.id}><a href={first ? serviceHref(first, p) : '#/servers/' + s.id} title={title}>
                  {state ? <><span className={`inline-block size-2 rounded-full mr-2 ${dot}`} />
                    {items.length > 1 && <span className="font-mono">{items.length} · </span>}
                    {vpn && state === 'online' && s.client_count != null ? `${s.client_count} кл.` : labels[state] ?? 'Неизвестно'}
                  </> : <span className="text-muted">—</span>}
                </a></td>;
              })}
            </tr>;
          })}
        </tbody>
      </table>
    </div>
    {compare && <ServerMetricsCompareModal servers={all} onClose={() => setCompare(false)} />}
  </>;
}

export function Strata(props: Props) {
  const { servers, now, data, title, plugins, issues } = props;
  const { cpu } = fleetLoad(servers, now);
  const totals = [
    ['Серверы', servers.length, '#/servers'], ['Сервисы', data?.services.length, '#/services'],
    ['Модули', plugins.length, '#/plugins'], ['Внимание', issues, props.attention ?? '#/events'],
  ] as const;
  return <>
    <div className="strata-head relative isolate overflow-hidden border-b border-line pt-2 pb-6">
      <StrataWave cpu={cpu} data={data} />
      <h1 className="text-2xl sm:text-4xl font-semibold tracking-tight">{servers.length ? 'Инфраструктура' : 'Добро пожаловать в Velafall'}</h1>
      {!!servers.length && <p className="mt-1 text-muted text-sm">{title}</p>}
      <div className="mt-5 flex text-xs text-muted">
        {totals.map(([label, count, href], i) => <a key={label} href={href} aria-label={i === 2 ? `Плагины: открыть каталог (${count})` : undefined}
          className="border-l border-line first:border-0 px-2 sm:px-6 first:pl-0 hover:text-brand">
          <strong className={`block text-xl sm:text-3xl font-semibold mb-1 ${i === 3 && count ? 'text-warn' : 'text-ink'}`}>
            {count == null ? '—' : String(count).padStart(2, '0')}
          </strong>{label}
        </a>)}
      </div>
    </div>
    {!!servers.length && <Matrix {...props} />}
  </>;
}
