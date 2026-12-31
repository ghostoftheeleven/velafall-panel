import { useCallback } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { api } from '../api';
import { usePeriodicRead } from '../hooks/usePeriodicRead';
import { needsAttention, serviceHref, serviceKey, serviceLabel, serviceTransport } from '../services/inventory';
import type { CatalogPluginItem } from '../types';

export function ServerServices({ id, plugins }: { id: number; plugins: CatalogPluginItem[] }) {
  const request = useCallback(() => api.getServiceInventory(id), [id]);
  const { data, error, reload } = usePeriodicRead(request);
  if (error) return <p className="text-warn">{error} <button className="underline" onClick={reload}>Повторить</button></p>;
  if (!data) return <p className="text-muted">Загрузка сервисов…</p>;
  if (!data.length) return <a className="text-info hover:underline" href="#/plugins">Выбрать сервис в каталоге</a>;
  return <ul className="divide-y divide-line">
    {data.map(item => {
      const plugin = plugins.find(p => p.id === item.plugin_id);
      const href = serviceHref(item, plugin);
      return <li key={serviceKey(item)} className="py-2 space-y-1">
        <div className="flex items-center justify-between gap-2">
          {href.startsWith('#/plugins/') ? <a href={href} className="inline-flex items-center gap-1 text-info hover:underline">
            {item.name ?? plugin?.name ?? item.plugin_id}<ArrowUpRight size={14} /></a>
            : <strong>{item.name ?? item.plugin_id}</strong>}
          <span className="text-muted">{serviceTransport(item)}</span>
        </div>
        <div className={needsAttention(item) ? 'text-warn' : 'text-muted'}>
          {serviceLabel(item)}{item.detail && ' · ' + item.detail}
        </div>
      </li>;
    })}
  </ul>;
}
