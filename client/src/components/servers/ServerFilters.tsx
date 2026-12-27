import type { ReactNode } from 'react';
import { Search, Star, Tag } from 'lucide-react';
import { FilterBar } from '../ui/Controls';
import type { buildServerList, ServerSort } from './serverList';
import { statuses, sortLabels, statusOptions, type useServerFilters } from './useServerFilters';

interface Props {
  filters: ReturnType<typeof useServerFilters>;
  list: ReturnType<typeof buildServerList>;
  total: number;
  showFavorites: boolean;
  children: ReactNode;
}

export function ServerFilters({ filters, list, total, showFavorites, children }: Props) {
  const { status, tag, favorites, sort } = filters.preset;
  const { statusCounts, allTags, favoriteCount } = list;
  return <>
    {total >= 2 && (
      <div data-guest-ok className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] xl:grid-cols-[minmax(0,1fr)_auto_auto] items-center">
        <label className="relative flex-1 min-w-0">
          <span className="sr-only">Поиск серверов</span>
          <Search className="w-4 h-4 text-faint absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input type="search" value={filters.query} onChange={e => filters.setQuery(e.target.value)}
            placeholder="Имя, хост или страна"
            className="w-full bg-paper border border-line rounded-lg pl-9 pr-3 py-2 text-xs text-ink placeholder-faint focus:outline-none focus:border-brand transition" />
        </label>
        <label className="flex items-center gap-2 text-xs text-faint shrink-0">
          <span>Сортировка</span>
          <select aria-label="Сортировка серверов" value={sort} onChange={e => filters.changeSort(e.target.value as ServerSort)}
            className="bg-paper border border-line rounded-lg px-2.5 py-2 text-xs text-ink focus:outline-none focus:border-brand transition">
            <option value="name">По имени</option>
            <option value="status">Проблемные сверху</option>
            <option value="cpu">По ЦП</option>
            <option value="disk">По диску</option>
          </select>
        </label>
        <FilterBar data-guest-ok className="grid grid-cols-2 sm:flex sm:col-span-2 xl:col-span-1" role="group" aria-label="Фильтр серверов по статусу">
          {statusOptions.map(id => (
            <button key={id} type="button" aria-label={statuses[id]}
              title={id === 'attention' ? 'Мало места, ожидание опроса или установка' : undefined}
              aria-pressed={status === id} onClick={() => filters.setStatus(id)}
              className={`inline-flex items-center justify-between gap-1.5 px-3 min-h-10 rounded-lg text-xs border transition ${
                status === id ? 'bg-brand-soft border-brand/40 text-brand font-medium' : 'bg-paper border-line text-muted hover:text-ink'
              }`}>
              <span>{statuses[id]}</span>
              <span aria-hidden="true" className="font-mono tabular-nums text-faint">{statusCounts[id]}</span>
            </button>
          ))}
        </FilterBar>
      </div>
    )}
    {(showFavorites || allTags.length > 0) && (
      <details className="text-sm text-muted" data-guest-ok>
        <summary className="cursor-pointer hover:text-brand py-2">
          {showFavorites ? 'Избранное и фильтры' : 'Теги'}
          {favorites && ', избранное'}{tag && `, ${tag}`}
        </summary>
        <div className="space-y-3 py-2">
          {children}
          {showFavorites && <div className="flex flex-wrap items-center gap-2 text-xs">
            <button data-guest-ok aria-pressed={favorites} onClick={() => filters.setOnlyFavorites(!favorites)}
              className={`inline-flex gap-2 items-center min-h-10 rounded-lg border border-line px-3 ${favorites ? 'text-warn bg-warn-soft' : 'text-muted'}`}>
              <Star size={15} /> Избранное: {favoriteCount}
            </button>
            <button data-guest-ok className="min-h-10 px-3 text-muted hover:text-ink" onClick={filters.save}>
              Сохранить фильтры и сортировку
            </button>
            {filters.presets.map((p, i) => <span key={i} className="inline-flex bg-card border border-line rounded-lg">
              <button data-guest-ok className="px-3 min-h-10 break-all" onClick={() => filters.apply(p)}>
                {[p.favorites && 'Избранное', p.tag, statuses[p.status], sortLabels[p.sort]].filter(Boolean).join(', ')}
              </button>
              <button data-guest-ok aria-label={`Удалить фильтр ${i + 1}`} className="min-w-10 text-muted hover:text-bad"
                onClick={() => filters.remove(i)}>×</button>
            </span>)}
          </div>}
          {allTags.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Фильтр серверов по тегам">
              <Tag className="w-3.5 h-3.5 text-faint shrink-0" />
              {[null, ...allTags].map(value => {
                const active = tag?.toLowerCase() === value?.toLowerCase();
                return (
                  <button key={value === null ? 'all' : 'tag-' + value} type="button"
                    onClick={() => filters.setTag(active ? null : value)}
                    className={`px-2.5 py-1 rounded-lg text-xs border transition ${
                      active ? 'bg-brand-soft border-brand/40 text-brand font-medium' : 'bg-paper border-line text-muted hover:text-ink'
                    }`}>
                    {value ?? 'Все теги'}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </details>
    )}
  </>;
}
