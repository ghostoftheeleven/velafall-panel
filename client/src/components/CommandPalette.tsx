import React, { useEffect, useMemo, useState } from 'react';
import { Puzzle, Search, X } from 'lucide-react';
import type { CatalogPluginItem, Server } from '../types';
import { settingsGroups, CORE_TABS, GUEST_CORE_TABS, OPERATOR_CORE_TABS, type CoreTabId } from '../navigation';
import { SERVER_INDICATOR_DOT, SERVER_INDICATOR_LABEL, serverIndicator } from '../serverHealth';
import { getPluginIcon, pluginRoutes } from '../plugins/menu';
import { countryName } from '../utils';
import { ModalShell } from './ui/Modal';

type PaletteItem =
  | {
      kind: 'server';
      key: string;
      title: string;
      subtitle: string;
      server: Server;
    }
  | {
      kind: 'tab';
      key: string;
      title: string;
      subtitle: string;
      tab: CoreTabId;
      href?: string;
    }
  | {
      kind: 'plugin';
      key: string;
      title: string;
      subtitle: string;
      plugin: CatalogPluginItem;
      section?: string;
    };

interface CommandPaletteProps {
  servers: Server[];
  installedCatalogPlugins: CatalogPluginItem[];
  readOnly?: boolean;
  operator?: boolean;
  onClose: () => void;
  onSelectServer: (id: number) => void;
  onSelectTab: (tab: CoreTabId) => void;
  onSelectPlugin: (pluginId: string, section?: string) => void;
}

const normalize = (value: string) => value.trim().toLowerCase().replaceAll('ё', 'е');
const matches = (query: string, values: (string | null | undefined)[]) =>
  !query || values.some((value) => value && normalize(value).includes(query));
const optionId = (item: PaletteItem) => `command-palette-option-${item.key}`;
const GROUP_LABEL: Record<PaletteItem['kind'], string> = {
  server: 'Серверы',
  tab: 'Разделы',
  plugin: 'Плагины',
};

const PaletteLeadingIcon: React.FC<{ item: PaletteItem; active: boolean }> = ({ item, active }) => {
  if (item.kind === 'server') {
    return (
      <span
        aria-hidden="true"
        title={SERVER_INDICATOR_LABEL[serverIndicator(item.server)]}
        className={`w-2 h-2 rounded-full shrink-0 ${SERVER_INDICATOR_DOT[serverIndicator(item.server)]}`}
      />
    );
  }
  const Icon = item.kind === 'tab'
    ? CORE_TABS.find((tab) => tab.id === item.tab)?.icon ?? Puzzle
    : getPluginIcon(item.plugin);
  return React.createElement(Icon, {
    className: `w-4 h-4 shrink-0 ${active ? 'text-ink' : 'text-faint'}`,
  });
};

/** Компактная палитра перехода по нодам, разделам ядра и установленным плагинам. */
export const CommandPalette: React.FC<CommandPaletteProps> = ({
  servers,
  installedCatalogPlugins,
  readOnly = false,
  operator = false,
  onClose,
  onSelectServer,
  onSelectTab,
  onSelectPlugin,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndexState, setActiveIndexState] = useState(0);

  const items = useMemo<PaletteItem[]>(() => {
    const q = normalize(query);
    const serverItems: PaletteItem[] = servers
      .filter((server) =>
        matches(q, [
          server.name,
          server.host,
          server.country,
          server.country ? countryName(server.country) : null,
        ]),
      )
      .slice(0, 8)
      .map((server) => ({
        kind: 'server',
        key: `server-${server.id}`,
        title: server.name,
        subtitle: server.country ? `${server.host} · ${countryName(server.country)}` : server.host,
        server,
      }));

    const coreTabs = CORE_TABS.filter(({ id }) =>
      readOnly ? GUEST_CORE_TABS.includes(id) : !operator || OPERATOR_CORE_TABS.includes(id)
    );
    const tabItems: PaletteItem[] = coreTabs
      .filter((tab) => matches(q, [tab.label]))
      .map((tab) => ({
        kind: 'tab',
        key: `tab-${tab.id}`,
        title: tab.label,
        subtitle: 'Раздел панели',
        tab: tab.id,
      }));

    if (!readOnly && !operator && q.length >= 2) {
      for (const [group, label] of settingsGroups) {
        if (matches(q, [label])) tabItems.push({ kind: 'tab', tab: 'security', title: label,
          key: 'settings-' + group, subtitle: 'Настройки', href: '#/security/' + group });
      }
    }
    const plugins = installedCatalogPlugins.filter((plugin) => !operator || plugin.id === 'sirena');
    // Вложенные страницы можно открыть по имени, не заполняя ими начальный список.
    const sections = q.length < 2 ? [] : plugins.flatMap((plugin) => {
      const routes = pluginRoutes(plugin, readOnly, operator);
      return routes.filter(route => matches(q, [route.label])).map((route): PaletteItem => ({
        kind: 'plugin',
        key: `section-${plugin.id}-${route.id}`,
        title: route.label,
        subtitle: route.parent ? `${plugin.name} → ${routes.find(item => item.id === route.parent)?.label}` : plugin.name,
        plugin,
        section: route.id,
      }));
    }).slice(0, 8);
    const pluginItems: PaletteItem[] = plugins
      .filter((plugin) => matches(q, [plugin.name, plugin.id, plugin.short_description]))
      .slice(0, 8)
      .map((plugin) => ({
        kind: 'plugin',
        key: `plugin-${plugin.id}`,
        title: plugin.name,
        subtitle: 'Установленный плагин',
        plugin,
      }));

    return [...serverItems, ...tabItems, ...sections, ...pluginItems];
  }, [installedCatalogPlugins, query, readOnly, operator, servers]);

  const activeIndex = items.length === 0 ? 0 : Math.min(activeIndexState, items.length - 1);
  const activeItem = items[activeIndex] ?? null;

  useEffect(() => {
    if (!activeItem) return;
    document.getElementById(optionId(activeItem))?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, activeItem]);

  const activate = (item: PaletteItem) => {
    onClose();
    if (item.kind === 'server') onSelectServer(item.server.id);
    else if (item.kind === 'tab' && item.href) window.location.hash = item.href;
    else if (item.kind === 'tab') onSelectTab(item.tab);
    else if (item.section) onSelectPlugin(item.plugin.id, item.section);
    else onSelectPlugin(item.plugin.id);
  };

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndexState((current) => {
        const bounded = Math.min(current, items.length - 1);
        return (bounded + delta + items.length) % items.length;
      });
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (activeItem) activate(activeItem);
    }
  };

  return (
    <ModalShell label="Быстрый переход" onClose={onClose}>
      <div className="w-full max-w-xl bg-paper border border-line rounded-2xl shadow-pop overflow-hidden animate-in zoom-in-95 duration-150">
        <div className="flex items-center gap-2 border-b border-line px-3.5 py-2.5">
          <Search className="w-4 h-4 text-faint shrink-0" />
          <input
            data-autofocus
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-results"
            aria-activedescendant={activeItem ? optionId(activeItem) : undefined}
            aria-label="Быстрый переход"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndexState(0);
            }}
            onKeyDown={onInputKeyDown}
            placeholder="Сервер, раздел или плагин…"
            className="min-w-0 flex-1 bg-transparent text-sm text-ink placeholder-faint focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть быстрый переход"
            className="p-1.5 rounded-lg text-faint hover:text-ink hover:bg-soft transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div id="command-palette-results" role="listbox" aria-label="Результаты быстрого перехода" className="max-h-[min(24rem,62dvh)] overflow-y-auto p-1.5">
          {items.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-faint">Ничего не найдено.</div>
          ) : (
            items.map((item, index) => {
              const active = index === activeIndex;
              const showGroup = index === 0 || items[index - 1].kind !== item.kind;
              return (
                <React.Fragment key={item.key}>
                  {showGroup && (
                    <div className="px-2.5 pb-1 pt-2 first:pt-1 text-xs font-medium text-faint">
                      {GROUP_LABEL[item.kind]}
                    </div>
                  )}
                  <button
                    type="button"
                    id={optionId(item)}
                    role="option"
                    aria-label={`${item.title} ${item.subtitle}`}
                    aria-selected={active}
                    onMouseEnter={() => setActiveIndexState(index)}
                    onClick={() => activate(item)}
                    className={`w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                      active ? 'bg-soft text-ink' : 'text-muted hover:bg-soft/60 hover:text-ink'
                    }`}
                  >
                    <PaletteLeadingIcon item={item} active={active} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium">{item.title}</span>
                      <span className="block truncate text-xs text-faint">{item.subtitle}</span>
                    </span>
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="flex items-center gap-3 border-t border-line px-3.5 py-2 text-xs text-faint">
          <span><kbd className="font-mono text-muted">↑↓</kbd> выбор</span>
          <span><kbd className="font-mono text-muted">Enter</kbd> открыть</span>
          <span><kbd className="font-mono text-muted">Esc</kbd> закрыть</span>
        </div>
      </div>
    </ModalShell>
  );
};
