import { useCallback, useState } from 'react';
import { useFavorites, usePreference, useStoredChoice } from '../../hooks/usePreference';
import type { ServerPreset, ServerSort, ServerStatusFilter } from './serverList';

export const statuses = { all: 'Все', ok: 'В сети', attention: 'Проверить', bad: 'Нет связи' };
export const sortLabels = { name: 'имя', status: 'статус', cpu: 'ЦП', disk: 'диск' };
export const statusOptions = Object.keys(statuses) as ServerStatusFilter[];
const sortOptions = Object.keys(sortLabels) as ServerSort[];

function validPresets(items: ServerPreset[]) {
  return Array.isArray(items) && items.every(p => p && statusOptions.includes(p.status) && sortOptions.includes(p.sort)
    && (p.tag === null || typeof p.tag === 'string') && typeof p.favorites === 'boolean');
}

export function useServerFilters(owner: string = 'local') {
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<ServerStatusFilter>('all');
  const [tag, setTag] = useState<string | null>(null);
  const [favorites, setOnlyFavorites] = useState(false);
  const [sort, changeSort] = useStoredChoice('dementia.servers.sort.v1', sortOptions);
  const [ids, setIds] = useFavorites(owner);
  const [presets, setPresets] = usePreference<ServerPreset[]>('dementia.filters.' + owner, [], validPresets);
  // Текст поиска остаётся только на экране.
  const preset = { status, tag, favorites, sort };

  const toggleFavorite = useCallback((id: number) => {
    setIds(current => current.includes(id) ? current.filter(saved => saved !== id) : [...current, id]);
  }, [setIds]);
  const apply = (next: ServerPreset) => {
    setQuery('');
    setStatus(next.status);
    setTag(next.tag);
    setOnlyFavorites(next.favorites);
    if (next.sort !== sort) changeSort(next.sort);
  };
  const reset = (status: ServerStatusFilter = 'all') => apply({ status, tag: null, favorites: false, sort });
  const save = () => setPresets(list => [preset, ...list.filter(p =>
    p.tag !== tag || p.status !== status || p.favorites !== favorites || p.sort !== sort)].slice(0, 8));
  const remove = (index: number) => setPresets(list => list.filter((_, i) => i !== index));
  return { query, setQuery, preset, setStatus, setTag, setOnlyFavorites, changeSort,
    favoriteIds: new Set(ids), toggleFavorite, presets, apply, save, remove, reset };
}
