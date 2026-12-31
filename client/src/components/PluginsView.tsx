import React, { useMemo, useState } from 'react';
import { Check, ExternalLink, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import type { CatalogPluginItem, PluginCategory, PluginsOverview } from '../types';
import { CATEGORY_LABELS, hasPermissionManifest, permissionLabels, sdkBadge } from '../plugins/catalog';
import { getPluginIcon } from '../plugins/menu';
import { PluginDetails } from './plugins/PluginDetails';
import { usePluginActions, type ReloadCatalog } from './plugins/usePluginActions';

interface PluginsViewProps {
  overview: PluginsOverview;
  readOnly?: boolean;
  workspaces?: CatalogPluginItem[];
  initialPluginId?: string | null;
  onOpenPlugin?: (pluginId: string) => void;
  onChanged: ReloadCatalog;
}

export function PluginsView({
  overview: { catalog, repos }, readOnly = false, workspaces = [], initialPluginId = null, onOpenPlugin, onChanged,
}: PluginsViewProps) {
  const actions = usePluginActions(onChanged);
  const { updateProgress, repoUrl, setRepoUrl, addingRepo } = actions;
  const [tab, setTab] = useState<'catalog' | 'repos'>('catalog');
  const [category, setCategory] = useState<'all' | PluginCategory>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(initialPluginId);
  const selected = useMemo(
    () => (selectedId ? catalog.find((p) => p.id === selectedId) ?? null : null),
    [catalog, selectedId],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((p) => {
      if (category !== 'all' && p.category !== category) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.short_description.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q)
      );
    });
  }, [catalog, category, search]);

  const updatablePlugins = useMemo(
    () => catalog.filter((p) => p.installed && p.update_available),
    [catalog],
  );

  if (selected) {
    return <PluginDetails key={selected.id} selected={selected} readOnly={readOnly} actions={actions}
      onOpenPlugin={workspaces.some(p => p.id === selected.id) ? onOpenPlugin : undefined}
      closeDetails={() => setSelectedId(null)} />;
  }

  return (
    <div className="module-library">
      {tab === 'catalog' && workspaces.length > 0 && onOpenPlugin && (
        <section aria-label="Установленные плагины" className="module-shelf">

          <h1 className="font-semibold text-xl mb-3">Мои плагины</h1>
          <div className="module-launchers">
            {workspaces.map(plugin => {
              const Icon = getPluginIcon(plugin);
              return <button key={plugin.id} type="button" aria-label={plugin.name} data-guest-ok onClick={() => onOpenPlugin(plugin.id)}
                className="flex items-center gap-3 rounded-xl px-2 py-3 text-left hover:bg-brand-soft btn-press min-w-0">
                <span data-plugin={plugin.id} className="plugin-glyph size-10 shrink-0 rounded-xl grid place-items-center">
                  <Icon className="size-5" />
                </span>
                <span className="min-w-0">
                  <span className="block font-semibold truncate">{plugin.name}</span>
                  <span className="block text-xs text-muted truncate mt-1">{plugin.short_description}</span>
                </span>
                <ExternalLink size={15} className="ml-auto shrink-0 text-muted" />
              </button>;
            })}
          </div>
        </section>
      )}
      <div className="min-w-0 flex-1 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-lg bg-card border border-line p-0.5" role="tablist" aria-label="Разделы плагинов" data-guest-ok>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'catalog'}
              onClick={() => setTab('catalog')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${
                tab === 'catalog' ? 'bg-brand-soft text-brand' : 'text-muted hover:text-ink'
              }`}
            >
              Каталог ({catalog.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'repos'}
              onClick={() => setTab('repos')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition ${
                tab === 'repos' ? 'bg-brand-soft text-brand' : 'text-muted hover:text-ink'
              }`}
            >
              Репозитории ({repos.length})
            </button>
          </div>

          {tab === 'catalog' && (
            <div className="flex items-center gap-2 flex-wrap">
              {!readOnly && updatablePlugins.length >= 2 && (
                <button
                  type="button"
                  disabled={actions.updating}
                  onClick={() => actions.updateAll(updatablePlugins)}
                  className="inline-flex items-center gap-1.5 bg-brand text-on-accent font-semibold text-xs px-3.5 py-2 rounded-lg btn-press disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${updateProgress ? 'animate-spin' : ''}`} />
                  <span>
                    {updateProgress
                      ? `Обновление ${updateProgress.done}/${updateProgress.total}…`
                      : `Обновить все (${updatablePlugins.length})`}
                  </span>
                </button>
              )}
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-faint absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Поиск плагинов…"
                  data-guest-ok
                  className="bg-paper border border-line rounded-lg pl-8 pr-3 py-1.5 text-xs text-ink placeholder-faint w-48 sm:w-56"
                />
              </div>
              <div className="inline-flex rounded-lg bg-card border border-line p-0.5 overflow-x-auto max-w-full" data-guest-ok>
                {(['all', 'vpn', 'service', 'network', 'utility'] as const).map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategory(cat)}
                    className={`px-2.5 py-1 rounded-md text-xs transition shrink-0 ${
                      category === cat ? 'bg-brand-soft text-brand font-medium' : 'text-muted hover:text-ink'
                    }`}
                  >
                    {CATEGORY_LABELS[cat]}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {tab === 'catalog' ? (
          filtered.length === 0 ? (
            <div className="bg-card border border-line rounded-2xl p-8 text-center text-xs text-faint">
              Плагины по выбранному фильтру не найдены.
            </div>
          ) : (
            <ul className="catalog-grid" aria-label="Каталог плагинов">
              {filtered.map((p) => (
                <li key={p.id} className="min-w-0 flex">
                  <button
                    type="button"
                    data-guest-ok
                    onClick={() => setSelectedId(p.id)}
                    className="group w-full text-left bg-card border border-line hover:border-brand rounded-2xl p-5 min-w-0 flex flex-col justify-between gap-4 transition cursor-pointer"
                  >
                    <div className="space-y-2 min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span data-plugin={p.id} className="plugin-glyph grid size-10 rounded-lg place-items-center shrink-0">{React.createElement(getPluginIcon(p), { size: 20 })}</span>
                          <span className="text-base font-semibold text-ink wrap-anywhere">{p.name}</span>
                        </div>
                        <span className="shrink-0 text-right">
                          <span className="block text-xs font-mono text-faint">v{p.version}</span>
                          {p.kind === 'runtime' && (
                            <span className="block text-xs text-muted mt-0.5">{sdkBadge(p)}</span>
                          )}
                        </span>
                      </div>
                      <p className="text-xs text-muted leading-relaxed wrap-anywhere">{p.short_description}</p>
                      {hasPermissionManifest(p) && (
                        <p className="text-xs text-muted wrap-anywhere">
                          {permissionLabels(p).length ? <>Доступ: {permissionLabels(p).map((label, index) => <React.Fragment key={label}>{index > 0 && ', '}<span>{label}</span></React.Fragment>)}</> : 'Без дополнительных разрешений SDK'}
                        </p>
                      )}
                    </div>

                    <div className="pt-2.5 border-t border-line/70 flex items-center justify-between gap-2 text-xs flex-wrap">
                      <span className="text-faint truncate">
                        {p.repo_builtin ? 'Официальный' : p.repo_name}
                      </span>
                      {p.module_unavailable ? (
                        <span className="text-warn font-medium">Ошибка загрузки</span>
                      ) : p.update_available ? (
                        <span className="px-2 py-0.5 rounded-full bg-warn-soft text-warn font-medium shrink-0">
                          Обновление
                        </span>
                      ) : p.installed ? (
                        <span className="inline-flex items-center gap-1 text-ok font-medium shrink-0">
                          <Check className="w-3 h-3" />
                          Установлен
                        </span>
                      ) : (
                        <span className="text-muted group-hover:text-ink transition shrink-0">Открыть</span>
                      )}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : (
          <div className="space-y-4">
            {!readOnly && (
              <form onSubmit={actions.addRepo} className="bg-card border border-line rounded-2xl p-4 sm:p-5 space-y-3">
                <div>
                  <h3 className="text-sm font-semibold text-ink">Добавить сторонний репозиторий</h3>
                  <p className="text-xs text-muted mt-0.5">
                    Укажите прямую ссылку на файл <span className="font-mono text-ink">catalog.json</span> (например, с GitHub Raw).
                  </p>
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="url"
                    required
                    value={repoUrl}
                    onChange={(e) => setRepoUrl(e.target.value)}
                    placeholder="https://raw.githubusercontent.com/user/repo/main/catalog.json"
                    className="flex-1 bg-paper border border-line rounded-lg px-3 py-2 text-xs font-mono text-ink placeholder-faint"
                  />
                  <button
                    type="submit"
                    disabled={addingRepo}
                    className="inline-flex items-center justify-center gap-1.5 bg-brand text-on-accent font-semibold text-xs px-4 py-2 rounded-lg btn-press disabled:opacity-50 shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{addingRepo ? 'Загрузка…' : 'Добавить'}</span>
                  </button>
                </div>
              </form>
            )}

            <div className="space-y-2.5">
              {repos.map((r) => (
                <div key={r.id} className="bg-card border border-line rounded-2xl p-4 flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-ink">{r.name}</span>
                      {r.builtin && (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-ok-soft text-ok">Официальный</span>
                      )}
                      <span className="text-xs font-mono text-faint">{r.plugin_count} плаг.</span>
                    </div>
                    {r.description && <p className="text-xs text-muted">{r.description}</p>}
                    {r.url && <p className="text-xs font-mono text-faint break-all">{r.url}</p>}
                    {r.last_error && <p className="text-xs text-bad">Ошибка обновления: {r.last_error}</p>}
                  </div>

                  {!readOnly && (
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={actions.repoBusy(r.id)}
                        onClick={() => actions.syncRepo(r)}
                        className="inline-flex items-center gap-1.5 bg-soft hover:bg-soft-2 border border-line text-ink text-xs px-3 py-1.5 rounded-lg transition disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${actions.repoBusy(r.id) ? 'animate-spin' : ''}`} />
                        <span>Обновить</span>
                      </button>
                      {!r.builtin && (
                        <button
                          type="button"
                          disabled={actions.repoBusy(r.id)}
                          onClick={() => actions.deleteRepo(r)}
                          aria-label={`Удалить репозиторий ${r.name}`}
                          className="p-1.5 text-muted hover:text-bad bg-soft hover:bg-bad-soft border border-line rounded-lg transition disabled:opacity-50"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
