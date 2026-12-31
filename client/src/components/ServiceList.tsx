import { useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { CatalogPluginItem, Server, ServiceInstance } from '../types';
import { parseServerDate } from '../utils';
import { needsAttention, serviceHref, serviceKey, serviceLabel, serviceTransport } from '../services/inventory';
import { Field } from './ui/Controls';

export function ServiceList({ services, servers, plugins }: {
  services: ServiceInstance[]; servers: Server[]; plugins: CatalogPluginItem[];
}) {
  const [query, setQuery] = useState('');
  const [attention, setAttention] = useState(false);
  const byId = new Map(plugins.map(p => [p.id, p]));
  const hosts = new Map(servers.map(s => [s.id, s.name]));
  const rows = services.map(item => {
    const plugin = byId.get(item.plugin_id);
    const where = item.server_id === null ? 'Панель' : hosts.get(item.server_id) ?? '№' + item.server_id;
    return { item, plugin, where, name: item.name ?? plugin?.name ?? item.plugin_id,
      status: serviceLabel(item), transport: serviceTransport(item) };
  });
  const visible = rows.filter(s => (!attention || needsAttention(s.item)) &&
    [s.name, s.where, s.status, s.transport, s.plugin?.name, s.item.detail].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="space-y-4">
    <div className="flex items-center flex-wrap gap-3">
      <Field type="search" aria-label="Поиск сервисов" placeholder="Сервис, сервер или состояние" value={query} onChange={e => setQuery(e.target.value)}
        className="flex-1 min-w-0 w-full max-w-lg rounded-lg border border-line bg-paper px-3 py-2.5 text-sm" />
      <button type="button" className="min-h-10 rounded-lg btn-press border border-line px-3 text-sm aria-pressed:bg-brand-soft" aria-pressed={attention}
        onClick={() => setAttention(value => !value)}>Требуют внимания · {services.filter(needsAttention).length}</button>
      <a href="#/plugins" className="rounded-lg btn-press bg-brand text-on-accent px-4 py-2.5 text-sm">Каталог плагинов</a>
    </div>
    <p className="text-xs text-muted">Показано: {visible.length}. Отметка плагина подтверждает установку. Состояние видно после проверки.</p>
    <div className="bg-card border border-line rounded-xl px-4">
      {visible.map(({ item, plugin, name, where, status, transport }) => {
        const version = item.plugin_version ?? plugin?.installed_version;
        return <a key={serviceKey(item)} href={serviceHref(item, plugin)}
          className="grid grid-cols-1 md:grid-cols-[2fr_2fr_2fr_1.5fr_auto] items-center gap-2 py-3 text-sm border-b border-line last:border-0 hover:text-info min-w-0">
          <div className="min-w-0"><strong className="block truncate">{name}</strong>
            <div className="text-xs text-muted">{item.version && 'Сервис ' + item.version + ' '}{version && 'Плагин ' + version}</div>
          </div>
          <div className="truncate">{where}{transport && item.server_id && <span className="text-xs text-muted"> · {transport}</span>}</div>
          <div><span className={['running','online'].includes(item.status) ? 'text-ok' : needsAttention(item) ? 'text-warn' : 'text-muted'}>{status}</span>
            {item.detail && <div className="text-xs text-muted wrap-anywhere">{item.detail}</div>}</div>
          <time className="text-xs text-muted">{item.updated_at ? parseServerDate(item.updated_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : '—'}</time>
          <ArrowUpRight className="hidden md:block text-muted" size={15} />
        </a>;
      })}
      {!visible.length && <p className="py-6 text-muted text-sm">{rows.length ? 'Ничего не найдено.' : 'Нет зарегистрированных экземпляров. Откройте сервер, чтобы настроить сервис.'}</p>}
    </div>
  </div>;
}
